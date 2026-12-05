"""Atomic encrypted visual scenes; no source projection, graph paths or I/O.

Records and immutable command pointers use the vault's existing envelopes. Only
canonical node revisions enter RAM search, and only after the SQL commit. Header
heads are refreshed by compensations; command before/after pointers never change.
"""
from __future__ import annotations

import base64
from collections import deque
from copy import deepcopy
import hashlib
import math
import re
import unicodedata
from typing import Any

from .memory import (ConflictError, SENSITIVITY_ORDER, Vault, VaultError,
                     _folder_sensitivity, _preserve_figma_original, canonical, node_board_id)

MAX_REQUEST = 8 * 1024 * 1024
MAX_ITEMS = 5000
MAX_DEPTH = 256
MAX_OPERATIONS = 1000
KINDS = {"text", "image", "rect", "ellipse", "path", "group", "frame"}
# Object.prototype names are not usable dictionary keys in downstream editors.
RESERVED = {"__proto__", "prototype", "constructor", "toString", "toLocaleString",
            "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
            "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"}
DEFAULTS = {"kind": "text", "name": "", "node_id": None, "parent_id": None, "x": 0, "y": 0,
            "width": 320, "height": 200, "rotation": 0, "opacity": 1, "visible": True,
            "locked": False, "order": 0, "sensitivity": "private", "style": {},
            "runs": [], "text": "", "asset_id": None, "path": "", "deleted": False,
            "content_revision": None}
TEXT_STYLE = {"fontFamily", "fontSize", "fontWeight", "fontStyle", "textDecoration",
              "textAlign", "verticalAlign", "lineHeight", "letterSpacing", "fill"}
STYLE_NUMBERS = {"fontSize": (1, 1000), "fontWeight": (100, 900), "lineHeight": (.5, 5),
                 "letterSpacing": (-100, 100), "strokeWidth": (0, 1000), "cornerRadius": (0, 10000),
                 "cropX": (0, 1), "cropY": (0, 1), "cropWidth": (0, 1), "cropHeight": (0, 1)}
STYLE_ENUMS = {"fontStyle": {"normal", "italic"}, "textDecoration": {"none", "underline", "line-through"},
               "textAlign": {"left", "center", "right", "justify"},
               "verticalAlign": {"top", "center", "bottom"}, "fit": {"contain", "cover", "stretch"}}
STYLE_KEYS = set(STYLE_NUMBERS) | set(STYLE_ENUMS) | {"fontFamily", "fill", "stroke", "clipContent"}
NODE_FIELDS = {"title", "body", "image_url", "image_data"}
NUMBER = re.compile(r"[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?")
ARITY = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7, "Z": 0}


def identifier(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) or value in RESERVED:
        raise VaultError("Use a safe identifier of 1 to 128 characters")
    return value


def integer(value: Any, field: str) -> int:
    if type(value) is not int or value < 0:
        raise VaultError(f"{field} must be a nonnegative integer")
    return value


def number(value: Any, low: float, high: float, field: str) -> None:
    if type(value) not in (int, float) or not low <= value <= high:
        raise VaultError(f"{field} must be a finite number between {low} and {high}")


def text(value: Any, limit: int, field: str, *, line: bool = False) -> str:
    if (not isinstance(value, str) or len(value) > limit
            or any(unicodedata.category(c) in {"Cc", "Cs"} and (line or c not in "\n\r\t") for c in value)):
        raise VaultError(f"{field} must be valid text of at most {limit} characters")
    return value


def style(value: Any, *, run: bool = False) -> None:
    if not isinstance(value, dict) or set(value) - (TEXT_STYLE if run else STYLE_KEYS):
        raise VaultError("Unknown style fields")
    for key, entry in value.items():
        if key in STYLE_NUMBERS:
            number(entry, *STYLE_NUMBERS[key], key)
        elif key in STYLE_ENUMS:
            if not isinstance(entry, str) or entry not in STYLE_ENUMS[key]:
                raise VaultError(f"Invalid {key}")
        elif key == "clipContent":
            if type(entry) is not bool:
                raise VaultError("clipContent must be a boolean")
        elif key == "fontFamily":
            text(entry, 120, key, line=True)
            if (not entry.strip() or re.search(r"url|[<>;{}\\]|(?:https?|file|data):|://", entry, re.I)
                    or any(unicodedata.category(c).startswith("C") for c in entry)):
                raise VaultError("fontFamily cannot contain URLs or CSS syntax")
        elif not isinstance(entry, str) or not re.fullmatch(r"none|#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})", entry):
            raise VaultError("Colours must be safe hex colours or none")


