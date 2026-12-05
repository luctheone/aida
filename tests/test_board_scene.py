"""Encrypted scene contracts. Every record and credential is disposable fiction."""
from copy import deepcopy
from pathlib import Path
import base64
import tempfile
import unittest
from unittest.mock import patch

from backend.board_scene import (EXPORT_CONSENT, BoardScene, DEFAULTS, bitmap, export_document,
                                 path_data, safe_export_stem)
from backend.memory import ConflictError, LEGACY_BOARD_ID, LockedError, Vault, VaultError


CREDENTIAL = "Disposable fictional scene fixture only"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII="
BOARD = LEGACY_BOARD_ID


class SceneTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "fixture.sqlite3"
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.create(CREDENTIAL)
        self.scenes = BoardScene(self.vault)
        self.counter = 0

    def tearDown(self):
        self.vault.close()
        self.tmp.cleanup()

    def payload(self, **fields):
        self.counter += 1
        return {"action": "apply", "expected_revision": self.scenes.scene(BOARD)["revision"],
                "command_id": f"command-{self.counter}", "label": "Fictional visual edit", **fields}

    def apply(self, **fields):
        return self.scenes.command(BOARD, self.payload(**fields))

    def history_action(self, action):
        self.counter += 1
        return self.scenes.command(BOARD, {"action": action, "expected_revision": self.scenes.scene(BOARD)["revision"],
                                           "command_id": f"history-{self.counter}"})

    def item(self, identifier="visual", **fields):
        current = self.vault.get("board_item", identifier)
        return {"id": identifier, "expected_revision": current["revision"] if current else 0, **fields}

    def node(self, identifier="canonical", **fields):
        current = self.vault.get("node", identifier)
        return {"id": identifier, "expected_revision": current["revision"] if current else 0, **fields}

    def snapshot(self):
        return {"records": [tuple(r) for r in self.vault._db().execute("SELECT * FROM records")],
                "metadata": [tuple(r) for r in self.vault._db().execute("SELECT * FROM metadata")],
                "audit": [tuple(r) for r in self.vault._db().execute("SELECT * FROM audit")],
                "fts": [tuple(r) for r in self.vault._fts.execute("SELECT rowid,* FROM search")],
                "search": deepcopy(self.vault._search_records), "pending": set(self.vault._semantic_pending)}

    def other_board(self):
        return self.vault.update_repository({"action": "create_board", "revision": self.vault.repository()["revision"],
                                              "name": "Other fictional board", "folder_id": "personals"})["item"]["id"]

    def test_read_absent_has_no_writes_no_projection_and_requires_unlock(self):
        self.vault.put_node({"title": "Legacy Working geometry", "x": 12, "y": -8})
        before, disk = self.snapshot(), self.path.read_bytes()
        self.assertEqual(self.scenes.scene(BOARD), {"board_id": BOARD, "revision": 0, "items": [], "can_undo": False, "can_redo": False})
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.path.read_bytes(), disk)
        self.vault.lock()
        with self.assertRaises(LockedError):
            self.scenes.scene(BOARD)

    def test_initial_projection_and_first_edit_commit_atomically_and_undo_to_projection(self):
        payload = self.payload(initial_items=[self.item("source", kind="rect", x=12), self.item("other", x=40)],
                               items=[{"id": "source", "expected_revision": 1, "x": 90}])
        result = self.scenes.command(BOARD, payload)
        self.assertEqual({row["id"]: row["x"] for row in result["scene"]["items"]}, {"source": 90, "other": 40})
        self.assertEqual(self.scenes.command(BOARD, payload), result)
        undone = self.history_action("undo")
        self.assertEqual({row["id"]: row["x"] for row in undone["scene"]["items"]}, {"source": 12, "other": 40})
        self.assertFalse(undone["scene"]["can_undo"])
        self.history_action("redo")
        self.assertEqual(self.vault.get("board_item", "source")["x"], 90)
        with self.assertRaises(ConflictError):
            self.apply(initial_items=[self.item("another")])

    def test_initial_projection_rolls_back_if_edit_or_final_audit_fails(self):
        before = self.snapshot()
        payload = self.payload(initial_items=[self.item("source", kind="rect", x=12)],
                               items=[{"id": "source", "expected_revision": 1, "x": 90}])
        audit = self.vault._audit
        def fail(action, *args, **kwargs):
            if action == "board_scene.command":
                raise RuntimeError("Fictional failed final audit")
            return audit(action, *args, **kwargs)
        with patch.object(self.vault, "_audit", side_effect=fail), self.assertRaises(RuntimeError):
            self.scenes.command(BOARD, payload)
        self.assertEqual(self.snapshot(), before)
        with self.assertRaises(ConflictError):
            self.scenes.command(BOARD, {**payload, "items": [{"id": "source", "expected_revision": 0, "x": 90}]})
        self.assertEqual(self.snapshot(), before)
        with self.assertRaises(VaultError):
            self.apply(initial_items=[self.item("source", text="<visual only>", asset_id="unknown")])
        self.assertEqual(self.snapshot(), before)

    def test_mixed_batch_and_visuals_never_become_searchable_nodes(self):
        result = self.apply(nodes=[self.node(title="Canonical fixture", body="searchableword")],
                            items=[self.item(node_id="canonical"), self.item("drawing", kind="path", path="M0 0 L 10 20 Z"),
                                   self.item("label", text="visualonlyword"), self.item("bitmap", kind="image", asset_id="pixels")],
                            assets=[{"id": "pixels", "data": PNG}])
        self.assertEqual(len(result["scene"]["items"]), 4)
        self.assertEqual(len(result["nodes"]), 1)
        node = result["nodes"][0]
        self.assertEqual((node["type"], node["asserted_by"], node["created_by"]), ("note", "user", "user"))
        self.assertEqual(self.vault._all("edge"), [])
        self.assertEqual(self.vault._all("source"), [])
        self.assertEqual(len(self.vault.search("searchableword")["results"]), 1)
        self.assertEqual(self.vault.search("visualonlyword")["results"], [])
        self.assertEqual(self.scenes.asset(BOARD, "pixels"), {"id": "pixels", "board_id": BOARD, "data": PNG, "sensitivity": "private"})
        self.assertTrue(set(DEFAULTS) <= set(result["scene"]["items"][0]))
        self.assertNotIn("heads", result["scene"])
        self.assertNotIn("changes", result["scene"])

    def test_failure_at_each_write_and_audit_is_atomic_including_index_and_disk(self):
        # All nodes/assets/items and the header/command are written before publishing search.
        payload = self.payload(nodes=[self.node(title="Never committed", body="partialsecret")],
                               items=[self.item(node_id="canonical"), self.item("other", text="partialvisual")],
                               assets=[{"id": "pixels", "data": PNG}])
        before = self.snapshot()
        disk = self.path.read_bytes()
        original = self.vault._write
        for fail_at in range(1, 7):
            calls = 0
            def failing(*args, **kwargs):
                nonlocal calls
                calls += 1
                result = original(*args, **kwargs)
                if calls == fail_at:
                    raise RuntimeError("Injected fixture failure")
                return result
            with self.subTest(fail_at=fail_at), patch.object(self.vault, "_write", side_effect=failing), self.assertRaises(RuntimeError):
                self.scenes.command(BOARD, payload)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(self.path.read_bytes(), disk)
        audit = self.vault._audit
        def fail_final(action, *args):
            audit(action, *args)
            if action == "board_scene.command":
                raise RuntimeError("Injected final audit failure")
        with patch.object(self.vault, "_audit", side_effect=fail_final), self.assertRaises(RuntimeError):
            self.scenes.command(BOARD, payload)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(self.vault.verify_audit())

    def test_validation_and_revision_conflicts_leave_everything_unchanged(self):
        self.apply(items=[self.item(text="Original")])
        payloads = [self.payload(items=[self.item(text="New"), self.item("bad", width=True)]),
                    self.payload(items=[self.item(expected_revision=0)]),
                    self.payload(expected_revision=0),
                    self.payload(nodes=[self.node(title="Staged"), self.node("bad", title="")]),
                    self.payload(nodes=[self.node(title="Staged")], items=[self.item(node_id="missing")])]
        before = self.snapshot()
        for payload in payloads:
            with self.subTest(payload=payload), self.assertRaises(VaultError):
                self.scenes.command(BOARD, payload)
            self.assertEqual(self.snapshot(), before)

    def test_original_source_snapshot_and_old_working_positions_never_change(self):
        source = self.vault.add_source({"title": "Fictional source", "content": "verbatimfixture", "actor": "assistant"})
        provenance = {"file_key": "fixture-file", "node_id": "1:2", "raw_geometry": {"x": -4, "y": 19, "w": 20, "h": 40}}
        node = self.vault.put_node({"id": "canonical", "type": "hypothesis", "title": "Original title", "body": "Original words", "image_data": PNG,
                                    "source_ids": [source["id"]], "asserted_by": "assistant", "figma_provenance": provenance,
                                    "x": 345, "y": 456, "presentation": {"width": 180, "form": "paper"}}, editor="assistant")
        before = self.snapshot()["records"]
        result = self.apply(nodes=[self.node(body="Edited words")], items=[self.item(node_id="canonical", x=-909, width=520)])
        edited = result["nodes"][0]
        for field in ("x", "y", "presentation", "source_ids", "asserted_by", "figma_provenance", "type"):
            self.assertEqual(edited[field], node[field])
        self.assertEqual(edited["figma_original"]["body"], node["body"])
        self.assertEqual((edited["created_by"], edited["last_edited_by"]), ("assistant", "user"))
        undone = self.history_action("undo")["nodes"][0]
        self.assertEqual(undone["body"], node["body"])
        self.assertEqual(undone["figma_original"], edited["figma_original"])
        self.history_action("redo")
        self.history_action("undo")
        self.assertTrue(all(row in self.snapshot()["records"] for row in before))
        self.assertEqual(self.vault.get("source", source["id"]), source)
        self.assertEqual(self.vault.get("node", node["id"], 1), node)
        self.assertTrue(self.vault.verify_audit())

    def test_placement_delete_never_archives_node_and_is_reversible(self):
        self.apply(nodes=[self.node(title="Keep canonical")], items=[self.item(node_id="canonical")])
        node = self.vault.get("node", "canonical")
        self.apply(items=[self.item(deleted=True)])
        self.assertEqual(self.scenes.scene(BOARD)["items"], [])
        self.assertEqual(self.vault.get("node", "canonical"), node)
        self.assertTrue(self.vault.get("board_item", "visual")["deleted"])
        self.history_action("undo")
        self.assertEqual(len(self.scenes.scene(BOARD)["items"]), 1)
        self.assertEqual(self.vault.get("node", "canonical"), node)

    def test_undo_creation_archives_only_new_notes_redo_restores(self):
        self.apply(nodes=[self.node(title="New draft")], items=[self.item(node_id="canonical")])
        undone = self.history_action("undo")
        self.assertEqual(undone["nodes"][0]["status"], "archived")
        self.assertEqual(undone["scene"]["items"], [])
        redone = self.history_action("redo")
        self.assertEqual(redone["nodes"][0]["status"], "active")
        self.history_action("undo")
        self.assertEqual(len(self.vault.history("canonical")), 4)

    def test_persistent_undo_redo_sequential_same_and_different_objects(self):
        self.apply(items=[self.item(text="First")], nodes=[self.node(title="First node")])
        self.apply(items=[self.item(text="Second"), self.item("other", text="Independent")], nodes=[self.node(title="Second node")])
        self.apply(items=[self.item("other", text="Third")])
        command_ciphertexts = [tuple(r) for r in self.vault._db().execute("SELECT * FROM records WHERE kind='board_command'")]
        self.vault.close()
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.unlock(CREDENTIAL)
        self.scenes = BoardScene(self.vault)
        for _ in range(3):
            self.history_action("undo")
        self.assertEqual(self.scenes.scene(BOARD)["items"], [])
        for _ in range(3):
            self.history_action("redo")
        self.assertEqual({i["id"]: i["text"] for i in self.scenes.scene(BOARD)["items"]}, {"visual": "Second", "other": "Third"})
        self.assertEqual(self.vault.get("node", "canonical")["title"], "Second node")
        for _ in range(3):
            self.history_action("undo")
        self.assertEqual(self.scenes.scene(BOARD)["items"], [])
        self.assertTrue(all(row in self.snapshot()["records"] for row in command_ciphertexts))
        self.assertTrue(self.vault.verify_audit())

    def test_undo_conflicts_on_outside_node_or_item_edit_including_identical_fields(self):
        self.apply(nodes=[self.node(title="Original")], items=[self.item()])
        self.vault.put_node({"id": "canonical", "body": "Outside edit"})
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.history_action("undo")
        self.assertEqual(self.snapshot(), before)
        # An explicit subsequent scene edit does not silently authorize undoing
        # older history across a preexisting external edit.
        self.apply(nodes=[self.node(title="Later scene edit")])
        self.history_action("undo")
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.history_action("undo")
        self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item(text="Scene-only edit")])
        current = self.vault.get("board_item", "visual")
        with self.vault._db():
            self.vault._write("board_item", dict(current), current)
        with self.assertRaises(ConflictError):
            self.history_action("undo")

    def test_undo_failure_and_redo_outside_edit_are_atomic(self):
        self.apply(nodes=[self.node(title="Creation")], items=[self.item(node_id="canonical")])
        before = self.snapshot()
        original = self.vault._write
        def fail_item(kind, *args, **kwargs):
            result = original(kind, *args, **kwargs)
            if kind == "board_item":
                raise RuntimeError("Compensation failure")
            return result
        with patch.object(self.vault, "_write", side_effect=fail_item), self.assertRaises(RuntimeError):
            self.history_action("undo")
        self.assertEqual(self.snapshot(), before)
        self.history_action("undo")
        # Even an identical outside save changes the optimistic history head.
        self.vault.put_node({"id": "canonical", "title": "Creation"})
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.history_action("redo")
        self.assertEqual(self.snapshot(), before)

    def test_canonical_index_is_published_only_after_sql_commit(self):
        original = self.vault._index_record
        calls = []
        def publish(kind, record):
            self.assertFalse(self.vault._db().in_transaction)
            self.assertIsNotNone(self.vault.get("board_scene", BOARD))
            self.assertIsNotNone(self.vault.get("board_command", "publication"))
            calls.append((kind, record["id"]))
            return original(kind, record)
        with patch.object(self.vault, "_index_record", side_effect=publish):
            self.apply(command_id="publication", nodes=[self.node(title="Indexed only after commit")], items=[self.item(text="Not indexed")])
        self.assertEqual(calls, [("node", "canonical")])

    def test_new_branch_clears_redo_but_preserves_command_and_item_envelopes(self):
        self.apply(items=[self.item(text="A")])
        self.apply(items=[self.item(text="B")])
        self.history_action("undo")
        before = self.snapshot()["records"]
        self.apply(items=[self.item(text="C")])
        self.assertFalse(self.scenes.scene(BOARD)["can_redo"])
        with self.assertRaises(ConflictError):
            self.history_action("redo")
        self.assertTrue(all(row in self.snapshot()["records"] for row in before))

    def test_idempotency_normalizes_lists_order_and_is_exact_after_later_edits(self):
        payload = self.payload(nodes=[self.node(title="Original", body="abcdef")],
                               items=[self.item("z", text="Z"), self.item("a", node_id="canonical", content_revision=1,
                                                                             runs=[{"start": 0, "end": 3, "style": {"fontStyle": "italic"}}])])
        result = self.scenes.command(BOARD, payload)
        self.apply(nodes=[self.node(body="changed")], items=[self.item("z", text="Later")])
        retry = {**payload, "assets": [], "items": list(reversed(payload["items"]))}
        before = self.snapshot()
        self.assertEqual(self.scenes.command(BOARD, retry), result)
        self.assertEqual(self.snapshot(), before)
        for changed in ({**payload, "label": "Different"}, {**payload, "expected_revision": 2}):
            with self.assertRaises(ConflictError):
                self.scenes.command(BOARD, changed)
        with self.assertRaises(ConflictError):
            self.scenes.command(BOARD, payload, editor="assistant")
        self.assertEqual(self.snapshot(), before)

    def test_undo_and_redo_retries_are_idempotent(self):
        self.apply(items=[self.item(text="A")])
        for action in ("undo", "redo", "undo"):
            self.counter += 1
            payload = {"action": action, "command_id": f"retry-{self.counter}", "expected_revision": self.scenes.scene(BOARD)["revision"]}
            result = self.scenes.command(BOARD, payload)
            before = self.snapshot()
            self.assertEqual(self.scenes.command(BOARD, payload), result)
            self.assertEqual(self.snapshot(), before)

    def test_cross_board_nodes_items_assets_commands_and_parents_rejected(self):
        other = self.other_board()
        self.scenes.command(other, {"action": "apply", "expected_revision": 0, "command_id": "other-command", "label": "Other",
                                    "nodes": [{"id": "foreign-node", "expected_revision": 0, "title": "Foreign"}],
                                    "items": [{"id": "foreign-item", "expected_revision": 0, "kind": "group"}],
                                    "assets": [{"id": "foreign-asset", "data": PNG}]})
        attempts = [{"items": [self.item(node_id="foreign-node")]}, {"items": [self.item("foreign-item", expected_revision=1)]},
                    {"items": [self.item(parent_id="foreign-item")]}, {"items": [self.item(kind="image", asset_id="foreign-asset")]},
                    {"nodes": [{"id": "foreign-node", "expected_revision": 1, "body": "Cross edit"}]},
                    {"assets": [{"id": "foreign-asset", "data": PNG}]}, {"command_id": "other-command"}]
        before = self.snapshot()
        for fields in attempts:
            with self.subTest(fields=fields), self.assertRaises(VaultError):
                self.apply(**fields)
            self.assertEqual(self.snapshot(), before)
        with self.assertRaises(VaultError):
            self.scenes.asset(BOARD, "foreign-asset")
        with self.assertRaises(VaultError):
            self.scenes.scene("not-a-board")

    def test_cycles_orphans_deleted_parent_and_invalid_parent_types(self):
        attempts = [[self.item(parent_id="visual", kind="group")],
                    [self.item(parent_id="b", kind="frame"), self.item("b", parent_id="visual", kind="group")],
                    [self.item(parent_id="missing")],
                    [self.item(parent_id="b"), self.item("b", kind="rect")],
                    [self.item(parent_id="b"), self.item("b", kind="group", deleted=True)],
                    [self.item(parent_id="b", kind="group", deleted=True), self.item("b", parent_id="visual", kind="group", deleted=True)]]
        before = self.snapshot()
        for items in attempts:
            with self.subTest(items=items), self.assertRaises(VaultError):
                self.apply(items=items)
            self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item(parent_id="b", x=999), self.item("b", kind="group", x=100)])
        self.apply(items=[self.item("b", x=300)])
        self.assertEqual(self.vault.get("board_item", "visual")["x"], 999, "parents do not transform absolute coordinates")
        with self.assertRaises(VaultError):
            self.apply(items=[self.item("b", deleted=True)])
        self.apply(items=[self.item("b", deleted=True), self.item(deleted=True)])
        self.assertEqual(self.scenes.scene(BOARD)["items"], [])
        self.history_action("undo")
        self.assertEqual(len(self.scenes.scene(BOARD)["items"]), 2)

    def test_strict_ids_fields_types_bounds_and_duplicate_operations(self):
        patches = [{"id": bad} for bad in ("__proto__", "constructor", "prototype", "toString", "a/b", "", "a" * 129, 3)]
        patches += [{"kind": v} for v in ("svg", [], None)]
        patches += [{"x": v} for v in (True, float("nan"), float("inf"), 10000001, "4")]
        patches += [{"width": 0}, {"height": 1000001}, {"opacity": 1.1}, {"rotation": -360001}, {"order": True},
                    {"visible": 0}, {"locked": "true"}, {"deleted": 1}, {"sensitivity": []}, {"expected_revision": True},
                    {"node_id": ["bad"]}, {"node_id": {"bad": 1}}, {"parent_id": []}, {"asset_id": {}},
                    {"unknown": 4}, {"board_id": BOARD}, {"revision": 1}, {"kind": "rect", "text": "bad"},
                    {"kind": "group", "node_id": "missing"}, {"kind": "rect", "asset_id": "missing"},
                    {"path": "M0 0"}, {"kind": "image", "content_revision": 1}, {"text": "x" * 200001}]
        before = self.snapshot()
        for fields in patches:
            with self.subTest(fields=str(fields)[:150]), self.assertRaises(VaultError):
                self.apply(items=[self.item(**fields)])
            self.assertEqual(self.snapshot(), before)
        for fields in ({"nodes": [self.node(title="No facts", type="fact")]},
                       {"nodes": [self.node(title="No assertions", asserted_by="user")]},
                       {"nodes": [self.node(title="No movement", x=5)]},
                       {"items": [self.item(), self.item()]}, {"items": [None]}, {"nodes": "wrong"},
                       {"label": "x" * 121}, {"label": "\n"}, {"action": "undo", "label": "extra"},
                       {"extra": 1}, {"items": [{"id": "missing-revision"}]}):
            with self.subTest(fields=fields), self.assertRaises(VaultError):
                self.apply(**fields)
        self.apply(items=[self.item(x=-10000000, y=10000000, width=.01, height=1000000, rotation=360000, order=-1000000)])

    def test_layer_names_are_visual_only_bounded_and_compatible_with_old_items(self):
        self.apply(nodes=[self.node(title="Canonical title", body="Original evidence")],
                   items=[self.item(node_id="canonical")])
        node = self.vault.get("node", "canonical")
        self.assertEqual(self.scenes.scene(BOARD)["items"][0]["name"], "")
        for name in ("Visual layer", "中" * 120, "\U0001d11e" * 120, ""):
            self.apply(items=[self.item(name=name)])
            self.assertEqual(self.scenes.scene(BOARD)["items"][0]["name"], name)
            self.assertEqual(self.vault.get("node", "canonical"), node)
        before = self.snapshot()
        for name in (None, 1, True, {}, "x" * 121, "a\nb", "a\rb", "a\tb", "a\u2028b", "a\u2029b", "a\u200bb", "a\u202eb", "\ud800"):
            with self.subTest(name=repr(name)), self.assertRaises(VaultError):
                self.apply(items=[self.item(name=name)])
            self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item(name="visualnamesentinel")])
        self.assertEqual(self.vault.search("visualnamesentinel")["results"], [])
        self.history_action("undo")
        self.assertEqual(self.scenes.scene(BOARD)["items"][0]["name"], "")
        self.history_action("redo")
        self.assertEqual(self.scenes.scene(BOARD)["items"][0]["name"], "visualnamesentinel")
        self.assertNotIn(b"visualnamesentinel", self.path.read_bytes())
        legacy = self.vault.get("board_item", "visual")
        legacy.pop("name")
        with patch.object(self.scenes, "_items", return_value={"visual": legacy}):
            self.assertEqual(self.scenes.scene(BOARD)["items"][0]["name"], "")

    def test_frame_clip_and_image_crop_types_bounds_and_nondestructive_history(self):
        before = self.snapshot()
        invalid = [("frame", {"clipContent": value}) for value in (0, 1, "true", None, {})]
        invalid += [(kind, {"clipContent": value}) for kind in ("group", "rect", "image", "text") for value in (False, True)]
        for key in ("cropX", "cropY", "cropWidth", "cropHeight"):
            invalid += [("image", {key: value}) for value in (True, False, None, "0.2", float("nan"), float("inf"), -.01, 1.01)]
            invalid.append(("rect", {key: .5}))
        invalid += [("image", value) for value in ({"cropWidth": 0}, {"cropHeight": 0}, {"cropX": .1}, {"cropY": .1},
                                                   {"cropX": .8, "cropWidth": .3}, {"cropY": .8, "cropHeight": .3})]
        for kind, style in invalid:
            with self.subTest(kind=kind, style=style), self.assertRaises(VaultError):
                self.apply(items=[self.item(kind=kind, style=style)])
            self.assertEqual(self.snapshot(), before)
        for run_style in ({"clipContent": True}, {"cropWidth": .5}):
            with self.assertRaises(VaultError):
                self.apply(items=[self.item(text="x", runs=[{"start": 0, "end": 1, "style": run_style}])])
        self.apply(items=[self.item("outer", kind="frame", rotation=45, opacity=.5, locked=True, style={"clipContent": True, "cornerRadius": 12}),
                          self.item("inner", kind="frame", parent_id="outer", x=99, rotation=-30, style={"clipContent": True}),
                          self.item(kind="image", parent_id="inner", asset_id="pixels", x=150, rotation=15)],
                   assets=[{"id": "pixels", "data": PNG}])
        asset = self.vault.get("board_asset", "pixels")
        self.apply(items=[self.item("outer", locked=False)])
        crop = {"cropX": .25, "cropY": .1, "cropWidth": .5, "cropHeight": .9, "fit": "contain", "cornerRadius": 9}
        self.apply(items=[self.item(style=crop)])
        self.assertEqual(self.vault.get("board_item", "visual")["style"], crop)
        for action in ("undo", "redo"):
            self.history_action(action)
            self.assertEqual(self.vault.get("board_asset", "pixels"), asset)
            self.assertEqual(self.vault.get("board_item", "visual")["x"], 150)
            self.assertEqual(self.vault.get("board_item", "inner")["rotation"], -30)
        self.assertEqual(self.vault.get("board_item", "visual")["style"], crop)
        for style in ({}, {"cropWidth": 5e-324}, {"cropX": 0, "cropY": 0, "cropWidth": 1, "cropHeight": 1}):
            self.apply(items=[self.item(style=style)])
        self.apply(items=[self.item("outer", style={"clipContent": False})])
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["data"], PNG)
        self.assertTrue(self.vault.verify_audit())

    def test_styles_and_runs_are_strict_unicode_codepoint_ranges(self):
        for value in ({"background": "red"}, {"fill": "red"}, {"fill": "url(file:///tmp/x)"}, {"stroke": "#12"},
                      {"fontFamily": "url(x)"}, {"fontFamily": "Sans\nOther"}, {"fontFamily": "Sans; color:red"},
                      {"fontFamily": "https://example.invalid/font"}, {"fontFamily": "Sans\u202eOther"},
                      {"fontWeight": True}, {"fontSize": 0}, {"fontStyle": "oblique"}, {"lineHeight": 6},
                      {"fit": "fill"}, {"strokeWidth": -1}, {"cornerRadius": 10001}):
            with self.subTest(style=value), self.assertRaises(VaultError):
                self.apply(items=[self.item(style=value)])
        for runs in ([{"start": 0, "end": 3, "style": {}}], [{"start": True, "end": 1, "style": {}}],
                     [{"start": 0, "end": 0, "style": {}}], [{"start": 0, "end": 1, "style": {"fit": "cover"}}],
                     [{"start": 0, "end": 2, "style": {}}, {"start": 1, "end": 2, "style": {}}],
                     [{"start": 0, "end": 1, "style": {}, "extra": True}], [{}] * 10001):
            with self.subTest(runs=str(runs)[:100]), self.assertRaises(VaultError):
                self.apply(items=[self.item(text="A\U0001d11e", runs=runs)])
        self.apply(items=[self.item(text="A\U0001d11e", runs=[{"start": 1, "end": 2, "style": {"fill": "#fffa", "fontStyle": "italic"}}],
                                   style={"fontFamily": "Instrument Serif", "stroke": "none", "fontSize": 24, "textAlign": "center"})])

    def test_linked_runs_bind_staged_revision_and_rebind_through_history(self):
        self.apply(nodes=[self.node(title="Canonical", body="abc")], items=[self.item(node_id="canonical", content_revision=1,
                                                                                   runs=[{"start": 0, "end": 3, "style": {"fontSize": 20}}])])
        for fields in ({"content_revision": 0}, {"content_revision": None}, {"text": "duplicate"}, {"asset_id": "pixels"}):
            with self.subTest(fields=fields), self.assertRaises(VaultError):
                self.apply(items=[self.item(**fields)])
        self.apply(nodes=[self.node(body="defg")], items=[self.item(content_revision=2, runs=[{"start": 1, "end": 4, "style": {}}])])
        for action, body in (("undo", "abc"), ("redo", "defg"), ("undo", "abc")):
            result = self.history_action(action)
            item = result["scene"]["items"][0]
            self.assertEqual(item["content_revision"], result["nodes"][0]["revision"])
            self.assertEqual(result["nodes"][0]["body"], body)
        self.history_action("undo")
        self.assertEqual(self.scenes.scene(BOARD)["items"], [])

    def test_external_text_changes_hide_stale_runs_without_writing(self):
        self.apply(nodes=[self.node(title="Canonical", body="abcdef")],
                   items=[self.item(node_id="canonical", content_revision=1, runs=[{"start": 0, "end": 5, "style": {}}])])
        self.vault.put_node({"id": "canonical", "body": "x"})
        before = self.snapshot()
        self.assertEqual(self.scenes.scene(BOARD)["items"][0]["runs"], [])
        self.assertIsNone(self.scenes.scene(BOARD)["items"][0]["content_revision"])
        self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item("unrelated", text="Unaffected")])
        with self.assertRaises(ConflictError):
            self.apply(items=[self.item(x=10)])
        self.apply(items=[self.item(runs=[], content_revision=None)])

    def test_svg_command_grammar(self):
        valid = ["", "M.5-.5l1e2 2E-2h4v-2c1 2 3 4 5 6s1 2 3 4q1 2 3 4t2 3a3 4 45 0 1 9 8z",
                 "M 0,0 20,30 L 40 50 Z", "m0 0 z m1 2", "M0 0L1e100 2", "M0 0A1 2 30 0110 20", "M0 0A1 2 30 10-10-20"]
        for value in valid:
            path_data(value)
        for value in ("<path d='M0 0'/>", "M0 0<script>", "M0 0 X1 2", "L0 0", "M0", "M0 0L1 2 3", "M0 0Z2",
                      "MNaN 0", "M1e999 0", "M0 0 A1 2 3 2 0 4 5", "M0 0 A1 2 3 0.0 1 4 5", "M0 0 A1 2 3 0 1e0 4 5",
                      "M0 0 A-1 2 3 0 0 4 5", "M0,,0", "M0 0,", "M0 0,L1 2",
                      "M0 0" + " " * 100001):
            with self.subTest(path=value[:100]), self.assertRaises(VaultError):
                path_data(value)

    def test_asset_signatures_size_and_immutability(self):
        for mime, raw in (("png", b"\x89PNG\r\n\x1a\nfixture"), ("jpeg", b"\xff\xd8\xfffixture"), ("webp", b"RIFF0000WEBPfixture")):
            bitmap(f"data:image/{mime};base64," + base64.b64encode(raw).decode())
        for value in ("https://example.invalid/x.png", "file:///tmp/x.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,AAAA",
                      "data:image/jpeg;base64,iVBORw0KGgo=", "data:image/png;base64,=", None, True,
                      "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * (2 * 1024 * 1024)).decode()):
            with self.subTest(value=str(value)[:60]), self.assertRaises(VaultError):
                bitmap(value)
        self.apply(assets=[{"id": "pixels", "data": PNG}])
        with self.assertRaises(ConflictError):
            self.apply(assets=[{"id": "pixels", "data": PNG}])
        self.history_action("undo")
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["data"], PNG)
        for field in ("image_url", "image_data"):
            with self.assertRaises(VaultError):
                self.apply(nodes=[self.node(title="Invalid image", **{field: "data:image/png;base64,AAAA"})])

    def test_sensitivity_inheritance_and_filter_never_leaks_ancestors_or_references(self):
        self.vault.put_node({"id": "secret", "title": "Secret fixture", "sensitivity": "restricted"})
        self.apply(items=[self.item("parent", kind="frame", sensitivity="sensitive"),
                          self.item("child", parent_id="parent", sensitivity="public", text="Inherited fixture"),
                          self.item("linked", node_id="secret", sensitivity="public"), self.item("plain", text="Private label")])
        items = {i["id"]: i for i in self.scenes.scene(BOARD)["items"]}
        self.assertEqual(items["child"]["sensitivity"], "sensitive")
        self.assertEqual(items["linked"]["sensitivity"], "restricted")
        self.assertEqual([i["id"] for i in self.scenes.scene(BOARD, sensitivity=["private"])["items"]], ["plain"])
        self.apply(items=[self.item("child", sensitivity="restricted")])
        self.assertEqual([i["id"] for i in self.scenes.scene(BOARD, sensitivity=["private", "restricted"])["items"]], ["linked", "plain"])
        self.assertEqual(self.scenes.scene(BOARD, sensitivity=["public"])["items"], [])
        self.vault.forget("secret")
        self.assertNotIn("linked", [i["id"] for i in self.scenes.scene(BOARD)["items"]])

    def test_protected_board_floor_and_deep_parent_chains(self):
        self.vault.update_repository({"action": "init_you", "revision": 0})
        board = next(b for b in self.vault.repository()["boards"] if b.get("sensitivity") == "sensitive")
        result = self.scenes.command(board["id"], {"action": "apply", "expected_revision": 0, "command_id": "protected", "label": "Protected fixture",
                                                  "nodes": [{"id": "protected-note", "expected_revision": 0, "title": "Protected note"}],
                                                  "items": [{"id": "protected-item", "expected_revision": 0, "node_id": "protected-note", "sensitivity": "public"}]})
        self.assertEqual(result["nodes"][0]["sensitivity"], "sensitive")
        self.assertEqual(result["scene"]["items"][0]["sensitivity"], "sensitive")
        self.assertEqual(self.scenes.scene(board["id"], sensitivity=["public", "private"])["items"], [])
        for batch in range(2):
            self.apply(items=[self.item(f"group-{n}", kind="group", parent_id=f"group-{n-1}" if n else None)
                              for n in range(batch * 128, (batch + 1) * 128)])
        self.apply(items=[self.item('group-256', kind='group', parent_id='group-255')])
        self.assertEqual(len(self.scenes.scene(BOARD)["items"]), 257)
        before = self.snapshot()
        with self.assertRaisesRegex(VaultError, "256"):
            self.apply(items=[self.item('group-257', kind='group', parent_id='group-256')])
        self.assertEqual(self.snapshot(), before)
        with self.assertRaisesRegex(VaultError, "cycle"):
            self.apply(items=[self.item("group-0", parent_id="group-255")])
        self.assertEqual(self.snapshot(), before)

    def test_privacy_raise_covers_descendants_canonical_aliases_and_text_bindings(self):
        runs = [{"start": 0, "end": 5, "style": {"fontStyle": "italic"}}]
        self.apply(nodes=[self.node(title="Fictional note", body="floorsentinel")],
                   items=[self.item("frame", kind="frame"), self.item("group", kind="group", parent_id="frame"),
                          self.item(node_id="canonical", parent_id="group", content_revision=1, runs=runs),
                          self.item("alias", node_id="canonical", content_revision=1, runs=runs),
                          self.item("loose", parent_id="group", text="Visual evidence")])
        original = self.vault.get("node", "canonical")
        result = self.apply(items=[self.item("frame", sensitivity="restricted")])
        self.assertEqual(result["nodes"][0]["body"], original["body"])
        for item in result["scene"]["items"]:
            self.assertEqual(item["sensitivity"], "restricted")
            self.assertEqual(self.vault.get("board_item", item["id"])["sensitivity"], "restricted")
            if item["node_id"]:
                self.assertEqual(item["runs"], runs)
                self.assertEqual(item["content_revision"], result["nodes"][0]["revision"])
        self.assertEqual(self.vault.search("floorsentinel", sensitivity=["public", "private"])["results"], [])
        target = self.vault.get("board_command", f"command-{self.counter}")
        self.assertIn(("node", "canonical"), {(c["kind"], c["id"]) for c in target["changes"]})
        self.assertEqual(len(target["changes"]), 6)
        for action in ("undo", "redo", "undo"):
            result = self.history_action(action)
            self.assertEqual(self.vault.get("node", "canonical")["sensitivity"], "restricted")
            for item in result["scene"]["items"]:
                self.assertEqual(item["sensitivity"], "restricted")
                if item["node_id"]:
                    self.assertEqual(item["runs"], runs)
                    self.assertEqual(item["content_revision"], result["nodes"][0]["revision"])
        self.history_action("undo")
        self.history_action("redo")
        self.history_action("redo")
        self.assertTrue(self.vault.verify_audit())

    def test_protected_first_source_edit_preserves_server_owned_original_and_evidence(self):
        source = self.vault.add_source({"title": "Fictional original", "content": "Original evidence"})
        node = self.vault.put_node({"id": "canonical", "title": "Fictional Figma note", "body": "Original words",
                                    "source_ids": [source["id"]], "asserted_by": "assistant",
                                    "figma_provenance": {"file_key": "fixture", "node_id": "1:2", "raw_geometry": {"x": 1}}})
        self.apply(items=[self.item("frame", kind="frame", sensitivity="restricted"),
                          self.item(node_id="canonical", parent_id="frame")],
                   nodes=[self.node(body="Working words")])
        result = self.vault.get("node", "canonical")
        self.assertEqual(result["sensitivity"], "restricted")
        self.assertEqual(result["figma_original"]["body"], "Original words")
        self.history_action("undo")
        self.assertEqual(self.vault.get("node", "canonical")["body"], "Original words")
        self.history_action("redo")
        self.assertEqual(self.vault.get("node", "canonical")["figma_original"], result["figma_original"])
        self.assertEqual(self.vault.get("node", "canonical", 1), node)
        self.assertEqual(self.vault.get("source", source["id"]), source)

    def test_pre_edit_floor_survives_legacy_detach_and_canonical_edit(self):
        self.apply(nodes=[self.node(title="Fictional legacy note", body="legacyfloor")],
                   items=[self.item("frame", kind="frame"), self.item(node_id="canonical", parent_id="frame"),
                          self.item("alias", node_id="canonical")])
        # Simulate a pre-fix scene: the inherited floor was never materialized on
        # children or their canonical node. This is a disposable fixture only.
        current = self.vault.get("board_item", "frame")
        with self.vault._db():
            self.vault._write("board_item", {**current, "sensitivity": "restricted"}, current)
        result = self.apply(items=[self.item(parent_id=None, sensitivity="public")],
                            nodes=[self.node(body="editedlegacyfloor")])
        self.assertEqual(result["nodes"][0]["sensitivity"], "restricted")
        self.assertEqual(self.vault.get("board_item", "visual")["sensitivity"], "restricted")
        self.assertEqual(self.vault.get("board_item", "alias")["sensitivity"], "restricted")
        self.assertEqual(self.vault.search("editedlegacyfloor", sensitivity=["public", "private"])["results"], [])
        self.history_action("undo")
        node = self.vault.get("node", "canonical")
        self.assertEqual((node["body"], node["sensitivity"]), ("legacyfloor", "restricted"))
        self.assertEqual(self.vault.get("board_item", "visual")["parent_id"], "frame")
        self.history_action("redo")
        self.assertIsNone(self.vault.get("board_item", "visual")["parent_id"])

    def test_initial_baseline_and_new_canonical_nodes_acquire_protection_atomically(self):
        self.vault.put_node({"id": "canonical", "title": "Baseline fiction", "body": "baselinefloor"})
        result = self.apply(initial_items=[self.item("frame", kind="frame", sensitivity="restricted"),
                                           self.item(node_id="canonical", parent_id="frame", content_revision=1,
                                                     runs=[{"start": 0, "end": 4, "style": {}}])],
                            items=[{"id": "visual", "expected_revision": 1, "parent_id": None},
                                   self.item("fresh", node_id="fresh", parent_id="frame", content_revision=1,
                                             runs=[{"start": 0, "end": 3, "style": {}}])],
                            nodes=[self.node("fresh", title="New fiction", body="newfloor")])
        self.assertEqual({n["id"]: n["sensitivity"] for n in result["nodes"]},
                         {"canonical": "restricted", "fresh": "restricted"})
        self.assertEqual(self.vault.search("baselinefloor newfloor", sensitivity=["public", "private"])["results"], [])
        for item in result["scene"]["items"]:
            if item["node_id"]:
                self.assertTrue(item["runs"])
                self.assertEqual(item["content_revision"], self.vault.get("node", item["node_id"])["revision"])
        self.history_action("undo")
        self.assertEqual(self.vault.get("board_item", "visual")["parent_id"], "frame")
        self.assertEqual(self.vault.get("node", "canonical")["sensitivity"], "restricted")
        self.history_action("redo")

    def test_derived_privacy_writes_roll_back_with_nodes_assets_and_audit(self):
        self.apply(nodes=[self.node(title="Atomic fictional node", body="atomicfloor")],
                   items=[self.item("frame", kind="frame"), self.item(node_id="canonical", parent_id="frame"),
                          self.item("bitmap", kind="image", asset_id="pixels", parent_id="frame"),
                          self.item("alias", kind="image", asset_id="pixels")],
                   assets=[{"id": "pixels", "data": PNG}])
        payload = self.payload(items=[self.item("frame", sensitivity="restricted")])
        before = self.snapshot()
        write = self.vault._write
        for failure_kind in ("node", "board_item", "board_asset", "board_command", "board_scene"):
            def fail(kind, *args, **kwargs):
                result = write(kind, *args, **kwargs)
                if kind == failure_kind:
                    raise RuntimeError("Fictional privacy transaction failure")
                return result
            with self.subTest(kind=failure_kind), patch.object(self.vault, "_write", side_effect=fail), self.assertRaises(RuntimeError):
                self.scenes.command(BOARD, payload)
            self.assertEqual(self.snapshot(), before)
        result = self.scenes.command(BOARD, payload)
        self.assertEqual(result["nodes"][0]["sensitivity"], "restricted")
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "restricted")

    def test_shared_asset_floor_survives_alias_deletion_undo_and_reopen(self):
        self.apply(items=[self.item("protected", kind="frame", sensitivity="restricted"),
                          self.item("bitmap", kind="image", asset_id="pixels"),
                          self.item("alias", kind="image", asset_id="pixels")],
                   assets=[{"id": "pixels", "data": PNG}])
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "private")
        self.apply(items=[self.item("bitmap", parent_id="protected")])
        asset = self.vault.get("board_asset", "pixels")
        self.assertEqual((asset["revision"], asset["sensitivity"], asset["data"]), (2, "restricted", PNG))
        self.assertEqual(self.vault.get("board_item", "alias")["sensitivity"], "restricted")
        self.history_action("undo")
        self.assertEqual(self.vault.get("board_asset", "pixels"), asset)
        self.assertEqual(self.scenes.scene(BOARD, sensitivity=["private"])["items"], [])
        self.history_action("redo")
        self.apply(items=[self.item("bitmap", deleted=True), self.item("alias", deleted=True)])
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "restricted")
        self.history_action("undo")
        self.history_action("redo")
        self.apply(items=[self.item("later", kind="image", asset_id="pixels", sensitivity="public")])
        self.assertEqual(self.vault.get("board_item", "later")["sensitivity"], "restricted")
        self.assertEqual(self.vault.get("board_asset", "pixels"), asset)
        self.assertEqual(len(self.vault.history("pixels", "board_asset")), 2)
        for record in [*self.vault._all("board_scene"), *self.vault._all("board_command"), *self.vault.events(1000)]:
            self.assertNotIn(PNG, str(record))
        before = self.snapshot()
        with self.assertRaises(VaultError):
            self.apply(assets=[{"id": "new-pixels", "data": PNG, "sensitivity": "private"}])
        self.assertEqual(self.snapshot(), before)
        self.vault.lock()
        self.vault.unlock(CREDENTIAL)
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "restricted")
        self.assertEqual(self.scenes.scene(BOARD, sensitivity=["public", "private"])["items"], [])
        self.assertNotIn(PNG.encode(), self.path.read_bytes())

    def test_pre_edit_asset_floor_and_public_aliases_for_legacy_metadata(self):
        self.apply(items=[self.item("frame", kind="frame"),
                          self.item(kind="image", parent_id="frame", asset_id="pixels"),
                          self.item("alias", kind="image", asset_id="pixels")], assets=[{"id": "pixels", "data": PNG}])
        current = self.vault.get("board_item", "frame")
        with self.vault._db():
            self.vault._write("board_item", {**current, "sensitivity": "restricted"}, current)
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "restricted")
        self.assertEqual(self.scenes.scene(BOARD, sensitivity=["private"])["items"], [])
        self.apply(items=[self.item(parent_id=None, deleted=True)])
        self.assertEqual(self.vault.get("board_asset", "pixels")["sensitivity"], "restricted")
        self.assertEqual(self.vault.get("board_item", "alias")["sensitivity"], "restricted")
        self.history_action("undo")
        self.assertEqual(self.scenes.asset(BOARD, "pixels")["sensitivity"], "restricted")

    def test_historical_retry_preserves_content_but_not_old_privacy_labels(self):
        payload = self.payload(nodes=[self.node(title="Historical fiction", body="historyfloor")],
                               items=[self.item(node_id="canonical")])
        self.scenes.command(BOARD, payload)
        self.apply(items=[self.item(sensitivity="restricted", x=42)], nodes=[self.node(body="Current fiction")])
        before = self.snapshot()
        result = self.scenes.command(BOARD, payload)
        self.assertEqual((result["nodes"][0]["body"], result["nodes"][0]["sensitivity"]), ("historyfloor", "restricted"))
        self.assertEqual((result["scene"]["items"][0]["x"], result["scene"]["items"][0]["sensitivity"]), (0, "restricted"))
        self.assertEqual(self.snapshot(), before)

    def test_forgotten_active_and_tombstoned_refs_allow_only_unrelated_history(self):
        for tombstone in (False, True):
            with self.subTest(tombstone=tombstone):
                nid, iid = f"forgotten-{tombstone}", f"placement-{tombstone}"
                self.vault.put_node({"id": nid, "title": "Fictional forgotten note", "body": "Forgotten text"})
                affected = self.payload(items=[self.item(iid, node_id=nid, content_revision=1,
                                                          runs=[{"start": 0, "end": 5, "style": {}}])])
                self.scenes.command(BOARD, affected)
                if tombstone:
                    self.apply(items=[self.item(iid, deleted=True)])
                self.vault.forget(nid)
                self.assertNotIn(iid, {item["id"] for item in self.scenes.scene(BOARD)["items"]})
                retained = self.vault.get("board_item", iid)
                payload = self.payload(items=[self.item(f"unrelated-{tombstone}", text="Unrelated fiction")])
                outcome = self.scenes.command(BOARD, payload)
                before = self.snapshot()
                self.assertEqual(self.scenes.command(BOARD, payload), outcome)
                self.assertEqual(self.snapshot(), before)
                self.history_action("undo")
                self.assertEqual(self.vault.get("board_item", iid), retained)
                before = self.snapshot()
                with self.assertRaises(VaultError):
                    self.history_action("undo")
                self.assertEqual(self.snapshot(), before)
                with self.assertRaisesRegex(ConflictError, "forgotten"):
                    self.scenes.command(BOARD, affected)
                for op in (self.item(iid, x=10), self.item(iid), self.item(f"new-{tombstone}", node_id=nid)):
                    with self.assertRaises(VaultError):
                        self.apply(items=[op])
                    self.assertEqual(self.snapshot(), before)

    def test_hidden_missing_ref_privacy_raise_does_not_poison_unrelated_undo(self):
        self.apply(nodes=[self.node(title="Forgotten fiction")],
                   items=[self.item("frame", kind="frame"), self.item(node_id="canonical", parent_id="frame")])
        self.vault.forget("canonical")
        payload = self.payload(items=[self.item("frame", sensitivity="restricted")])
        result = self.scenes.command(BOARD, payload)
        hidden = self.vault.get("board_item", "visual")
        self.assertEqual(hidden["sensitivity"], "restricted")
        self.assertEqual(self.scenes.command(BOARD, payload), result)
        self.history_action("undo")
        self.assertEqual(self.vault.get("board_item", "visual"), hidden)
        self.assertEqual([item["id"] for item in self.scenes.scene(BOARD)["items"]], ["frame"])
        self.history_action("redo")
        self.assertIsNone(self.vault.get("node", "canonical"))

    def test_forgetting_source_removes_derived_ref_without_blocking_unrelated_commands(self):
        source = self.vault.add_source({"title": "Fictional source", "content": "Fictional source body"})
        self.vault.put_node({"id": "canonical", "title": "Derived fiction", "source_ids": [source["id"]]})
        affected = self.payload(items=[self.item(node_id="canonical")])
        self.scenes.command(BOARD, affected)
        self.vault.forget(source["id"], "source")
        self.assertIsNone(self.vault.get("node", "canonical"))
        payload = self.payload(items=[self.item("unrelated", text="Still editable")])
        result = self.scenes.command(BOARD, payload)
        self.assertEqual(self.scenes.command(BOARD, payload), result)
        self.history_action("undo")
        before = self.snapshot()
        with self.assertRaises(VaultError):
            self.history_action("undo")
        with self.assertRaisesRegex(ConflictError, "forgotten"):
            self.scenes.command(BOARD, affected)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(self.vault.verify_audit())

    def test_effective_locks_reject_direct_paired_mutations_and_alias_content(self):
        self.apply(nodes=[self.node(title="Locked fiction", body="unchanged")],
                   items=[self.item("root", kind="frame", locked=True), self.item("group", kind="group", parent_id="root"),
                          self.item(node_id="canonical", parent_id="group"), self.item("alias", node_id="canonical")])
        attempts = [dict(items=[self.item(**fields)]) for fields in
                    ({"x": 1}, {"style": {"fill": "#fff"}}, {"parent_id": None}, {"deleted": True}, {"name": "Renamed"})]
        attempts += [dict(nodes=[self.node(body="Bypass via unlocked alias")]),
                     dict(items=[self.item("root", locked=False), self.item(x=1)]),
                     dict(items=[self.item("root", locked=False)], nodes=[self.node(body="Paired bypass")]),
                     dict(items=[self.item("root", locked=False, x=3)]),
                     dict(items=[self.item("root", deleted=True), self.item("group", deleted=True), self.item(deleted=True)]),
                     dict(items=[self.item("new", parent_id="group")]),
                     dict(items=[self.item("alias", parent_id="group")])]
        before = self.snapshot()
        for fields in attempts:
            with self.subTest(fields=fields), self.assertRaises(ConflictError):
                self.scenes.command(BOARD, self.payload(**fields), editor="assistant")
            self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item(visible=False)])
        self.history_action("undo")
        self.apply(items=[self.item("root", locked=False)])
        self.apply(nodes=[self.node(body="Now editable")], items=[self.item(x=12, style={"fill": "#fff"})])
        self.history_action("undo")
        self.history_action("undo")
        self.assertTrue(self.vault.get("board_item", "root")["locked"])
        self.history_action("redo")
        self.assertFalse(self.vault.get("board_item", "root")["locked"])

    def test_locked_descendants_block_group_mutations_but_not_derived_privacy(self):
        self.apply(nodes=[self.node(title="Private fiction", body="lockedfloor")],
                   items=[self.item("group", kind="group"), self.item(parent_id="group", node_id="canonical", locked=True),
                          self.item("alias", node_id="canonical"), self.item("protected", kind="frame", sensitivity="restricted")])
        before = self.snapshot()
        for changes in ([self.item("group", x=100)], [self.item("group", parent_id="protected")],
                        [self.item("group", deleted=True), self.item(deleted=True)]):
            with self.assertRaises(ConflictError):
                self.apply(items=changes)
            self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item("alias", parent_id="protected")])
        self.assertEqual(self.vault.get("node", "canonical")["sensitivity"], "restricted")
        self.assertEqual(self.vault.get("board_item", "visual")["sensitivity"], "restricted")
        self.history_action("undo")
        self.assertTrue(self.vault.get("board_item", "visual")["locked"])
        self.assertEqual(self.vault.get("node", "canonical")["sensitivity"], "restricted")
        self.history_action("redo")
        # The unlocked group's sensitivity change only derives protection on its
        # locked child; it does not move, restyle or edit that child's content.
        self.apply(items=[self.item("group", sensitivity="restricted")])
        self.history_action("undo")
        self.assertEqual(self.vault.get("board_item", "group")["sensitivity"], "restricted")

    def test_locked_initial_baseline_cannot_be_unlocked_and_moved_atomically(self):
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.apply(initial_items=[self.item("root", kind="frame", locked=True), self.item(parent_id="root")],
                       items=[{"id": "root", "expected_revision": 1, "locked": False},
                              {"id": "visual", "expected_revision": 1, "x": 10}])
        self.assertEqual(self.snapshot(), before)

    def test_forgotten_node_cannot_be_resurrected_by_redo(self):
        self.apply(nodes=[self.node(title="Forgotten fictional creation")], items=[self.item(node_id="canonical")])
        self.history_action("undo")
        self.vault.forget("canonical")
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.history_action("redo")
        self.assertEqual(self.snapshot(), before)
        self.assertIsNone(self.vault.get("node", "canonical"))

    def test_lock_controls_are_separate_transactions_and_history_can_undo_them(self):
        self.apply(items=[self.item(text="Fictional label")])
        before = self.snapshot()
        with self.assertRaises(ConflictError):
            self.apply(items=[self.item(locked=True, style={"fill": "#fff"})])
        self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item(visible=False, x=1)])
        self.history_action('undo')
        self.apply(items=[self.item(locked=True)])
        self.history_action("undo")
        self.assertFalse(self.vault.get("board_item", "visual")["locked"])
        self.history_action("redo")
        self.assertTrue(self.vault.get("board_item", "visual")["locked"])
        self.apply(items=[self.item(locked=False)])
        self.apply(items=[self.item(style={"fill": "#fff"})])

    def test_index_cache_mutation_failure_repairs_from_current_committed_records(self):
        self.apply(nodes=[self.node(title="Index fiction", body="oldindexword")])
        source = self.vault.add_source({"title": "Fictional searchable source", "content": "sourceindexword"})
        original = self.vault._index_record
        failed = False
        def fail_after_cache(kind, record):
            nonlocal failed
            self.assertTrue(self.vault._board_scene_index_dirty)
            if not failed and kind == "node":
                failed = True
                # Simulate _index_record's early cache mutation before FTS work.
                key = "node:" + record["id"]
                entry = deepcopy(self.vault._search_records[key])
                entry.update(body=record["body"], record=deepcopy(record))
                self.vault._search_records[key] = entry
                raise RuntimeError("Fictional FTS insertion failure")
            return original(kind, record)
        payload = self.payload(nodes=[self.node(body="newindexword")])
        with patch.object(self.vault, "_index_record", side_effect=fail_after_cache), patch.object(self.vault, "_rebuild_index", wraps=self.vault._rebuild_index) as rebuild:
            result = self.scenes.command(BOARD, payload)
            rebuild.assert_called_once_with()
        self.assertFalse(self.vault._board_scene_index_dirty)
        self.assertEqual(len(self.vault.search("newindexword")["results"]), 1)
        self.assertEqual(self.vault.search("oldindexword")["results"], [])
        self.assertEqual(len(self.vault.search("sourceindexword")["results"]), 1)
        self.assertIn(source["id"], self.vault._source_metadata)
        before = self.snapshot()
        self.assertEqual(self.scenes.command(BOARD, payload), result)
        self.assertEqual(self.snapshot(), before)
        self.assertIsNone(self.vault._semantic)

    def test_partial_privacy_publication_failure_repairs_every_canonical_alias(self):
        self.apply(nodes=[self.node("one", title="First fiction", body="privacyindexword"),
                          self.node("two", title="Second fiction", body="privacyindexword")],
                   items=[self.item("frame", kind="frame"), self.item("one", node_id="one", parent_id="frame"),
                          self.item("two", node_id="two", parent_id="frame")])
        original = self.vault._index_record
        failed = False
        def fail(kind, node):
            nonlocal failed
            original(kind, node)
            if not failed:
                failed = True
                raise RuntimeError("Fictional partial publication")
        with patch.object(self.vault, "_index_record", side_effect=fail):
            self.apply(items=[self.item("frame", sensitivity="restricted")])
        for nid in ("one", "two"):
            self.assertEqual(self.vault._search_records["node:" + nid]["record"], self.vault.get("node", nid))
        self.assertEqual(self.vault.search("privacyindexword", sensitivity=["public", "private"])["results"], [])
        self.assertEqual(len(self.vault.search("privacyindexword", sensitivity=["restricted"])["results"]), 2)
        self.assertFalse(self.vault._board_scene_index_dirty)

    def test_fts_commit_failure_repairs_without_duplicate_durable_writes(self):
        from unittest.mock import Mock
        fts = Mock(wraps=self.vault._fts)
        fts.commit.side_effect = RuntimeError("Fictional FTS commit failure")
        self.vault._fts = fts
        payload = self.payload(nodes=[self.node(title="Commit fiction", body="commitindexword")])
        with patch.object(self.vault, "_rebuild_index", wraps=self.vault._rebuild_index) as rebuild:
            result = self.scenes.command(BOARD, payload)
            rebuild.assert_called_once_with()
        self.assertFalse(self.vault._board_scene_index_dirty)
        self.assertEqual(len(self.vault.search("commitindexword")["results"]), 1)
        self.assertEqual(len(self.vault.history("canonical")), 1)
        before = self.snapshot()
        self.assertEqual(self.scenes.command(BOARD, payload), result)
        self.assertEqual(self.snapshot(), before)
        self.assertTrue(self.vault.verify_audit())

    def test_dirty_retry_after_newer_canonical_edit_repairs_current_not_historical_nodes(self):
        self.apply(nodes=[self.node(title="Retry fiction", body="firstindexword")])
        payload = self.payload(nodes=[self.node(body="historicalindexword")])
        original = self.vault._index_record
        def fail(kind, record):
            original(kind, record)
            raise RuntimeError("Fictional publication failure")
        with patch.object(self.vault, "_index_record", side_effect=fail), patch.object(self.vault, "_rebuild_index", side_effect=RuntimeError("Fictional repair failure")), self.assertRaisesRegex(RuntimeError, "repair failure"):
            self.scenes.command(BOARD, payload)
        self.assertTrue(self.vault._board_scene_index_dirty)
        committed = self.snapshot()
        with patch.object(self.vault, "_rebuild_index", side_effect=RuntimeError("Still unavailable")), self.assertRaisesRegex(RuntimeError, "Still unavailable"):
            BoardScene(self.vault).command(BOARD, payload)
        self.assertTrue(self.vault._board_scene_index_dirty)
        self.assertEqual(self.snapshot(), committed)
        self.vault.put_node({"id": "canonical", "body": "latestindexword", "sensitivity": "restricted"})
        durable = {key: self.snapshot()[key] for key in ("records", "metadata", "audit")}
        with patch.object(self.vault, "_rebuild_index", wraps=self.vault._rebuild_index) as rebuild:
            result = BoardScene(self.vault).command(BOARD, payload)
            rebuild.assert_called_once_with()
        self.assertEqual(result["nodes"][0]["body"], "historicalindexword")
        self.assertEqual(self.vault._search_records["node:canonical"]["record"], self.vault.get("node", "canonical"))
        self.assertEqual(self.vault.search("historicalindexword")["results"], [])
        self.assertEqual(len(self.vault.search("latestindexword")["results"]), 1)
        self.assertEqual(self.vault.search("latestindexword", sensitivity=["public", "private"])["results"], [])
        self.assertEqual({key: self.snapshot()[key] for key in durable}, durable)
        self.assertFalse(self.vault._board_scene_index_dirty)
        self.assertEqual(len(self.vault.history("canonical")), 3)
        self.assertIsNone(self.vault._semantic)

    def test_full_scene_bound_and_operation_bound(self):
        for batch in range(5):
            self.apply(items=[self.item(f"item-{batch}-{n}", kind="rect") for n in range(1000)])
        self.assertEqual(len(self.scenes.scene(BOARD)["items"]), 5000)
        before = self.snapshot()
        with self.assertRaises(VaultError):
            self.apply(items=[self.item("overflow")])
        with self.assertRaises(VaultError):
            self.apply(items=[self.item(f"too-many-{n}") for n in range(1001)])
        self.assertEqual(self.snapshot(), before)
        self.apply(items=[self.item("item-0-0", deleted=True)])
        with self.assertRaises(VaultError):
            self.apply(items=[self.item("still-overflow")])

    def test_whole_request_budget(self):
        payload = self.payload(items=[self.item(str(n), text="z" * 199999) for n in range(43)])
        before = self.snapshot()
        with self.assertRaisesRegex(VaultError, "8 MiB"):
            self.scenes.command(BOARD, payload)
        self.assertEqual(self.snapshot(), before)

    def test_encryption_no_plaintext_and_reopen_index_contains_only_memory(self):
        self.apply(items=[self.item(text="privatevisualsentinel")], nodes=[self.node(title="privatenodesentinel")],
                   assets=[{"id": "privateassetsentinel", "data": PNG}])
        self.history_action("undo")
        self.history_action("redo")
        self.assertTrue(self.vault.verify_audit())
        self.vault.close()
        disk = self.path.read_bytes()
        for token in ("privatevisualsentinel", "privatenodesentinel", "privateassetsentinel", "visual", BOARD, PNG, "Fictional visual edit", "fingerprint", "heads", "asserted_by"):
            self.assertNotIn(token.encode(), disk)
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.unlock(CREDENTIAL)
        self.scenes = BoardScene(self.vault)
        self.assertEqual(len(self.scenes.scene(BOARD)["items"]), 1)
        self.assertEqual(self.vault.search("privatevisualsentinel")["results"], [])
        self.assertEqual(len(self.vault.search("privatenodesentinel")["results"]), 1)
        self.assertTrue(self.vault.verify_audit())


