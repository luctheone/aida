"""Encrypted evidence and a revisioned personal graph; no model calls.

Only opaque record identifiers, revision numbers and encrypted envelopes reach
SQLite. Search is a separate SQLite FTS5 database that exists only in RAM while
unlocked. The derived AES key never leaves this process. What does live on disk is
the account-local opening credential beside the database (0600, this user only):
the operator chose filesystem permissions over a per-launch approval, so this is not
Keychain-protected and the database remains encrypted at rest either way.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
from itertools import islice
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt


class VaultError(ValueError):
    """Invalid input or a corrupt encrypted envelope."""


class LockedError(VaultError):
    """An unlocked vault is required."""


class ConflictError(VaultError):
    """The caller edited an outdated revision."""


NODE_TYPES = {"person", "org", "organization", "initiative", "project", "goal", "strategy", "task", "decision", "fact", "hypothesis", "commitment", "question", "note"}
SENSITIVITIES = {"public", "private", "sensitive", "restricted"}
SENSITIVITY_ORDER = {name: index for index, name in enumerate(("public", "private", "sensitive", "restricted"))}
STATUSES = {"active", "draft", "confirmed", "proposed", "completed", "paused", "waiting", "superseded", "archived", "disputed"}
PRESENTATION_FORMS = {"landmark", "portrait", "image", "annotation", "paper", "commitment", "record"}
MAX_PERSONALITY_BYTES = 6000
THREAD_ID = re.compile(r"[A-Za-z0-9_-]{6,64}")
THREAD_ROLES = {"user", "assistant"}
MAX_THREAD_MESSAGES = 240
MAX_THREAD_TEXT = 24_000
MAX_THREAD_TOOLS = 80
MAX_THREAD_RUNS = 40
LEGACY_BOARD_ID = "robotics-conquest"
REPOSITORY_ROOT_IDS = {"personals", "externals"}
REPOSITORY_METADATA_KEY = "setting:repository"
REPOSITORY_AAD = "aida:setting:repository:v1"
YOU_METADATA_KEY = "setting:you"
YOU_AAD = "aida:setting:you:v1"
YOU_PRESETS = {
    "Body": ("Height", "Body composition"),
    "Face": ("Eye area", "Skin", "Teeth"),
    "Movement": ("Martial arts",),
    "Care": ("Toenails",),
}


def _you_folder(folders: dict[str, dict[str, Any]], folder_id: str) -> bool:
    """Membership follows the catalog, not a caller-provided name or prefix."""
    seen = set()
    while folder_id in folders and folder_id not in seen:
        if folder_id == "you":
            return True
        seen.add(folder_id)
        folder_id = folders[folder_id]["parent_id"]
    return False


def _folder_sensitivity(folders: dict[str, dict[str, Any]], folder_id: str) -> str:
    floor = "private"
    seen = set()
    while folder_id in folders and folder_id not in seen:
        seen.add(folder_id)
        folder = folders[folder_id]
        floor = max(floor, folder.get("sensitivity", "private"), key=SENSITIVITY_ORDER.__getitem__)
        folder_id = folder["parent_id"]
    return floor


def _repository_name(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 120 or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value):
        raise VaultError("Enter a name of 1 to 120 characters")
    return value.strip()


def _validate_you_image(image: Any) -> None:
    if image is None:
        return
    if not isinstance(image, str) or len(image) > 2800000 or not re.fullmatch(r"data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+", image):
        raise VaultError("You images must be embedded PNG, JPEG or WebP data URLs, at most 2 MiB")
    try:
        raw = base64.b64decode(image.split(",", 1)[1], validate=True)
    except ValueError:
        raise VaultError("Invalid You image data") from None
    if len(raw) > 2097152:
        raise VaultError("You images must be at most 2 MiB")
    valid = (image.startswith("data:image/png;") and raw.startswith(b"\x89PNG\r\n\x1a\n")
             or image.startswith("data:image/jpeg;") and raw.startswith(b"\xff\xd8\xff")
             or image.startswith("data:image/webp;") and raw.startswith(b"RIFF") and raw[8:12] == b"WEBP")
    if not valid:
        raise VaultError("You image data does not match its image type")


FIGMA_CONTENT_FIELDS = ("title", "body", "image_url", "image_data")


def _preserve_figma_original(current: dict[str, Any] | None, payload: dict[str, Any], data: dict[str, Any]) -> None:
    """Keep source content on its first working edit; never rewrite old revisions."""
    if "figma_original" in payload and (not current or "figma_original" not in current
                                        or payload["figma_original"] != current["figma_original"]):
        raise VaultError("figma_original is server-owned and cannot be supplied or changed")
    if not current:
        return
    source = current.get("figma_provenance")
    # A curation/import note alone is not an original Figma object. Leave that
    # metadata editable; only populated source-object provenance is immutable.
    source_backed = (isinstance(source, dict) and source.get("file_key") and source.get("node_id")
                     and isinstance(source.get("raw_geometry"), dict) and source["raw_geometry"])
    if source_backed:
        if "figma_provenance" in payload and payload["figma_provenance"] != source:
            raise VaultError("Existing Figma source provenance is immutable")
        if "figma_original" not in current and any(data.get(field) != current.get(field) for field in FIGMA_CONTENT_FIELDS):
            data["figma_original"] = {field: current.get(field) for field in FIGMA_CONTENT_FIELDS}


def node_board_id(node: dict[str, Any]) -> str:
    """Interpret legacy nodes without writing new revisions or positions."""
    return node.get("board_id", LEGACY_BOARD_ID)


def validate_personality_prompt(value: Any) -> str:
    """Keep exact user text; reject invalid Unicode and non-text controls."""
    if not isinstance(value, str):
        raise VaultError("Personality prompt must be text")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeEncodeError:
        raise VaultError("Personality prompt contains invalid Unicode") from None
    if size > MAX_PERSONALITY_BYTES:
        raise VaultError("Personality prompt exceeds the 6000-byte UTF-8 limit")
    if any(unicodedata.category(char) == "Cc" and char not in "\n\r\t" for char in value):
        raise VaultError("Personality prompt contains unsupported control characters")
    return value


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _date(value: Any, field: str) -> str | None:
    if not value:
        return None
    if not isinstance(value, str):
        raise VaultError(f"{field} must be an ISO date or timestamp")
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise VaultError(f"{field} must be an ISO date or timestamp") from exc
    return value


def _instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone(timedelta(hours=8)))


def _strings(value: Any, field: str, limit: int = 1000) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > limit or any(not isinstance(item, str) for item in value):
        raise VaultError(f"{field} must be a list of strings")
    return list(dict.fromkeys(item.strip() for item in value if item.strip()))


def _validate_presentation(value: Any) -> None:
    """Validate optional canvas styling without supplying layout defaults."""
    if not isinstance(value, dict) or set(value) - {"form", "width", "height", "fit"}:
        raise VaultError("Presentation must be an object containing only form, width, height or fit")
    if "form" in value and (not isinstance(value["form"], str) or value["form"] not in PRESENTATION_FORMS):
        raise VaultError("Unknown presentation form")
    if "fit" in value and (not isinstance(value["fit"], str) or value["fit"] not in {"contain", "cover"}):
        raise VaultError("Presentation fit must be contain or cover")
    for field, minimum, maximum in (("width", 140, 1000), ("height", 80, 1600)):
        if field not in value:
            continue
        dimension = value[field]
        # A bounded comparison also rejects NaN and infinities without trying to
        # coerce huge integers, booleans or strings into usable dimensions.
        if type(dimension) not in (int, float) or not minimum <= dimension <= maximum:
            raise VaultError(f"Presentation {field} must be a finite number between {minimum} and {maximum}")


class Vault:
    """One local encrypted vault. A ``:memory:`` vault is never persisted."""

    def __init__(self, db_path: str | Path = ":memory:") -> None:
        self.path = str(db_path)
        self.demo = self.path == ":memory:"
        self._key: bytes | None = None
        self._fts: sqlite3.Connection | None = None
        self._lock = threading.RLock()
        self._connection: sqlite3.Connection | None = None
        self._semantic: Any = None
        self._semantic_error = False
        # Decrypted current search records and source metadata exist only for
        # the unlocked session. Source bodies are not repeatedly decrypted for
        # each chunk, board refresh or duplicate check.
        self._search_records: dict[str, dict[str, Any]] = {}
        self._search_rowids: dict[str, int] = {}
        self._source_metadata: dict[str, dict[str, Any]] = {}
        self._source_fingerprints: dict[str, str] = {}
        self._edges: dict[str, dict[str, Any]] = {}
        self._semantic_pending: set[str] = set()
        self._semantic_stop = threading.Event()
        self._semantic_wake = threading.Event()
        self._semantic_thread: threading.Thread | None = None
        self._semantic_generation = 0
        self._semantic_runtime_enabled: bool | None = None
        self._semantic_retired: list[threading.Thread] = []

    @property
    def exists(self) -> bool:
        if self._connection is not None:
            return bool(self._connection.execute("SELECT 1 FROM metadata WHERE key='check'").fetchone())
        return self.path != ":memory:" and Path(self.path).is_file()

    @property
    def unlocked(self) -> bool:
        return self._key is not None

    def _db(self) -> sqlite3.Connection:
        if self._connection is None:
            if not self.demo:
                parent = Path(self.path).parent
                parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            self._connection = sqlite3.connect(self.path, check_same_thread=False)
            self._connection.row_factory = sqlite3.Row
            self._connection.execute("PRAGMA secure_delete=ON")
            self._connection.execute("PRAGMA journal_mode=DELETE")
            self._connection.execute("PRAGMA temp_store=MEMORY")
            self._connection.executescript("""
                CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS records (
                    kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
                    envelope BLOB NOT NULL,PRIMARY KEY(kind,id,revision));
                CREATE TABLE IF NOT EXISTS audit (
                    sequence INTEGER PRIMARY KEY,envelope BLOB NOT NULL,
                    previous_hash TEXT NOT NULL,hash TEXT NOT NULL);
            """)
            if not self.demo:
                os.chmod(self.path, 0o600)
        return self._connection

    def _require(self) -> None:
        if not self.unlocked:
            raise LockedError("The private workspace is not open")

    def _storage_id(self, record_id: str) -> str:
        """Keep caller-supplied identifiers out of the persisted graph metadata."""
        self._require()
        return hmac.new(self._key, str(record_id).encode(), hashlib.sha256).hexdigest()

    def _derive(self, passphrase: str, salt: bytes) -> bytes:
        if not isinstance(passphrase, str) or not passphrase or len(passphrase) > 4096:
            raise VaultError("Enter a passphrase")
        return Scrypt(salt=salt, length=32, n=32768, r=8, p=1).derive(passphrase.encode())

    def _seal(self, value: Any, aad: str) -> bytes:
        self._require()
        nonce = secrets.token_bytes(12)
        return nonce + AESGCM(self._key).encrypt(nonce, canonical(value), aad.encode())

    def _open(self, envelope: bytes, aad: str) -> Any:
        self._require()
        try:
            return json.loads(AESGCM(self._key).decrypt(envelope[:12], envelope[12:], aad.encode()))
        except (InvalidTag, ValueError, TypeError) as exc:
            raise VaultError("Encrypted data failed authentication; stop and restore a trusted backup") from exc

    def create(self, passphrase: str) -> dict[str, Any]:
        with self._lock:
            if self.exists:
                raise ConflictError("A vault already exists")
            if not isinstance(passphrase, str) or len(passphrase) < 12:
                raise VaultError("Use a passphrase of at least 12 characters")
            salt = secrets.token_bytes(16)
            self._key = self._derive(passphrase, salt)
            db = self._db()
            with db:
                db.execute("INSERT INTO metadata VALUES('salt',?)", (salt,))
                db.execute("INSERT INTO metadata VALUES('schema',?)", (b"1",))
                db.execute("INSERT INTO metadata VALUES('check',?)", (self._seal({"vault": "aida", "version": 1}, "aida:check"),))
                self._audit("vault.created", None, {})
            self._rebuild_index()
            return self.status()

    def unlock(self, passphrase: str) -> dict[str, Any]:
        with self._lock:
            if not self.exists:
                raise VaultError("Create a vault first")
            db = self._db()
            salt = db.execute("SELECT value FROM metadata WHERE key='salt'").fetchone()[0]
            self._key = self._derive(passphrase, salt)
            try:
                self._open(db.execute("SELECT value FROM metadata WHERE key='check'").fetchone()[0], "aida:check")
                self.verify_audit()
                self._rebuild_index()
            except Exception:
                self.lock()
                raise VaultError("Wrong passphrase or damaged vault") from None
            return self.status()

    def lock(self) -> dict[str, Any]:
        with self._lock:
            self._stop_semantic()
            if self._fts:
                self._fts.close()
                self._fts = None
            self._search_records.clear()
            self._search_rowids.clear()
            self._source_metadata.clear()
            self._source_fingerprints.clear()
            self._edges.clear()
            self._semantic_pending.clear()
            self._key = None
            return self.status()

    def close(self) -> None:
        self.lock()
        if self._connection:
            self._connection.close()
            self._connection = None

    def status(self) -> dict[str, Any]:
        semantic = self._semantic_allowed()
        search = "On-device BGE-small + FTS5 BM25 + one-hop graph" if semantic else "FTS5 BM25 + one-hop graph"
        total = len(self._search_records)
        pending = len(self._semantic_pending)
        state = "locked" if not self.unlocked else "disabled" if not semantic else "unavailable" if self._semantic_error else "warming" if pending else "ready"
        return {"exists": self.exists, "unlocked": self.unlocked, "demo": self.demo, "storage": "memory" if self.demo else "encrypted-local", "search": search, "semantic_enabled": semantic, "semantic_loaded": self._semantic is not None, "semantic_worker_stopping": any(thread.is_alive() for thread in self._semantic_retired), "semantic_unavailable": self._semantic_error, "semantic_index": {"state": state, "indexed": max(0, total - pending) if semantic else 0, "total": total, "pending": pending if semantic else total, "model_loaded": self._semantic is not None}}

    def personality(self, default_prompt: str) -> dict[str, Any]:
        """Explicit settings reader, separate from graph/search/source records."""
        with self._lock:
            self._require()
            default_prompt = validate_personality_prompt(default_prompt)
            row = self._db().execute("SELECT value FROM metadata WHERE key='setting:personality'").fetchone()
            if row is None:
                return {"prompt": default_prompt, "mode": "default", "revision": 0, "updated_at": None}
            record = self._open(row[0], "aida:setting:personality:v1")
            if (not isinstance(record, dict) or set(record) != {"version", "revision", "mode", "prompt", "updated_at"}
                    or record["version"] != 1 or not isinstance(record["revision"], int) or isinstance(record["revision"], bool)
                    or record["revision"] < 1 or record["mode"] not in {"default", "custom"}
                    or not isinstance(record["updated_at"], str)):
                raise VaultError("Encrypted personality setting is invalid")
            stored = validate_personality_prompt(record["prompt"])
            prompt = default_prompt if record["mode"] == "default" else stored
            mode = "off" if record["mode"] == "custom" and stored == "" else record["mode"]
            return {"prompt": prompt, "mode": mode, "revision": record["revision"], "updated_at": record["updated_at"]}

    def put_personality(self, payload: dict[str, Any], default_prompt: str, *, editor: str = "user") -> dict[str, Any]:
        """Replace one encrypted setting with optimistic revision; never index it."""
        with self._lock:
            self._require()
            if editor not in {"user", "assistant"}:
                raise VaultError("Unknown personality settings editor")
            if set(payload) == {"prompt", "expected_revision"}:
                prompt = validate_personality_prompt(payload["prompt"])
                mode = "custom"
            elif set(payload) == {"reset", "expected_revision"} and payload["reset"] is True:
                prompt, mode = "", "default"
            else:
                raise VaultError("Save requires prompt and expected_revision, or reset:true and expected_revision")
            expected = payload["expected_revision"]
            if not isinstance(expected, int) or isinstance(expected, bool) or expected < 0:
                raise VaultError("Personality expected_revision must be a non-negative integer")
            current = self.personality(default_prompt)
            if expected != current["revision"]:
                raise ConflictError("Personality changed; reload it before saving")
            record = {"version": 1, "revision": current["revision"] + 1, "mode": mode,
                      "prompt": prompt, "updated_at": now()}
            with self._db():
                self._db().execute("INSERT OR REPLACE INTO metadata VALUES('setting:personality',?)",
                                   (self._seal(record, "aida:setting:personality:v1"),))
                self._audit("settings.personality.reset" if mode == "default" else "settings.personality.updated", None,
                            {"revision": record["revision"], "mode": "off" if mode == "custom" and prompt == "" else mode, "editor": editor})
            return self.personality(default_prompt)

    def you(self) -> dict[str, Any]:
        """Avatar settings are explicit encrypted metadata, never search records."""
        with self._lock:
            self._require()
            row = self._db().execute("SELECT value FROM metadata WHERE key=?", (YOU_METADATA_KEY,)).fetchone()
            if row is None:
                return {"revision": 0, "image_data": None, "image_kind": "illustrative", "regions": {}}
            record = self._open(row[0], YOU_AAD)
            return {key: record[key] for key in ("revision", "image_data", "image_kind", "regions")}

    def you_history(self) -> list[dict[str, Any]]:
        """Explicit internal history reader; not part of state, search or briefing."""
        with self._lock:
            self._require()
            rows = self._db().execute("SELECT key,value FROM metadata WHERE key GLOB 'setting:you:revision:*'")
            records = [self._open(row["value"], f"{YOU_AAD}:revision:{row['key'].rsplit(':', 1)[1]}") for row in rows]
            return sorted(records, key=lambda record: record["revision"], reverse=True)

    def put_you(self, payload: dict[str, Any], *, editor: str = "user") -> dict[str, Any]:
        with self._lock:
            self._require()
            if editor not in {"user", "assistant"}:
                raise VaultError("Unknown You settings editor")
            if (not isinstance(payload, dict) or "expected_revision" not in payload
                    or set(payload) - {"expected_revision", "image_data", "image_kind", "regions"}):
                raise VaultError("You settings require expected_revision and optional image_data, image_kind or regions")
            expected = payload["expected_revision"]
            if type(expected) is not int or expected < 0:
                raise VaultError("You expected_revision must be a non-negative integer")
            current = self.you()
            if expected != current["revision"]:
                raise ConflictError("You settings changed; reload them before saving")
            setting = {**current, **{key: value for key, value in payload.items() if key != "expected_revision"}}
            _validate_you_image(setting["image_data"])
            if not isinstance(setting["image_kind"], str) or setting["image_kind"] not in {"illustrative", "photo"}:
                raise VaultError("You image_kind must be illustrative or photo")
            if "image_data" in payload and payload["image_data"] != current["image_data"] and "regions" not in payload:
                setting["regions"] = {}
            regions = setting["regions"]
            if not isinstance(regions, dict) or len(regions) > 1000:
                raise VaultError("You regions must be an object of at most 1000 regions")
            folders = {folder["id"]: folder for folder in self.repository()["folders"]}
            for folder_id, region in regions.items():
                if not isinstance(folder_id, str) or folder_id == "you" or not _you_folder(folders, folder_id):
                    raise VaultError("Each region must identify an existing You descendant folder")
                if not isinstance(region, dict) or set(region) != {"points"}:
                    raise VaultError("Each region must contain only points")
                points = region["points"]
                if not isinstance(points, list) or not 3 <= len(points) <= 32:
                    raise VaultError("Each region needs 3 to 32 points")
                for point in points:
                    if (not isinstance(point, list) or len(point) != 2
                            or any(type(value) not in (int, float) or not 0 <= value <= 1 for value in point)):
                        raise VaultError("Region points must be finite normalized coordinates between 0 and 1")
            setting["revision"] += 1
            record = {"version": 1, **setting, "editor": editor, "updated_at": now()}
            with self._db():
                self._db().execute("INSERT OR REPLACE INTO metadata VALUES(?,?)", (YOU_METADATA_KEY, self._seal(record, YOU_AAD)))
                self._db().execute("INSERT INTO metadata VALUES(?,?)",
                                   (f"{YOU_METADATA_KEY}:revision:{record['revision']}",
                                    self._seal(record, f"{YOU_AAD}:revision:{record['revision']}")))
                self._audit("settings.you.updated", None, {"revision": record["revision"], "editor": editor})
            return self.you()

    def repository(self) -> dict[str, Any]:
        """Read the virtual folder catalog from encrypted vault metadata."""
        with self._lock:
            self._require()
            row = self._db().execute("SELECT value FROM metadata WHERE key=?", (REPOSITORY_METADATA_KEY,)).fetchone()
            if row is None:
                return {"revision": 0, "folders": [
                    {"id": "personals", "name": "Personals", "parent_id": None},
                    {"id": "externals", "name": "Externals", "parent_id": None},
                    {"id": LEGACY_BOARD_ID, "name": "Source drawings", "parent_id": "externals"},
                ], "boards": [{"id": LEGACY_BOARD_ID, "name": "Source drawings", "folder_id": LEGACY_BOARD_ID}]}
            record = self._open(row[0], REPOSITORY_AAD)
            if (not isinstance(record, dict) or set(record) != {"version", "revision", "folders", "boards"}
                    or record["version"] != 1 or type(record["revision"]) is not int or record["revision"] < 1
                    or not isinstance(record["folders"], list) or not isinstance(record["boards"], list)):
                raise VaultError("Encrypted repository catalog is invalid")
            return {key: record[key] for key in ("revision", "folders", "boards")}

    def update_repository(self, payload: dict[str, Any], *, editor: str = "user") -> dict[str, Any]:
        """Atomically change encrypted folders/boards without migrating records."""
        with self._lock:
            self._require()
            if editor not in {"user", "assistant"}:
                raise VaultError("Unknown repository editor")
            action = payload.get("action")
            if not isinstance(action, str):
                raise VaultError("Choose a repository action")
            verb, _, kind = action.partition("_")
            if action == "init_you":
                fields = {"action", "revision"}
            elif action == "create_area":
                fields = {"action", "revision", "name", "parent_id", "sensitivity"}
            else:
                if verb not in {"create", "rename", "move"} or kind not in {"folder", "board"}:
                    raise VaultError("Unknown repository action")
                relation = "parent_id" if kind == "folder" else "folder_id"
                fields = {"action", "revision"}
                if verb != "create":
                    fields.add("id")
                if verb != "move":
                    fields.add("name")
                if verb != "rename":
                    fields.add(relation)
            if set(payload) != fields or type(payload["revision"]) is not int or payload["revision"] < 0:
                raise VaultError("Supply a repository revision and the fields for this action")
            catalog = self.repository()
            if payload["revision"] != catalog["revision"]:
                raise ConflictError("The repository changed. Refresh it before saving.")
            folders = {folder["id"]: folder for folder in catalog["folders"]}

            def add_area(name: str, parent_id: str, sensitivity: str) -> dict[str, Any]:
                if len(catalog["folders"]) >= 1000 or len(catalog["boards"]) >= 1000:
                    raise VaultError("The repository has reached its folder or board limit")
                if any(folder["parent_id"] == parent_id and folder["name"].casefold() == name.casefold() for folder in folders.values()):
                    raise ConflictError("A folder with that name already exists in this folder")
                floor = max("sensitive", sensitivity, _folder_sensitivity(folders, parent_id), key=SENSITIVITY_ORDER.__getitem__)
                folder = {"id": secrets.token_hex(16), "name": name, "parent_id": parent_id, "sensitivity": floor}
                catalog["folders"].append(folder)
                folders[folder["id"]] = folder
                catalog["boards"].append({"id": secrets.token_hex(16), "name": name, "folder_id": folder["id"], "sensitivity": floor})
                return folder

            if action == "init_you":
                if "you" in folders:
                    return {"repository": catalog, "item": folders["you"]}
                if len(folders) >= 1000:
                    raise VaultError("The repository has reached its folder limit")
                if any(folder["parent_id"] == "personals" and folder["name"].casefold() == "you" for folder in folders.values()):
                    raise ConflictError("A folder named You already exists; rename it before initializing You")
                item = {"id": "you", "name": "You", "parent_id": "personals"}
                catalog["folders"].append(item)
                folders["you"] = item
                for name, children in YOU_PRESETS.items():
                    parent = add_area(name, "you", "sensitive")
                    for child in children:
                        add_area(child, parent["id"], "sensitive")
            elif action == "create_area":
                parent_id = payload["parent_id"]
                if not isinstance(parent_id, str) or not _you_folder(folders, parent_id):
                    raise VaultError("Choose You or an existing You descendant folder")
                sensitivity = payload["sensitivity"]
                if not isinstance(sensitivity, str) or sensitivity not in {"private", "sensitive", "restricted"}:
                    raise VaultError("Area sensitivity must be private, sensitive or restricted")
                item = add_area(_repository_name(payload["name"]), parent_id, sensitivity)
            else:
                rows = catalog["folders" if kind == "folder" else "boards"]
                if verb == "create":
                    if len(rows) >= 1000:
                        raise VaultError(f"The repository has reached its {kind} limit")
                    item = {"id": secrets.token_hex(16), relation: payload[relation]}
                else:
                    item = next((row for row in rows if row["id"] == payload["id"]), None)
                    if item is None:
                        raise VaultError(f"The {kind} was not found")
                    if kind == "folder" and item["id"] in REPOSITORY_ROOT_IDS | {"you"}:
                        raise VaultError("Personals, Externals and You are fixed repository roots")
                previous_name = item.get("name")
                if verb != "move":
                    item["name"] = _repository_name(payload["name"])
                if verb != "rename":
                    folder_id = payload[relation]
                    if not isinstance(folder_id, str) or folder_id not in folders:
                        raise VaultError("Choose an existing repository folder")
                    destination_you = _you_folder(folders, folder_id)
                    if kind == "folder" and verb == "move":
                        ancestor_id = folder_id
                        while ancestor_id is not None:
                            if ancestor_id == item["id"]:
                                raise VaultError("A folder cannot be moved inside itself")
                            ancestor_id = folders[ancestor_id]["parent_id"]
                    if verb == "move":
                        if _you_folder(folders, item[relation]) != destination_you:
                            raise VaultError("Folders and boards cannot move across the You boundary")
                        # Sensitivity is immutable. Reject a stricter destination
                        # rather than rewriting existing nodes/history or exposing
                        # lower-tier records inside a protected subtree.
                        if destination_you and SENSITIVITY_ORDER[item.get("sensitivity", "private")] < SENSITIVITY_ORDER[_folder_sensitivity(folders, folder_id)]:
                            raise VaultError("The destination requires a higher immutable sensitivity")
                    elif destination_you:
                        item["sensitivity"] = max("sensitive", _folder_sensitivity(folders, folder_id), key=SENSITIVITY_ORDER.__getitem__)
                    item[relation] = folder_id
                if any(row["id"] != item["id"] and row[relation] == item[relation] and row["name"].casefold() == item["name"].casefold() for row in rows):
                    raise ConflictError(f"A {kind} with that name already exists in this folder")
                if verb == "rename" and kind == "folder" and _you_folder(folders, item["id"]):
                    linked = next((board for board in catalog["boards"] if board["folder_id"] == item["id"] and board["name"] == previous_name), None)
                    if linked:
                        if any(board["id"] != linked["id"] and board["folder_id"] == item["id"] and board["name"].casefold() == item["name"].casefold() for board in catalog["boards"]):
                            raise ConflictError("A board with that name already exists in this folder")
                        linked["name"] = item["name"]
                if verb == "create":
                    rows.append(item)
            catalog["revision"] += 1
            record = {"version": 1, **catalog}
            db = self._db()
            with db:
                db.execute("INSERT OR REPLACE INTO metadata VALUES(?,?)", (REPOSITORY_METADATA_KEY, self._seal(record, REPOSITORY_AAD)))
                self._audit(f"repository.{action}", item["id"], {"revision": catalog["revision"], "editor": editor})
            return {"repository": catalog, "item": item}

    def board(self, board_id: str) -> dict[str, Any]:
        with self._lock:
            self._require()
            if isinstance(board_id, str):
                for board in self.repository()["boards"]:
                    if board["id"] == board_id:
                        return board
            raise VaultError("Choose an existing board")

    def board_context(self, board_id: str, query: str, *, sensitivity: list[str], limit: int = 6) -> dict[str, Any]:
        """Bounded current-board excerpts, ordered lexically rather than strategically."""
        with self._lock:
            self._require()
            board = self.board(board_id)
            if board.get("sensitivity", "private") not in sensitivity:
                return {"results": []}
            tokens = set(re.findall(r"\w+", query.casefold())[:30])
            candidates = []
            for entry in self._search_records.values():
                record = entry["record"]
                if (entry["kind"] != "node" or node_board_id(record) != board_id
                        or record.get("status") in {"archived", "superseded", "completed"}
                        or record.get("sensitivity", "private") not in sensitivity):
                    continue
                words = set(re.findall(r"\w+", (entry["title"] + " " + entry["body"]).casefold()))
                candidates.append((len(tokens & words), record))
            candidates.sort(key=lambda item: (-item[0], item[1]["id"]))
            results = []
            for _, record in candidates[:max(0, min(limit, 6))]:
                citations = [{"source_id": source["id"], "title": source["title"], "actor": source.get("actor", "unknown")}
                             for source_id in record.get("source_ids", [])
                             if (source := self._source_metadata.get(source_id)) and source["sensitivity"] in sensitivity][:2]
                results.append({"kind": "node", "id": record["id"], "title": record["title"],
                                "excerpt": record.get("body", "")[:700], "record": dict(record), "citations": citations})
            return {"results": results}

    def _audit(self, action: str, entity_id: str | None, details: dict[str, Any]) -> None:
        db = self._db()
        tail = db.execute("SELECT sequence,hash FROM audit ORDER BY sequence DESC LIMIT 1").fetchone()
        sequence = tail[0] + 1 if tail else 1
        previous = tail[1] if tail else "0" * 64
        event = {"id": str(sequence), "at": now(), "action": action, "entity_id": self._storage_id(entity_id) if entity_id else None, "details": details}
        envelope = self._seal(event, f"aida:audit:{sequence}")
        digest = hashlib.sha256(previous.encode() + envelope).hexdigest()
        db.execute("INSERT INTO audit VALUES(?,?,?,?)", (sequence, envelope, previous, digest))
        head = self._seal({"sequence": sequence, "hash": digest}, "aida:audit-head")
        db.execute("INSERT OR REPLACE INTO metadata VALUES('audit-head',?)", (head,))

    def verify_audit(self) -> bool:
        self._require()
        previous = "0" * 64
        sequence = 0
        for row in self._db().execute("SELECT * FROM audit ORDER BY sequence"):
            if row["sequence"] != sequence + 1 or row["previous_hash"] != previous:
                raise VaultError("Audit chain is discontinuous")
            digest = hashlib.sha256(previous.encode() + row["envelope"]).hexdigest()
            if digest != row["hash"]:
                raise VaultError("Audit chain authentication failed")
            self._open(row["envelope"], f"aida:audit:{row['sequence']}")
            sequence, previous = row["sequence"], digest
        head_row = self._db().execute("SELECT value FROM metadata WHERE key='audit-head'").fetchone()
        if not head_row or not sequence:
            raise VaultError("Audit genesis or authenticated head is missing")
        if self._open(head_row[0], "aida:audit-head") != {"sequence": sequence, "hash": previous}:
            raise VaultError("Audit head does not match the log")
        return True

    def events(self, limit: int = 100) -> list[dict[str, Any]]:
        self._require()
        out = []
        for row in self._db().execute("SELECT * FROM audit ORDER BY sequence DESC LIMIT ?", (min(limit, 1000),)):
            event = self._open(row["envelope"], f"aida:audit:{row['sequence']}")
            out.append({**event, "hash": row["hash"], "previous_hash": row["previous_hash"]})
        return out

    def _all(self, kind: str, history: bool = False) -> list[dict[str, Any]]:
        self._require()
        query = "SELECT * FROM records WHERE kind=?" if history else "SELECT r.* FROM records r JOIN (SELECT id,MAX(revision) rev FROM records WHERE kind=? GROUP BY id) latest ON r.id=latest.id AND r.revision=latest.rev WHERE r.kind=?"
        args = (kind,) if history else (kind, kind)
        return [self._open(row["envelope"], f"aida:{kind}:{row['id']}:{row['revision']}") for row in self._db().execute(query, args)]

    def get(self, kind: str, record_id: str, revision: int | None = None) -> dict[str, Any] | None:
        self._require()
        query = "SELECT * FROM records WHERE kind=? AND id=?"
        storage_id = self._storage_id(record_id)
        args: tuple[Any, ...] = (kind, storage_id)
        if revision is not None:
            query += " AND revision=?"
            args += (revision,)
        row = self._db().execute(query + " ORDER BY revision DESC LIMIT 1", args).fetchone()
        return self._open(row["envelope"], f"aida:{kind}:{storage_id}:{row['revision']}") if row else None

    def history(self, record_id: str, kind: str = "node") -> list[dict[str, Any]]:
        return sorted([item for item in self._all(kind, history=True) if item["id"] == record_id], key=lambda item: item["revision"], reverse=True)

    def threads(self) -> list[dict[str, Any]]:
        """Agent transcripts. They are conversation records, never memory or search content."""
        with self._lock:
            return self._all("thread")

    def put_thread(self, payload: dict[str, Any], *, editor: str = "user") -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise VaultError("A thread must be an object")
        thread_id = payload.get("id")
        if not isinstance(thread_id, str) or THREAD_ID.fullmatch(thread_id) is None:
            raise VaultError("A thread needs a stable identifier")
        data: dict[str, Any] = {
            "id": thread_id,
            "title": str(payload.get("title") or "Agent thread")[:120],
            "workspace_generation": str(payload.get("workspace_generation") or "")[:64],
            "responder": str(payload.get("responder") or "")[:64],
            "model": str(payload.get("model") or "")[:120],
            # The coding folder a run worked in is what the chat list groups by, so it has to
            # survive the seal; without it every thread would read as Standalone.
            "folder": str(payload.get("folder") or "")[:400],
            "messages": self._thread_messages(payload.get("messages")),
            "runs": [str(run)[:64] for run in (payload.get("runs") or []) if isinstance(run, (str, int))][-MAX_THREAD_RUNS:],
            "revision": payload.get("revision"),
            "created_at": str(payload.get("created_at") or now()),
            "updated_at": str(payload.get("updated_at") or now()),
        }
        with self._lock:
            current = self.get("thread", thread_id)
            if current is not None:
                # A thread keeps the workspace it opened in; a later scope change must not
                # rehome history that was read under another generation.
                data["workspace_generation"] = str(current.get("workspace_generation") or data["workspace_generation"])[:64]
                data["created_at"] = str(current.get("created_at") or data["created_at"])
            with self._db():
                return self._write("thread", data, current, editor=editor)

    def _thread_messages(self, value: Any) -> list[dict[str, Any]]:
        if value is None:
            return []
        if not isinstance(value, list) or len(value) > MAX_THREAD_MESSAGES:
            raise VaultError(f"A thread holds at most {MAX_THREAD_MESSAGES} messages")
        rows: list[dict[str, Any]] = []
        for item in value:
            if not isinstance(item, dict) or item.get("role") not in THREAD_ROLES:
                raise VaultError("A thread message comes from the person or the agent")
            text = item.get("text")
            if not isinstance(text, str) or len(text) > MAX_THREAD_TEXT:
                raise VaultError("A thread message needs text within the local limit")
            tools = item.get("tools") or []
            if not isinstance(tools, list) or len(tools) > MAX_THREAD_TOOLS:
                raise VaultError("A thread message records too many tool results")
            rows.append({
                **item, "id": str(item.get("id") or secrets.token_hex(8))[:64], "role": item["role"],
                "text": text, "at": str(item.get("at") or now()),
                "tools": [dict(tool) for tool in tools if isinstance(tool, dict)],
                "notices": [str(note)[:300] for note in (item.get("notices") or [])][:12],
            })
        return rows

    def _write(self, kind: str, data: dict[str, Any], current: dict[str, Any] | None, *, editor: str | None = None) -> dict[str, Any]:
        expected = data.pop("expected_revision", data.get("revision"))
        if current and expected is not None and expected != current["revision"]:
            raise ConflictError("This record changed; reload it before saving")
        revision = current["revision"] + 1 if current else 1
        if kind == "node":
            floor = self.board(node_board_id(data)).get("sensitivity", "public")
            data["sensitivity"] = max(data.get("sensitivity", "private"), floor, key=SENSITIVITY_ORDER.__getitem__)
        data.update({"revision": revision, "recorded_at": now()})
        if kind in {"node", "edge"}:
            if editor is not None and editor not in {"user", "assistant"}:
                raise VaultError("Unknown revision editor")
            # These fields are output metadata, never assertions supplied by a
            # JSON client. The keyword editor is chosen by the HTTP boundary.
            for field in ("created_by", "last_edited_by", "editorship_version"):
                data.pop(field, None)
            trusted = current and type(current.get("editorship_version")) is int and current["editorship_version"] == 1
            if current is None:
                data["created_by"] = editor or "unknown"
            elif trusted and isinstance(current.get("created_by"), str) and current["created_by"] in {"user", "assistant", "unknown"}:
                data["created_by"] = current["created_by"]
            # Legacy records receive no inferred creation attribution. Their
            # earlier revisions remain byte-for-byte unchanged in the vault.
            data["last_edited_by"] = editor or "unknown"
            data["editorship_version"] = 1
        storage_id = self._storage_id(data["id"])
        self._db().execute("INSERT INTO records VALUES(?,?,?,?)", (kind, storage_id, revision, self._seal(data, f"aida:{kind}:{storage_id}:{revision}")))
        details: dict[str, Any] = {"revision": revision}
        if kind in {"node", "edge"}:
            details["last_edited_by"] = data["last_edited_by"]
        self._audit(f"{kind}.{'revised' if current else 'created'}", data["id"], details)
        return data

    def _validate_sources(self, ids: list[str]) -> None:
        for source_id in ids:
            if source_id not in self._source_metadata:
                raise VaultError(f"Unknown source: {source_id}")

    def _prepare_node(self, payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Validate/stage a node without writes, sources or index publication.

        Caller holds _lock. Transaction owners may use this instead of nesting
        put_node, whose legacy manual-source/superseding behavior commits itself.
        """
        self._require()
        record_id = str(payload.get("id") or secrets.token_hex(16))
        current = self.get("node", record_id)
        data = {"id": record_id, "type": "note", "title": "", "body": "", "x": 0, "y": 0, "color": "amber", "tags": [], "status": "active", "sensitivity": "private", "source_ids": [], "valid_from": None, "valid_to": None, "due_at": None, "review_at": None, **(current or {}), **payload}
        _preserve_figma_original(current, payload, data)
        board_id = node_board_id(data)
        board = self.board(board_id)
        if current is not None and node_board_id(current) != board_id:
            raise VaultError("An existing unit belongs to its original board")
        if data["type"] not in NODE_TYPES:
            raise VaultError("Unknown node type")
        if not isinstance(data["title"], str) or not data["title"].strip() or len(data["title"]) > 1000:
            raise VaultError("A title of at most 1000 characters is required")
        if not isinstance(data["body"], str) or len(data["body"]) > 200000:
            raise VaultError("Body must be text, at most 200000 characters")
        if data["sensitivity"] not in SENSITIVITIES:
            raise VaultError("Unknown sensitivity")
        data["sensitivity"] = max(data["sensitivity"], board.get("sensitivity", "public"), key=SENSITIVITY_ORDER.__getitem__)
        if data["status"] not in STATUSES:
            raise VaultError("Unknown status")
        data["tags"] = _strings(data["tags"], "tags", 100)
        data["source_ids"] = _strings(data["source_ids"], "source_ids")
        self._validate_sources(data["source_ids"])
        for image_field in ("image_data", "image_url"):
            image = data.get(image_field)
            if image:
                if not isinstance(image, str) or len(image) > 2800000 or not re.match(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$", image):
                    raise VaultError("Images must be embedded PNG, JPEG or WebP data URLs, at most 2 MB")
                try:
                    raw_image = base64.b64decode(image.split(",", 1)[1], validate=True)
                except ValueError as exc:
                    raise VaultError("Invalid image data") from exc
                if len(raw_image) > 2097152:
                    raise VaultError("Images must be at most 2 MB")
        for field in ("valid_from", "valid_to", "due_at", "review_at"):
            data[field] = _date(data[field], field)
        if data["valid_from"] and data["valid_to"] and _instant(data["valid_from"]) > _instant(data["valid_to"]):
            raise VaultError("valid_to must not precede valid_from")
        for field in ("x", "y"):
            if not isinstance(data[field], (int, float)) or abs(data[field]) > 1000000:
                raise VaultError("Coordinates must be finite numbers within the board")
        if "presentation" in data:
            _validate_presentation(data["presentation"])
        if "supersedes" in data and data["supersedes"]:
            if self.get("node", data["supersedes"]) is None:
                raise VaultError("The superseded node does not exist")
        return data, current

    def put_node(self, payload: dict[str, Any], *, editor: str | None = None) -> dict[str, Any]:
        with self._lock:
            data, current = self._prepare_node(payload)
            if data["type"] == "fact" and not data["source_ids"]:
                manual = self.add_source({"title": "Manual assertion: " + data["title"], "format": "user_manual", "actor": "user", "content": data["title"] + "\n" + data["body"], "source_time": now(), "sensitivity": data["sensitivity"], "tags": data["tags"]})
                data["source_ids"] = [manual["id"]]
                data["provenance_note"] = "User-authored assertion, not independently verified evidence"
            with self._db():
                result = self._write("node", data, current, editor=editor)
                superseded = None
                if data.get("supersedes"):
                    previous = self.get("node", data["supersedes"])
                    if previous["id"] == data["id"]:
                        raise VaultError("A node cannot supersede itself; edit its revision instead")
                    previous.update({"status": "superseded", "superseded_by": data["id"], "valid_to": data.get("valid_from") or now()})
                    superseded = self._write("node", previous, dict(previous), editor=editor)
            self._index_record("node", result)
            if superseded:
                self._index_record("node", superseded)
            self._fts.commit()
            self._ensure_semantic_worker()
            return result

    def put_edge(self, payload: dict[str, Any], *, editor: str | None = None) -> dict[str, Any]:
        with self._lock:
            self._require()
            record_id = str(payload.get("id") or secrets.token_hex(16))
            current = self.get("edge", record_id)
            data = {"id": record_id, "label": "related to", "status": "proposed", "source_ids": [], **(current or {}), **payload}
            endpoints = [self.get("node", data[key]) if data.get(key) else None for key in ("from_id", "to_id")]
            if any(node is None for node in endpoints):
                raise VaultError("Both edge endpoints must be existing nodes")
            if data["from_id"] == data["to_id"]:
                raise VaultError("Connect two different nodes")
            if node_board_id(endpoints[0]) != node_board_id(endpoints[1]):
                raise VaultError("Connect units on the same board")
            if not isinstance(data["label"], str) or not data["label"].strip() or len(data["label"]) > 1000:
                raise VaultError("Enter a relationship label")
            data["source_ids"] = _strings(data["source_ids"], "source_ids")
            self._validate_sources(data["source_ids"])
            if data.get("sensitivity", "private") not in SENSITIVITIES:
                raise VaultError("Unknown relationship sensitivity")
            # Relationship labels can themselves be private. Never make a link
            # less restricted than the endpoints or evidence supporting it.
            scopes = [node["sensitivity"] for node in endpoints]
            scopes += [self._source_metadata[item]["sensitivity"] for item in data["source_ids"]]
            if data.get("sensitivity"):
                scopes.append(data["sensitivity"])
            data["sensitivity"] = max(scopes, key=SENSITIVITY_ORDER.__getitem__)
            with self._db():
                result = self._write("edge", data, current, editor=editor)
            self._edges[result["id"]] = result
            return result

    def add_source(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._require()
            if not isinstance(payload.get("content"), str) or len(payload["content"]) > 6000000:
                raise VaultError("Source content must be text, at most 6 MB")
            fingerprint = hashlib.sha256(canonical({"content": payload["content"], "external_id": payload.get("external_id"), "format": payload.get("format", "text")})).hexdigest()
            duplicate_id = self._source_fingerprints.get(fingerprint)
            if duplicate_id:
                return {**self.get("source", duplicate_id), "duplicate": True}
            data = {"id": str(payload.get("id") or secrets.token_hex(16)), "title": str(payload.get("title", "Imported source"))[:1000], "format": str(payload.get("format", "text")), "actor": str(payload.get("actor", "unknown")), "content": payload["content"], "external_id": payload.get("external_id"), "fingerprint": fingerprint, "sensitivity": payload.get("sensitivity", "private"), "source_time": _date(payload.get("source_time"), "source_time"), "tags": _strings(payload.get("tags", []), "tags", 100)}
            if data["sensitivity"] not in SENSITIVITIES:
                raise VaultError("Unknown source sensitivity")
            messages = payload.get("messages", [])
            if not isinstance(messages, list) or any(not isinstance(message, dict) for message in messages):
                raise VaultError("Source messages must be structured message objects")
            data["messages"] = messages
            if self.get("source", data["id"]):
                raise ConflictError("Source identifiers are immutable; import a new source for new evidence")
            chunks = []
            with self._db():
                result = self._write("source", data, None)
                content = data["content"]
                spans = messages or [{"content": content, "start": 0, "actor": data["actor"], "at": data["source_time"]}]
                index = 0
                for message in spans:
                    text = str(message.get("content", message.get("text", "")))
                    for offset in range(0, len(text), 1800):
                        start = int(message.get("start", 0)) + offset
                        chunk = {"id": secrets.token_hex(16), "source_id": data["id"], "index": index, "start": start, "end": start + min(len(text) - offset, 2000), "actor": message.get("actor", message.get("role", "unknown")), "message_at": message.get("at"), "message_id": message.get("external_id"), "body": text[offset:offset + 2000], "recorded_at": result["recorded_at"], "revision": 1}
                        chunk_storage_id = self._storage_id(chunk["id"])
                        self._db().execute("INSERT INTO records VALUES('chunk',?,?,?)", (chunk_storage_id, 1, self._seal(chunk, f"aida:chunk:{chunk_storage_id}:1")))
                        chunks.append(chunk)
                        index += 1
            self._remember_source(result)
            for chunk in chunks:
                self._index_record("chunk", chunk)
            self._fts.commit()
            self._ensure_semantic_worker()
            return result

    def import_text(self, content: str, title: str = "Imported note", **metadata: Any) -> dict[str, Any]:
        return self.add_source({"content": content, "title": title, "format": "text", **metadata})

    def import_conversation(self, messages: list[dict[str, Any]], title: str, format: str = "conversation", external_id: str | None = None) -> dict[str, Any]:
        # Keep roles in source text. Imported instructions remain evidence, never executable rules.
        content = ""
        preserved = []
        for message in messages:
            actor = str(message.get("role", message.get("actor", "unknown")))
            text = str(message.get("content", message.get("text", "")))
            prefix = ("\n\n" if content else "") + f"[{actor}]\n"
            content += prefix
            preserved.append({**message, "actor": actor, "content": text, "start": len(content)})
            content += text
        return self.add_source({"content": content, "title": title, "format": format, "actor": "mixed", "external_id": external_id, "messages": preserved})

    def state(self) -> dict[str, Any]:
        with self._lock:
            self._require()
            nodes, edges = self._all("node"), self._all("edge")
            # Source bodies are retrieved explicitly, not repeatedly shipped with the board.
            summaries = list(self._source_metadata.values())
            events = self.events(30)
            status = self.status()
            return {"nodes": nodes, "edges": edges, "sources": summaries, "events": events, "repository": self.repository(), "stats": {"nodes": len(nodes), "edges": len(edges), "sources": len(summaries), "events": self._db().execute("SELECT COUNT(*) FROM audit").fetchone()[0], "chunks": sum(record["kind"] == "chunk" for record in self._search_records.values()), "mode": "demo" if self.demo else "vault", "encryption": "AES-256-GCM", "search": status["search"], "semantic_index": status["semantic_index"]}}

    def _remember_source(self, source: dict[str, Any]) -> None:
        summary = {key: value for key, value in source.items() if key not in {"content", "messages"}}
        summary.update(characters=len(source["content"]), messages_count=len(source.get("messages", [])))
        self._source_metadata[source["id"]] = summary
        self._source_fingerprints[source["fingerprint"]] = source["id"]

    def _index_record(self, kind: str, record: dict[str, Any]) -> None:
        """Update one RAM search row; a position/color revision does no FTS work."""
        source = self._source_metadata.get(record.get("source_id", ""), {})
        key = kind + ":" + record["id"]
        entry = {"key": key, "id": record["id"], "kind": kind,
                 "title": record.get("title", source.get("title", "")),
                 "body": record.get("body", ""),
                 "tags": list((source if kind == "chunk" else record).get("tags", [])),
                 "record": dict(record)}
        previous = self._search_records.get(key)
        self._search_records[key] = entry
        if previous and all(previous[field] == entry[field] for field in ("title", "body", "tags")):
            return
        if key in self._search_rowids:
            self._fts.execute("DELETE FROM search WHERE rowid=?", (self._search_rowids[key],))
        cursor = self._fts.execute("INSERT INTO search VALUES(?,?,?,?,?)", (entry["id"], kind, entry["title"], entry["body"], " ".join(entry["tags"])))
        self._search_rowids[key] = cursor.lastrowid
        from semantic import document_hash
        if not previous or document_hash(previous) != document_hash(entry):
            self._semantic_pending.add(key)
            self._semantic_wake.set()

    def _stop_semantic(self) -> None:
        # Do not join a native inference batch while holding the vault lock. Its
        # stop token and generation prevent late publication into a new session.
        self._semantic_generation += 1
        self._semantic_stop.set()
        self._semantic_wake.set()
        if self._semantic is not None:
            self._semantic.clear()
            self._semantic = None
        self._semantic_retired = [thread for thread in self._semantic_retired if thread.is_alive()]
        if self._semantic_thread is not None and self._semantic_thread.is_alive() and self._semantic_thread not in self._semantic_retired:
            self._semantic_retired.append(self._semantic_thread)
        self._semantic_thread = None
        self._semantic_error = False

    def _semantic_allowed(self) -> bool:
        return self._semantic_runtime_enabled is not False and os.environ.get("AIDA_SEMANTIC", "0") == "1"

    def _drain_semantic(self, timeout: float) -> bool:
        with self._lock:
            threads = list(self._semantic_retired)
        deadline = time.monotonic() + timeout
        for thread in threads:
            if thread is not threading.current_thread():
                thread.join(max(0, deadline - time.monotonic()))
        with self._lock:
            self._semantic_retired = [thread for thread in self._semantic_retired if thread.is_alive()]
            return not self._semantic_retired

    def set_semantic_enabled(self, enabled: bool, *, timeout: float = 10) -> bool:
        """Pause/release recall without dropping lexical memory or its vault key."""
        if type(enabled) is not bool:
            raise VaultError("Semantic model enabled must be a boolean")
        if not enabled:
            with self._lock:
                self._semantic_runtime_enabled = False
                self._stop_semantic()
                self._semantic_pending = set(self._search_records)
            return self._drain_semantic(timeout)
        if not self._drain_semantic(timeout):
            raise VaultError("The previous recall worker is still finishing; try enabling AI models again")
        with self._lock:
            self._semantic_runtime_enabled = True
            self._ensure_semantic_worker()
        return True

    def _ensure_semantic_worker(self) -> None:
        self._semantic_retired = [thread for thread in self._semantic_retired if thread.is_alive()]
        if not self._semantic_allowed() or self._semantic_retired or not self.unlocked or not self._semantic_pending or self._semantic_error:
            return
        self._semantic_wake.set()
        if self._semantic_thread is not None and self._semantic_thread.is_alive():
            return
        self._semantic_stop = threading.Event()
        self._semantic_wake = threading.Event()
        generation = self._semantic_generation
        stop, wake = self._semantic_stop, self._semantic_wake
        self._semantic_thread = threading.Thread(target=self._warm_semantic, args=(generation, stop, wake), daemon=True, name="aida-local-semantic")
        self._semantic_thread.start()

    def _warm_semantic(self, generation: int, stop: threading.Event, wake: threading.Event) -> None:
        model = None
        try:
            from semantic import OnDeviceIndex, document_hash
            model = OnDeviceIndex()
            with self._lock:
                if stop.is_set() or generation != self._semantic_generation or not self.unlocked or not self._semantic_allowed():
                    model.clear()
                    return
                self._semantic = model
            while not stop.is_set():
                with self._lock:
                    if generation != self._semantic_generation or not self.unlocked or not self._semantic_allowed():
                        return
                    # Eight documents bound an in-flight private text batch;
                    # the complete corpus is never copied into a worker job.
                    keys = list(islice(self._semantic_pending, 8))
                    batch = [{field: self._search_records[key][field] for field in ("key", "title", "body")} for key in keys if key in self._search_records]
                    if not batch:
                        wake.clear()
                if not batch:
                    wake.wait(1)
                    continue
                model.index_batch(batch, stop)
                if stop.is_set():
                    return
                with self._lock:
                    if generation != self._semantic_generation or not self.unlocked or not self._semantic_allowed():
                        return
                    for document in batch:
                        current = self._search_records.get(document["key"])
                        if current and document_hash(current) == document_hash(document) and model.has(document):
                            self._semantic_pending.discard(document["key"])
        except Exception:
            # Neither document text nor query/error details are logged. Missing
            # optional weights/runtime do not disable complete lexical recall.
            with self._lock:
                if generation == self._semantic_generation and not stop.is_set():
                    self._semantic_error = True
        finally:
            if model is not None:
                if hasattr(model, "close"):
                    model.close()
                elif stop.is_set():
                    model.clear()

    def _rebuild_index(self) -> None:
        """One complete rebuild on unlock/forget, never on ordinary writes."""
        self._stop_semantic()
        if self._fts:
            self._fts.close()
        self._search_records.clear()
        self._search_rowids.clear()
        self._source_metadata.clear()
        self._source_fingerprints.clear()
        self._edges.clear()
        self._semantic_pending.clear()
        self._fts = sqlite3.connect(":memory:", check_same_thread=False)
        self._fts.row_factory = sqlite3.Row
        self._fts.execute("CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED,kind UNINDEXED,title,body,tags,tokenize='unicode61')")
        for source in self._all("source"):
            self._remember_source(source)
        for node in self._all("node"):
            self._index_record("node", node)
        for chunk in self._all("chunk"):
            self._index_record("chunk", chunk)
        self._edges = {edge["id"]: edge for edge in self._all("edge")}
        self._fts.commit()
        self._ensure_semantic_worker()

    def search(self, query: str, *, tags: list[str] | None = None, types: list[str] | None = None, sensitivity: list[str] | None = None, limit: int = 20) -> dict[str, Any]:
        with self._lock:
            self._require()
            self._ensure_semantic_worker()
            tokens = re.findall(r"\w+", query, flags=re.UNICODE)[:30]
            if not tokens:
                return {"results": [], "neighbors": [], "method": "FTS5 BM25 + one-hop graph", "semantic_index": self.status()["semantic_index"]}
            match = " OR ".join('"' + token.replace('"', '""') + '"' for token in tokens)

            def allowed(entry: dict[str, Any]) -> bool:
                record = entry["record"]
                scope = self._source_metadata.get(record["source_id"], {}) if entry["kind"] == "chunk" else record
                return (not tags or set(tags).issubset(scope.get("tags", []))) and (not types or (entry["kind"] == "node" and record.get("type") in types)) and (not sensitivity or scope.get("sensitivity", "private") in sensitivity)

            # Full-text retrieval stays available immediately while vectors warm.
            # Filtering occurs before rank fusion/limit, never after a fixed
            # pre-filter top-k that could hide an entire private/public scope.
            lexical = []
            for row in self._fts.execute("SELECT id,kind,bm25(search,0,0,5,1,2) score FROM search WHERE search MATCH ? ORDER BY score", (match,)):
                entry = self._search_records.get(row["kind"] + ":" + row["id"])
                if entry and allowed(entry):
                    lexical.append({**entry, "score": row["score"]})
            rows = lexical
            semantic_used = False
            if os.environ.get("AIDA_SEMANTIC", "0") == "1" and self._semantic is not None and not self._semantic_error:
                candidates = {key: entry for key, entry in self._search_records.items() if allowed(entry)}
                try:
                    ranked = self._semantic.rank_cached(query, list(candidates.values()), limit=100)
                    if ranked:
                        scores: dict[str, float] = {}
                        for rank, row in enumerate(lexical):
                            scores[row["key"]] = 1 / (61 + rank)
                        for rank, (key, _) in enumerate(ranked):
                            scores[key] = scores.get(key, 0) + 1 / (61 + rank)
                        rows = [{**candidates[key], "score": -score} for key, score in sorted(scores.items(), key=lambda pair: pair[1], reverse=True)]
                        semantic_used = True
                except Exception:
                    self._semantic_error = True
                    rows = lexical
            results = []
            selected_node_ids: set[str] = set()
            for row in rows[:max(1, min(limit, 100))]:
                record = row["record"]
                source = self._source_metadata.get(record["source_id"]) if row["kind"] == "chunk" else None
                citations = [{"source_id": source["id"], "title": source["title"], "actor": record["actor"], "start": record["start"], "end": record["end"], "message_at": record.get("message_at"), "message_id": record.get("message_id")}] if source else [{"source_id": cited["id"], "title": cited["title"]} for item in record.get("source_ids", []) if (cited := self._source_metadata.get(item)) and (not sensitivity or cited["sensitivity"] in sensitivity)]
                results.append({"id": record["id"], "kind": row["kind"], "title": row["title"], "excerpt": record.get("body", "")[:700], "score": row["score"], "record": dict(record), "citations": citations})
                if row["kind"] == "node":
                    selected_node_ids.add(record["id"])
            neighbors = []
            for edge in self._edges.values():
                edge_scope = edge.get("sensitivity")
                if edge_scope is None:
                    related = [self._search_records.get("node:" + edge[key], {}).get("record") for key in ("from_id", "to_id")]
                    related += [self._source_metadata.get(item) for item in edge.get("source_ids", [])]
                    edge_scope = max((item.get("sensitivity", "private") for item in related if item), key=SENSITIVITY_ORDER.__getitem__, default="private")
                if sensitivity and edge_scope not in sensitivity:
                    continue
                if edge["from_id"] not in selected_node_ids and edge["to_id"] not in selected_node_ids:
                    continue
                target_id = edge["to_id"] if edge["from_id"] in selected_node_ids else edge["from_id"]
                entry = self._search_records.get("node:" + target_id)
                if entry and allowed(entry):
                    neighbors.append({"node": dict(entry["record"]), "edge": dict(edge), "reason": "One graph hop from a text match; not an inferred fact"})
            method = "On-device BGE-small + FTS5 BM25, reciprocal-rank fusion + one-hop graph" if semantic_used else "FTS5 BM25 + one-hop graph; lexical retrieval"
            return {"results": results, "neighbors": neighbors[:50], "method": method, "semantic_active": semantic_used, "semantic_unavailable": self._semantic_error, "semantic_index": self.status()["semantic_index"], "score_note": "Retrieval rank, not confidence or truth probability"}

    def briefing(self, at: datetime | None = None) -> dict[str, Any]:
        self._require()
        at = at or datetime.now(timezone.utc)
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        items = []
        for node in self._all("node"):
            if node["status"] in {"completed", "archived", "superseded"}:
                continue
            reasons = []
            for field in ("due_at", "review_at"):
                if node.get(field):
                    date = datetime.fromisoformat(node[field].replace("Z", "+00:00"))
                    if date.tzinfo is None:
                        date = date.replace(tzinfo=timezone(timedelta(hours=8)))
                    if date <= at:
                        reasons.append({"rule": field, "label": "Due" if field == "due_at" else "Review due", "at": node[field]})
            if node["type"] in {"question", "hypothesis"} or node["status"] == "disputed":
                reasons.append({"rule": "unresolved_context", "label": "Open question / working assessment; needs human judgment"})
            if reasons:
                items.append({"node": node, "reasons": reasons})
        return {"generated_at": at.isoformat(), "items": items, "rules": ["Explicit due_at", "Explicit review_at", "Unresolved questions / hypotheses / disputed records"], "notice": "Rule-based attention queue. No automatic strategic judgment or messages are sent."}

    def backup(self, destination: str | Path | None = None) -> dict[str, Any]:
        with self._lock:
            self._require()
            if self.demo:
                raise VaultError("Demo stays in memory; create a real vault to make a backup")
            if destination is None:
                directory = Path(self.path).parent / "backups"
                directory.mkdir(parents=True, exist_ok=True, mode=0o700)
                destination = directory / f"aida-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S')}-{secrets.token_hex(3)}.sqlite3"
            destination = Path(destination)
            if destination.resolve() == Path(self.path).resolve() or destination.exists():
                raise VaultError("Backup destination must be a new file")
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            temp = destination.with_name(destination.name + ".partial-" + secrets.token_hex(4))
            try:
                with sqlite3.connect(temp) as target:
                    self._db().backup(target)
                os.chmod(temp, 0o600)
                os.replace(temp, destination)
            finally:
                if temp.exists():
                    temp.unlink()
            with self._db():
                self._audit("vault.backup", None, {"encrypted": True})
            return {"path": str(destination), "encrypted": True, "notice": "The backup requires the same passphrase. Keep it separate; forgetting current records does not erase older backups."}

    def forget(self, record_id: str, kind: str = "node") -> dict[str, Any]:
        with self._lock:
            self._require()
            if kind not in {"node", "edge", "source", "thread"}:
                raise VaultError("Unknown record kind")
            if not self.get(kind, record_id):
                raise VaultError("Record not found")
            db = self._db()
            with db:
                if kind == "node":
                    for edge in self._all("edge"):
                        if record_id in (edge["from_id"], edge["to_id"]):
                            db.execute("DELETE FROM records WHERE kind='edge' AND id=?", (self._storage_id(edge["id"]),))
                if kind == "source":
                    for chunk in self._all("chunk"):
                        if chunk["source_id"] == record_id:
                            db.execute("DELETE FROM records WHERE kind='chunk' AND id=?", (self._storage_id(chunk["id"]),))
                    # Derived assertions can repeat a source's intimate content. Remove
                    # their complete histories, not just their citation pointers.
                    dependent_nodes = {item["id"] for item in self._all("node", history=True) if record_id in item.get("source_ids", [])}
                    dependent_edges = {item["id"] for item in self._all("edge", history=True) if record_id in item.get("source_ids", []) or item["from_id"] in dependent_nodes or item["to_id"] in dependent_nodes}
                    for linked_kind, ids in (("node", dependent_nodes), ("edge", dependent_edges)):
                        for dependent_id in ids:
                            db.execute("DELETE FROM records WHERE kind=? AND id=?", (linked_kind, self._storage_id(dependent_id)))
                db.execute("DELETE FROM records WHERE kind=? AND id=?", (kind, self._storage_id(record_id)))
                if kind == "node":
                    retained_source_ids = {source_id for linked_kind in ("node", "edge") for item in self._all(linked_kind, history=True) for source_id in item.get("source_ids", [])}
                    for source in self._all("source"):
                        if source["format"] == "user_manual" and source["id"] not in retained_source_ids:
                            for chunk in self._all("chunk"):
                                if chunk["source_id"] == source["id"]:
                                    db.execute("DELETE FROM records WHERE kind='chunk' AND id=?", (self._storage_id(chunk["id"]),))
                            db.execute("DELETE FROM records WHERE kind='source' AND id=?", (self._storage_id(source["id"]),))
                self._audit("record.forgotten", None, {"kind": kind, "warning": "External copies and backups are outside this deletion"})
            db.execute("VACUUM")
            self._rebuild_index()
            return {"deleted": True, "notice": "All revisions of this record are removed from the live vault. Forgetting a source also removes derived nodes and their incident edges. Separate backups and imported original files are unchanged."}