def bitmap(value: Any) -> None:
    if not isinstance(value, str) or len(value) > 2800000 or not re.fullmatch(r"data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+", value):
        raise VaultError("Assets must be embedded PNG, JPEG or WebP data URLs")
    try:
        raw = base64.b64decode(value.split(",", 1)[1], validate=True)
    except ValueError:
        raise VaultError("Invalid bitmap encoding") from None
    if len(raw) > 2 * 1024 * 1024:
        raise VaultError("A bitmap must be at most 2 MiB")
    if not (value.startswith("data:image/png;") and raw.startswith(b"\x89PNG\r\n\x1a\n")
            or value.startswith("data:image/jpeg;") and raw.startswith(b"\xff\xd8\xff")
            or value.startswith("data:image/webp;") and raw.startswith(b"RIFF") and raw[8:12] == b"WEBP"):
        raise VaultError("Bitmap signature does not match its type")


def path_data(value: Any) -> None:
    """Parse numeric SVG path grammar, including command arity and arc flags."""
    text(value, 100000, "path")
    if not value.strip():
        return
    position = 0
    command = None
    count = 0
    previous_flag = False
    while position < len(value):
        start = position
        while position < len(value) and value[position] in " \t\r\n":
            position += 1
        spaced = position != start
        comma = position < len(value) and value[position] == ","
        if comma:
            if not count:
                raise VaultError("Invalid path comma")
            position += 1
            while position < len(value) and value[position] in " \t\r\n":
                position += 1
        if position == len(value):
            if comma:
                raise VaultError("Invalid trailing path comma")
            break
        char = value[position]
        if char.upper() in ARITY:
            if comma:
                raise VaultError("Invalid path separator")
            if command and ARITY[command] and (not count or count % ARITY[command]):
                raise VaultError("Invalid path command arguments")
            if command is None and char.upper() != "M":
                raise VaultError("A path starts with moveto")
            command, count, previous_flag = char.upper(), 0, False
            position += 1
            continue
        if command is None or not ARITY[command]:
            raise VaultError("Expected a path command")
        parameter = count % ARITY[command]
        flag = command == "A" and parameter in (3, 4)
        if count and not spaced and not comma and not previous_flag and char not in "+-.":
            raise VaultError("Invalid path number separator")
        if flag:
            # SVG flags are single 0/1 characters, not general numbers. Flags
            # may touch one another/the following coordinate (e.g. 0110 20).
            if char not in "01":
                raise VaultError("Invalid arc flags")
            numeric = int(char)
            position += 1
        else:
            match = NUMBER.match(value, position)
            if not match:
                raise VaultError("Invalid SVG numeric path")
            numeric = float(match.group())
            if not math.isfinite(numeric):
                raise VaultError("Path coordinates must be finite")
            position = match.end()
        if command == "A" and parameter in (0, 1) and numeric < 0:
            raise VaultError("Invalid arc radii")
        count += 1
        previous_flag = flag
    if command is None or (ARITY[command] and (not count or count % ARITY[command])):
        raise VaultError("Invalid path command arguments")


EXPORT_CONSENT = "save-outside-encrypted-vault"
EXPORT_SUFFIX = {"json": ".scene.json", "svg": ".svg"}


def safe_export_stem(value: Any, kind: str) -> str:
    """Keep one printable stem; the extension is always chosen from the format."""
    if kind not in EXPORT_SUFFIX:
        raise VaultError("Scene exports are JSON or SVG")
    base = text("" if value is None else value, 96, "Export filename", line=True)
    stem = re.sub(r"[^A-Za-z0-9 ._-]+", " ", unicodedata.normalize("NFKC", base))
    stem = re.sub(r"\s+", " ", stem).strip(" .")
    lowered = stem.lower()
    while True:
        before = lowered
        for candidate in (EXPORT_SUFFIX[kind], ".scene.json", ".json", ".svg"):
            if lowered.endswith(candidate):
                stem = stem[: -len(candidate)].strip(" .")
                lowered = stem.lower()
        if lowered == before:
            break
    return stem[:80] or "aida-board"


def export_document(payload: dict) -> tuple[str, str, str]:
    """Validate a consented local export; nothing here touches the filesystem."""
    if payload.get("consent") != EXPORT_CONSENT:
        raise VaultError("Confirm that this export leaves the encrypted vault")
    stem = safe_export_stem(payload.get("name"), payload.get("format"))
    document = payload.get("document")
    if not isinstance(document, str) or not document:
        raise VaultError("Scene exports need the document text")
    if len(document.encode("utf-8")) > MAX_REQUEST:
        raise VaultError("Scene exports are at most 8 MiB")
    return payload["format"], stem, document


def _revision(record: dict | None) -> int:
    return record["revision"] if record else 0


def _equivalent(left: dict, right: dict, kind: str) -> bool:
    # Privacy is monotone across compensations; all other fields and the exact
    # current revision/head still have to match the historical outcome.
    if SENSITIVITY_ORDER[left.get("sensitivity", "private")] < SENSITIVITY_ORDER[right.get("sensitivity", "private")]:
        return False
    ignored = {"revision", "recorded_at", "expected_revision", "sensitivity"}
    if kind == "node":
        ignored |= {"created_by", "last_edited_by", "editorship_version", "figma_original"}
    else:
        ignored.add("content_revision")  # Rebound to new canonical revisions on compensation.
        left, right = {"name": "", **left}, {"name": "", **right}
    return {k: v for k, v in left.items() if k not in ignored} == {k: v for k, v in right.items() if k not in ignored}