class ExportNamingTests(unittest.TestCase):
    def test_consent_format_document_and_stem_are_validated(self):
        self.assertEqual(
            export_document({"consent": EXPORT_CONSENT, "format": "json", "name": "aida-board.scene.json", "document": "{}"}),
            ("json", "aida-board", "{}"))
        self.assertEqual(
            export_document({"consent": EXPORT_CONSENT, "format": "svg", "document": "<svg/>"}),
            ("svg", "aida-board", "<svg/>"))
        oversized = "a" * (8 * 1024 * 1024 + 1)
        for payload in (
            {"format": "json", "name": "board", "document": "{}"},
            {"consent": "other", "format": "json", "name": "board", "document": "{}"},
            {"consent": EXPORT_CONSENT, "format": "fig", "name": "board", "document": "{}"},
            {"consent": EXPORT_CONSENT, "format": "json", "name": "board", "document": ""},
            {"consent": EXPORT_CONSENT, "format": "json", "name": "board", "document": 7},
            {"consent": EXPORT_CONSENT, "format": "json", "name": "board", "document": oversized},
            {"consent": EXPORT_CONSENT, "format": "json", "name": "line\nbreak", "document": "{}"},
        ):
            with self.assertRaises(VaultError):
                export_document(payload)

    def test_filenames_cannot_escape_their_folder_or_choose_their_extension(self):
        for value in ("../../etc/passwd", "a\\b", "  .hidden  ", "café board", "board.SVG"):
            stem = safe_export_stem(value, "json")
            self.assertNotIn("/", stem)
            self.assertNotIn("\\", stem)
            self.assertFalse(stem.startswith("."))
            self.assertNotIn("\n", stem)
        self.assertEqual(safe_export_stem("board.svg", "json"), "board")
        self.assertEqual(safe_export_stem("board.scene.json", "svg"), "board")
        self.assertEqual(len(safe_export_stem("x" * 90, "json")), 80)


if __name__ == "__main__":
    unittest.main()