class BoardScene:
    def __init__(self, vault: Vault):
        self.vault = vault

    def _board_floor(self, board_id: str) -> str:
        board = self.vault.board(identifier(board_id))
        folders = {f["id"]: f for f in self.vault.repository()["folders"]}
        return max(board.get("sensitivity", "private"), _folder_sensitivity(folders, board["folder_id"]), key=SENSITIVITY_ORDER.__getitem__)

    def _items(self, board_id: str) -> dict[str, dict]:
        return {r["id"]: r for r in self.vault._all("board_item") if r["board_id"] == board_id}

    def _nodes(self, items: dict[str, dict], staged: dict[str, dict] | None = None) -> dict[str, dict]:
        nodes = dict(staged or {})
        for item in items.values():
            nid = item["node_id"]
            if nid is not None:
                identifier(nid)
                if nid not in nodes:
                    nodes[nid] = self.vault.get("node", nid)
        return nodes

    def _assets(self, items: dict[str, dict], staged: dict[str, dict] | None = None) -> dict[str, dict]:
        assets = dict(staged or {})
        for item in items.values():
            aid = item["asset_id"]
            if aid is not None:
                identifier(aid)
                if aid not in assets:
                    assets[aid] = self.vault.get("board_asset", aid)
        return assets

    def _floors(self, items: dict[str, dict], nodes: dict[str, dict], floor: str,
                assets: dict[str, dict] | None = None) -> dict[str, str]:
        """Parent and shared-reference closure, including retained tombstones.

        Walk parents iteratively to validate the hierarchy, then propagate raises
        through alias hubs. Each tier can rise only three times, even in deep scenes.
        """
        assets = self._assets(items) if assets is None else assets
        floors: dict[str, str] = {}
        depths: dict[str, int] = {}
        for identifier_ in items:
            chain, seen = [], set()
            cursor = identifier_
            while cursor is not None and cursor not in floors:
                if cursor in seen:
                    raise VaultError("Scene parent cycle")
                if cursor not in items:
                    raise VaultError("Unknown scene parent")
                seen.add(cursor)
                chain.append(cursor)
                child = items[cursor]
                parent = child["parent_id"]
                if parent is not None:
                    if parent not in items or items[parent]["kind"] not in {"group", "frame"}:
                        raise VaultError("Parents must be same-board groups or frames")
                    if items[parent]["deleted"] and not child["deleted"]:
                        raise VaultError("A live item cannot have a deleted parent")
                cursor = parent
            inherited = floors[cursor] if cursor is not None else floor
            depth = depths[cursor] if cursor is not None else -1
            for key in reversed(chain):
                depth += 1
                if depth > MAX_DEPTH:
                    raise VaultError("Scene nesting exceeds 256 levels")
                depths[key] = depth
                item = items[key]
                node = nodes.get(item["node_id"])
                asset = assets.get(item["asset_id"])
                inherited = max(inherited, item["sensitivity"], (node or {}).get("sensitivity", "private"),
                                (asset or {}).get("sensitivity", "private"), key=SENSITIVITY_ORDER.__getitem__)
                floors[key] = inherited
        tiers = {("item", key): value for key, value in floors.items()}
        dependents: dict[tuple, list] = {}
        for key, item in items.items():
            own = ("item", key)
            if item["parent_id"] is not None:
                dependents.setdefault(("item", item["parent_id"]), []).append(own)
            for field in ("node_id", "asset_id"):
                if item[field] is not None:
                    hub = (field, item[field])
                    tiers.setdefault(hub, floor)
                    dependents.setdefault(hub, []).append(own)
                    dependents.setdefault(own, []).append(hub)
        pending = deque(tiers)
        while pending:
            key = pending.popleft()
            for child in dependents.get(key, ()):
                if SENSITIVITY_ORDER[tiers[child]] < SENSITIVITY_ORDER[tiers[key]]:
                    tiers[child] = tiers[key]
                    pending.append(child)
        return {key: tiers[("item", key)] for key in items}

    def _public(self, board_id: str, header: dict | None, items: dict[str, dict], *, sensitivity: list[str] | None = None, node_records: dict | None = None) -> dict:
        floor = self._board_floor(board_id)
        if sensitivity is not None and (not isinstance(sensitivity, list) or any(not isinstance(s, str) or s not in SENSITIVITY_ORDER for s in sensitivity)):
            raise VaultError("Unknown sensitivity filter")
        nodes = self._nodes(items) if node_records is None else node_records
        floors = self._floors(items, nodes, floor)
        allowed = set(SENSITIVITY_ORDER if sensitivity is None else sensitivity)
        kept = {}
        for key, item in items.items():
            node = nodes.get(item["node_id"])
            if item["deleted"] or floor not in allowed or floors[key] not in allowed:
                continue
            if item["node_id"] and (node is None or node_board_id(node) != board_id or node["sensitivity"] not in allowed):
                continue
            result = {k: deepcopy(item[k] if k in item else DEFAULTS[k]) for k in ("id", "board_id", "revision", *DEFAULTS)}
            result["sensitivity"] = floors[key]
            # External canonical edits must never apply stale rich-text offsets.
            if node and result["kind"] == "text" and result["content_revision"] != node["revision"]:
                result.update(runs=[], content_revision=None)
            kept[key] = result
        # Non-contiguous allowed tiers can filter an ancestor but not a child.
        for key in list(kept):
            cursor = kept[key]["parent_id"]
            while cursor is not None:
                if cursor not in kept:
                    kept.pop(key, None)
                    break
                cursor = kept[cursor]["parent_id"]
        return {"board_id": board_id, "revision": _revision(header),
                "items": sorted(kept.values(), key=lambda item: (item["order"], item["id"])),
                "can_undo": bool(header and header["undo"]), "can_redo": bool(header and header["redo"])}

    def scene(self, board_id: str, *, sensitivity: list[str] | None = None) -> dict:
        with self.vault._lock:
            self.vault._require()
            self._board_floor(board_id)
            return self._public(board_id, self.vault.get("board_scene", board_id), self._items(board_id), sensitivity=sensitivity)

    def asset(self, board_id: str, asset_id: str) -> dict:
        with self.vault._lock:
            self.vault._require()
            self._board_floor(board_id)
            record = self.vault.get("board_asset", identifier(asset_id))
            if not record or record["board_id"] != board_id:
                raise VaultError("Asset not found on this board")
            items = self._items(board_id)
            floors = self._floors(items, self._nodes(items), self._board_floor(board_id))
            tier = max(record.get("sensitivity", "private"), self._board_floor(board_id),
                       *(floors[key] for key, item in items.items() if item["asset_id"] == asset_id),
                       key=SENSITIVITY_ORDER.__getitem__)
            return {**{key: record[key] for key in ("id", "board_id", "data")}, "sensitivity": tier}

    def _normalize(self, payload: Any) -> dict:
        if not isinstance(payload, dict):
            raise VaultError("Scene command must be an object")
        action = payload.get("action")
        if not isinstance(action, str) or action not in {"apply", "undo", "redo"}:
            raise VaultError("Unknown scene action")
        required = {"action", "expected_revision", "command_id"}
        allowed = required | ({"label", "items", "initial_items", "nodes", "assets"} if action == "apply" else set())
        if set(payload) - allowed or not required <= set(payload) or (action == "apply" and "label" not in payload):
            raise VaultError("Supply only the fields for this scene action")
        integer(payload["expected_revision"], "expected_revision")
        identifier(payload["command_id"])
        result = deepcopy(payload)
        if action == "apply":
            if not text(result["label"], 120, "label", line=True).strip():
                raise VaultError("A command needs a human label")
            for key in ("items", "initial_items", "nodes", "assets"):
                operations = result.setdefault(key, [])
                if not isinstance(operations, list) or len(operations) > MAX_OPERATIONS:
                    raise VaultError(f"At most {MAX_OPERATIONS} {key} operations are allowed")
                seen = set()
                for op in operations:
                    if not isinstance(op, dict):
                        raise VaultError("Each operation must be an object")
                    oid = identifier(op.get("id"))
                    if oid in seen:
                        raise VaultError("Duplicate operations are not allowed")
                    seen.add(oid)
                    fields = {"id", "data"} if key == "assets" else {"id", "expected_revision"} | (set(DEFAULTS) if key in {"items", "initial_items"} else NODE_FIELDS)
                    if set(op) - fields or (key == "assets" and set(op) != fields):
                        raise VaultError("Unknown operation fields")
                    if key != "assets":
                        integer(op.get("expected_revision"), "expected_revision")
                operations.sort(key=lambda op: op["id"])
        try:
            encoded = canonical(result)
        except (ValueError, UnicodeError, TypeError):
            raise VaultError("Scene commands must contain finite JSON values and valid Unicode") from None
        if len(encoded) > MAX_REQUEST:
            raise VaultError("Scene command exceeds the 8 MiB limit")
        return result

    def _validate_item(self, item: dict, nodes: dict[str, dict], *, bind: bool) -> None:
        if not isinstance(item["kind"], str) or item["kind"] not in KINDS:
            raise VaultError("Unknown item kind")
        for key in ("node_id", "parent_id", "asset_id"):
            if item[key] is not None:
                identifier(item[key])
        for key, bounds in {"x": (-10000000, 10000000), "y": (-10000000, 10000000),
                            "width": (.01, 1000000), "height": (.01, 1000000),
                            "rotation": (-360000, 360000), "order": (-1000000, 1000000), "opacity": (0, 1)}.items():
            number(item[key], *bounds, key)
        for key in ("visible", "locked", "deleted"):
            if type(item[key]) is not bool:
                raise VaultError(f"{key} must be a boolean")
        if not isinstance(item["sensitivity"], str) or item["sensitivity"] not in SENSITIVITY_ORDER:
            raise VaultError("Unknown sensitivity")
        name = text(item.get("name", ""), 120, "name", line=True)
        if any(unicodedata.category(c)[0] == "C" or unicodedata.category(c) in {"Zl", "Zp"} for c in name):
            raise VaultError("name must be printable on one line")
        style(item["style"])
        if "clipContent" in item["style"] and item["kind"] != "frame":
            raise VaultError("Only frames can specify clipContent")
        crop = {key: item["style"].get(key, default) for key, default in
                (("cropX", 0), ("cropY", 0), ("cropWidth", 1), ("cropHeight", 1))}
        if any(key in item["style"] for key in crop) and item["kind"] != "image":
            raise VaultError("Only images can specify a crop window")
        if (crop["cropWidth"] <= 0 or crop["cropHeight"] <= 0
                or crop["cropX"] + crop["cropWidth"] > 1 or crop["cropY"] + crop["cropHeight"] > 1):
            raise VaultError("The positive crop window must fit inside the normalized source image")
        text(item["text"], 200000, "text")
        path_data(item["path"])
        node = nodes.get(item["node_id"])
        if item["node_id"]:
            if item["kind"] not in {"text", "image"} or item["asset_id"] is not None or item["text"]:
                raise VaultError("Only text/image items link nodes, without embedded text or assets")
            if not node or node_board_id(node) != item["board_id"]:
                raise VaultError("Linked node must exist on this board")
        if item["asset_id"] and item["kind"] != "image":
            raise VaultError("Only image items link assets")
        if item["path"] and item["kind"] != "path":
            raise VaultError("Only path items contain path data")
        runs = item["runs"]
        if not isinstance(runs, list) or len(runs) > 10000:
            raise VaultError("At most 10000 text runs are allowed")
        if item["kind"] != "text" and (item["text"] or runs or item["content_revision"] is not None):
            raise VaultError("Only text items contain text, runs or content_revision")
        revision = item["content_revision"]
        if revision is not None:
            integer(revision, "content_revision")
            if not node or item["kind"] != "text":
                raise VaultError("content_revision binds linked text only")
        if node and item["kind"] == "text" and bind and ((runs and revision is None) or (revision is not None and revision != node["revision"])):
            raise ConflictError("Text formatting must bind the current canonical content_revision")
        end = 0
        # Untouched stale runs are retained encrypted but suppressed by _public.
        content = node.get("body", "") if node else item["text"]
        check_offsets = not node or bind or revision == node["revision"]
        for run in runs:
            if not isinstance(run, dict) or set(run) != {"start", "end", "style"}:
                raise VaultError("A text run contains start, end and style")
            start, finish = integer(run["start"], "start"), integer(run["end"], "end")
            if start < end or finish <= start or (check_offsets and finish > len(content)):
                raise VaultError("Text runs must be increasing nonoverlapping code-point ranges")
            style(run["style"], run=True)
            end = finish

    def _stage_apply(self, board_id: str, payload: dict, items: dict[str, dict], floor: str, editor: str) -> tuple[list, dict]:
        staged, nodes = [], {}
        for op in payload["nodes"]:
            current = self.vault.get("node", op["id"])
            if current and node_board_id(current) != board_id:
                raise VaultError("Canonical edits must stay on their board")
            if op["expected_revision"] != _revision(current):
                raise ConflictError("Canonical node revision changed")
            patch = dict(op)
            if current is None:
                patch.update(board_id=board_id, type="note", asserted_by=editor, sensitivity=floor)
            for field in NODE_FIELDS & set(op):
                if field in {"title", "body"}:
                    text(op[field], 1000 if field == "title" else 200000, field)
                elif op[field] not in (None, ""):
                    bitmap(op[field])
            data, _ = self.vault._prepare_node(patch)
            # No put_node/manual source creation, fact conversion or supersedes side effects.
            data["revision"] = _revision(current) + 1
            data.pop("expected_revision", None)
            nodes[data["id"]] = data
            staged.append(("node", data, current))
        for op in payload["items"]:
            current = self.vault.get("board_item", op["id"])
            if current and current["board_id"] != board_id:
                raise ConflictError("Item identifier belongs to another board")
            if op["expected_revision"] != _revision(current):
                raise ConflictError("Scene item revision changed")
            data = {**deepcopy(DEFAULTS), **(current or {}), **op, "board_id": board_id}
            data.pop("expected_revision")
            data["revision"] = _revision(current) + 1
            items[data["id"]] = data
            staged.append(("board_item", data, current))
        for op in payload["assets"]:
            if self.vault.get("board_asset", op["id"]):
                raise ConflictError("Asset identifiers are immutable and globally unique")
            bitmap(op["data"])
            staged.append(("board_asset", {**op, "board_id": board_id}, None))
        return staged, nodes

    def _compensate(self, board_id: str, payload: dict, header: dict, items: dict[str, dict]) -> tuple[list, dict, str]:
        action = payload["action"]
        stack = header[action]
        if not stack:
            raise ConflictError(f"Nothing to {action}")
        target = self.vault.get("board_command", stack[-1])
        if not target or target["board_id"] != board_id or target["action"] != "apply":
            raise ConflictError("Scene history is unavailable")
        staged, nodes = [], {}
        for change in target["changes"]:
            kind, oid = change["kind"], change["id"]
            current = self.vault.get(kind, oid)
            key = kind + ":" + oid
            if not current or header["heads"].get(key) != current["revision"]:
                raise ConflictError("An affected record changed outside scene history")
            expected_pointer = change["after" if action == "undo" else "before"]
            desired_pointer = change["before" if action == "undo" else "after"]
            after = self.vault.get(kind, oid, change["after"])
            # Creation has a compensating tombstone, never a physical deletion.
            absent = {**after, **({"deleted": True} if kind == "board_item" else {"status": "archived"})}
            expected = self.vault.get(kind, oid, expected_pointer) if expected_pointer else absent
            desired = self.vault.get(kind, oid, desired_pointer) if desired_pointer else absent
            if not expected or not desired or not _equivalent(current, expected, kind):
                raise ConflictError("Affected fields no longer match the scene history head")
            data = deepcopy(desired)
            data["sensitivity"] = max(current["sensitivity"], data["sensitivity"], key=SENSITIVITY_ORDER.__getitem__)
            if kind == "node":
                # Original source snapshots survive even undoing the first working edit.
                if "figma_original" in current:
                    data["figma_original"] = deepcopy(current["figma_original"])
                _preserve_figma_original(current, {}, data)
                nodes[oid] = data
            else:
                items[oid] = data
            data["revision"] = current["revision"] + 1
            staged.append((kind, data, current))
        all_nodes = self._nodes(items, nodes)
        for kind, data, _ in staged:
            if kind == "board_item" and data["node_id"] and data["content_revision"] is not None:
                original = self.vault.get("node", data["node_id"], data["content_revision"])
                node = all_nodes.get(data["node_id"])
                if not original or not node or original["body"] != node["body"]:
                    raise ConflictError("Canonical text changed outside this formatting command")
                data["content_revision"] = node["revision"]
        return staged, nodes, target["id"]

    def _check_locks(self, payload: dict, before: dict[str, dict], items: dict[str, dict]) -> None:
        """Apply permissions come from the pre-command tree, never an unlock patch."""
        locked = {}
        for key in before:
            chain, cursor = [], key
            while cursor is not None and cursor not in locked:
                chain.append(cursor)
                cursor = before[cursor]["parent_id"]
            inherited = locked[cursor] if cursor is not None else False
            for child in reversed(chain):
                inherited = inherited or before[child]["locked"]
                locked[child] = inherited
        blocked = {key for key in before if locked[key] and not before[key]["deleted"]}
        # A group mutation also affects its locked descendants, even though scene
        # coordinates are absolute and clients normally submit the whole selection.
        for key in list(blocked):
            cursor = before[key]["parent_id"]
            while cursor is not None and cursor not in blocked:
                blocked.add(cursor)
                cursor = before[cursor]["parent_id"]
        if any(item["node_id"] == op["id"] and not item["deleted"] and locked[key]
               for op in payload["nodes"] for key, item in before.items()):
            raise ConflictError("Canonical content has a locked placement")
        controls, mutations = False, bool(payload["nodes"] or payload["assets"])
        for op in payload["items"]:
            key = op["id"]
            old, new = before.get(key), items[key]
            changed = {field for field in DEFAULTS if old is None or new.get(field, DEFAULTS[field]) != old.get(field, DEFAULTS[field])}
            if old is not None and "locked" in changed:
                controls = True
            if old is None or changed - {"locked", "visible"}:
                mutations = True
                affects_children = changed & {"x", "y", "width", "height", "rotation", "opacity", "parent_id", "deleted", "kind", "style", "order"}
                if locked.get(key, False) or (key in blocked and affects_children):
                    raise ConflictError("Unlock the affected layer in a separate command")
                cursor, seen = new["parent_id"], set()
                while cursor is not None and cursor in items and cursor not in seen:
                    if locked.get(cursor, False) and not before[cursor]["deleted"]:
                        raise ConflictError("The destination is locked")
                    seen.add(cursor)
                    cursor = items[cursor]["parent_id"]
        if controls and mutations:
            raise ConflictError("Lock changes require a separate command")

    def _protect(self, staged: list, items: dict[str, dict], nodes: dict[str, dict],
                 assets: dict[str, dict], before: dict[str, dict], pre_floors: dict[str, str], floor: str) -> list:
        """Stage all durable raises with the content/geometry transaction.

        Historical references contribute even when detached or deleted. Assets
        are revisioned only for metadata; they never participate in compensation.
        """
        writes = {(kind, data["id"]): (data, current) for kind, data, current in staged}

        def stage(kind, data):
            key = (kind, data["id"])
            current = writes[key][1] if key in writes else self.vault.get(kind, data["id"])
            data["revision"] = _revision(current) + 1
            writes[key] = (data, current)
            return data

        def raise_reference(kind, records, key, tier):
            record = records.get(key)
            if not record or SENSITIVITY_ORDER[record.get("sensitivity", "private")] >= SENSITIVITY_ORDER[tier]:
                return
            data = {**deepcopy(record), "sensitivity": tier}
            if kind == "node" and (kind, key) not in writes:
                data, _ = self.vault._prepare_node({"id": key, "sensitivity": tier})
                data.pop("expected_revision", None)
            # Existing staged nodes were already prepared (or restored from
            # authenticated history). Do not resubmit their newly created
            # server-owned figma_original snapshot as a client patch.
            records[key] = stage(kind, data)

        for key, item in before.items():
            for kind, field, records in (("node", "node_id", nodes), ("board_asset", "asset_id", assets)):
                raise_reference(kind, records, item[field], pre_floors[key])
        for key, item in items.items():
            tier = max(item["sensitivity"], pre_floors.get(key, floor), key=SENSITIVITY_ORDER.__getitem__)
            if tier != item["sensitivity"]:
                items[key] = stage("board_item", {**deepcopy(item), "sensitivity": tier})
        floors = self._floors(items, nodes, floor, assets)
        for key, item in list(items.items()):
            if item["sensitivity"] != floors[key]:
                items[key] = stage("board_item", {**deepcopy(item), "sensitivity": floors[key]})
            for kind, field, records in (("node", "node_id", nodes), ("board_asset", "asset_id", assets)):
                raise_reference(kind, records, item[field], floors[key])
        # Unreferenced new assets still inherit their board's protection.
        for key, record in list(assets.items()):
            if record:
                raise_reference("board_asset", assets, key, floor)
                if ("board_asset", key) in writes:
                    assets[key].setdefault("sensitivity", floor)
        # Same-text privacy revisions must not discard valid rich-text bindings.
        for key, item in list(items.items()):
            change = writes.get(("node", item["node_id"]))
            if change and item["content_revision"] is not None:
                node, current = change
                if current and item["content_revision"] == current["revision"] and node["body"] == current["body"]:
                    items[key] = stage("board_item", {**deepcopy(item), "content_revision": node["revision"]})
        return [(kind, data, current) for (kind, _), (data, current) in writes.items()]

    def _repair_index(self) -> None:
        # Shared by all BoardScene instances using this Vault. No persistent flag
        # is needed: unlock already rebuilds the complete RAM-only index.
        if getattr(self.vault, "_board_scene_index_dirty", False):
            self.vault._rebuild_index()
            self.vault._board_scene_index_dirty = False

    def command(self, board_id: str, payload: dict, *, editor: str = "user") -> dict:
        vault = self.vault
        with vault._lock:
            vault._require()
            if editor not in {"user", "assistant"}:
                raise VaultError("Unknown scene editor")
            payload = self._normalize(payload)
            fingerprint = hashlib.sha256(canonical({"payload": payload, "editor": editor})).hexdigest()
            db = vault._db()
            if db.in_transaction:
                raise VaultError("Scene commands require their own transaction")
            self._repair_index()
            # Include validation in the transaction so other SQLite connections
            # cannot interleave writes between optimistic checks and insertion.
            with db:
                db.execute("BEGIN IMMEDIATE")
                floor = self._board_floor(board_id)
                previous = vault.get("board_command", payload["command_id"])
                if previous:
                    if previous["board_id"] != board_id or previous["fingerprint"] != fingerprint:
                        raise ConflictError("Command identifier was already used for a different command")
                    return self._outcome(board_id, previous)
                current_header = vault.get("board_scene", board_id)
                if payload["expected_revision"] != _revision(current_header):
                    raise ConflictError("Scene revision changed")
                header = deepcopy(current_header) if current_header else {"id": board_id, "board_id": board_id, "undo": [], "redo": [], "heads": {}}
                items = self._items(board_id)
                target = None
                if payload["action"] == "apply":
                    if payload["initial_items"]:
                        if current_header or items or any(op["expected_revision"] != 0 for op in payload["initial_items"]):
                            raise ConflictError("A starting composition is only accepted for a new scene")
                        baseline, _ = self._stage_apply(board_id, {"items": payload["initial_items"], "nodes": [], "assets": []}, items, floor, editor)
                        initial_nodes = self._nodes(items)
                        initial_floors = self._floors(items, initial_nodes, floor)
                        for kind, data, current in baseline:
                            self._validate_item(data, initial_nodes, bind=True)
                            if data["asset_id"] or data["deleted"]:
                                raise VaultError("A starting composition cannot contain deleted items or asset references")
                            data["sensitivity"] = initial_floors[data["id"]]
                            data["expected_revision"] = 0
                            vault._write(kind, data, current, editor=editor)
                        vault._audit("board_scene.initialized", board_id, {"count": len(baseline)})
                before = deepcopy(items)
                before_nodes = self._nodes(before)
                before_assets = self._assets(before)
                pre_floors = self._floors(before, before_nodes, floor, before_assets)
                if payload["action"] == "apply":
                    staged, nodes = self._stage_apply(board_id, payload, items, floor, editor)
                else:
                    staged, nodes, target = self._compensate(board_id, payload, header, items)
                if len(items) > MAX_ITEMS:
                    raise VaultError("A scene may contain at most 5000 items including tombstones")
                nodes = self._nodes(items, {**before_nodes, **nodes})
                touched = {d["id"] for k, d, _ in staged if k == "board_item"}
                assets = self._assets(items, {**before_assets, **{d["id"]: d for k, d, _ in staged if k == "board_asset"}})
                for key, item in items.items():
                    # Forgotten canonical history stays hidden. Only untouched
                    # pre-existing placements/tombstones may retain a missing ref.
                    missing_unchanged = (item["node_id"] and nodes.get(item["node_id"]) is None
                                         and key not in touched and item == before.get(key))
                    if not missing_unchanged:
                        self._validate_item(item, nodes, bind=key in touched)
                    if item["asset_id"]:
                        asset = assets.get(item["asset_id"])
                        if not asset or asset["board_id"] != board_id:
                            raise VaultError("Linked asset must exist on this board")
                self._floors(items, nodes, floor, assets)  # Validate the post-edit hierarchy before lock walks.
                if payload["action"] == "apply":
                    self._check_locks(payload, before, items)
                staged = self._protect(staged, items, nodes, assets, before, pre_floors, floor)
                changes, changed_nodes = [], []
                for kind, data, current in staged:
                    # _write expects the old revision, then assigns the new one.
                    data["expected_revision"] = _revision(current)
                    result = vault._write(kind, data, current, editor=editor)
                    if kind != "board_asset":
                        # Missing refs can reach this write only as a derived
                        # privacy raise, never a requested edit/compensation.
                        # Like asset floors, that metadata is not reversible and
                        # must not make an unrelated command's undo touch the ref.
                        missing_floor = kind == "board_item" and data["node_id"] and nodes.get(data["node_id"]) is None
                        if not missing_floor:
                            changes.append({"kind": kind, "id": data["id"], "before": _revision(current), "after": result["revision"]})
                        header["heads"][kind + ":" + data["id"]] = result["revision"]
                    if kind == "node":
                        changed_nodes.append(result)
                if payload["action"] == "apply":
                    header["undo"].append(payload["command_id"])
                    header["redo"] = []
                else:
                    header[payload["action"]].pop()
                    header["redo" if payload["action"] == "undo" else "undo"].append(target)
                header = vault._write("board_scene", header, current_header)
                command = {"id": payload["command_id"], "board_id": board_id, "action": payload["action"],
                           "label": payload.get("label", payload["action"]), "editor": editor,
                           "fingerprint": fingerprint, "changes": changes, "target": target,
                           "scene_revision": header["revision"],
                           "items": {key: item["revision"] for key, item in items.items()},
                           "linked_nodes": {key: node["revision"] for key, node in nodes.items() if node},
                           "nodes": {n["id"]: n["revision"] for n in changed_nodes}}
                vault._write("board_command", command, None)
                vault._audit("board_scene.command", board_id, {"command_id": command["id"], "action": command["action"], "editor": editor, "revision": header["revision"]})
                outcome = {"scene": self._public(board_id, header, items), "nodes": deepcopy(changed_nodes)}
            if changed_nodes:
                vault._board_scene_index_dirty = True
                try:
                    for node in changed_nodes:
                        vault._index_record("node", node)
                    vault._fts.commit()
                    vault._ensure_semantic_worker()
                except Exception:
                    # _index_record mutates its cache before FTS. Replaying just
                    # these records can falsely take its unchanged-text fast path.
                    self._repair_index()
                else:
                    vault._board_scene_index_dirty = False
            return outcome

    def _outcome(self, board_id: str, command: dict) -> dict:
        """Retry returns the committed outcome, not a new write or today's scene."""
        header = self.vault.get("board_scene", board_id, command["scene_revision"])
        items = {key: self.vault.get("board_item", key, rev) for key, rev in command["items"].items()}
        nodes = [self.vault.get("node", key, rev) for key, rev in command["nodes"].items()]
        linked = {key: self.vault.get("node", key, rev) for key, rev in command["linked_nodes"].items()}
        if any(node is None for node in nodes) or any(node is None for node in linked.values()):
            raise ConflictError("This outcome references forgotten canonical history")
        # Retry preserves historical content/geometry, but never republishes an
        # older privacy label after a later durable raise.
        current_items = self._items(board_id)
        current_nodes = self._nodes(current_items)
        floors = self._floors(current_items, current_nodes, self._board_floor(board_id))
        for key, item in items.items():
            item["sensitivity"] = max(item["sensitivity"], floors.get(key, "private"), key=SENSITIVITY_ORDER.__getitem__)
        for node in [*nodes, *linked.values()]:
            current = self.vault.get("node", node["id"])
            node["sensitivity"] = max(node["sensitivity"], current["sensitivity"], key=SENSITIVITY_ORDER.__getitem__)
        return {"scene": self._public(board_id, header, items, node_records=linked), "nodes": nodes}
