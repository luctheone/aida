"""Working Figma edits retain originals inside encrypted revisions. Fixtures only."""
from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

from backend.memory import ConflictError, Vault, VaultError


CREDENTIAL = "Disposable fictional board-original fixture"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII="
WORKING_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
PROVENANCE = {"file_key": "fictional-file", "node_id": "1:2", "raw_type": "TEXT",
              "text_method": "native-text", "raw_geometry": {"x": -45, "y": 12, "w": 201.5, "h": 90},
              "image_method": "fixture-pixels", "source_note": "Fictional original capture"}
CONTENT_FIELDS = ("title", "body", "image_url", "image_data")


class BoardOriginalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "fictional.sqlite3"
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.create(CREDENTIAL)
        self.source = self.vault.add_source({"title": "Fictional evidence", "content": "Original source utterance", "actor": "assistant"})

    def tearDown(self):
        self.vault.close()
        self.tmp.cleanup()

    def original(self, **fields):
        return self.vault.put_node({"type": "hypothesis", "title": "Fictional original heading",
                                    "body": "Verbatim original words\nOriginal second line.",
                                    "image_data": PNG, "x": 405, "y": -82,
                                    "source_ids": [self.source["id"]], "asserted_by": "assistant",
                                    "figma_provenance": deepcopy(PROVENANCE), **fields}, editor="assistant")

    def edit(self, node, **fields):
        return self.vault.put_node({"id": node["id"], "revision": node["revision"], **fields}, editor="user")

    def test_first_edit_and_successive_full_payload_edits_keep_original_and_encrypted_history(self):
        original = self.original()
        untouched = self.original(title="Untouched fixture")
        rows = [tuple(row) for row in self.vault._db().execute("SELECT * FROM records")]
        snapshot = {field: original.get(field) for field in CONTENT_FIELDS}
        self.assertNotIn("figma_original", original)
        first = self.edit(original, title="Working heading", body="Working first revision", image_data="", image_url=WORKING_PNG)
        second = self.vault.put_node({**first, "body": "Working second revision", "image_url": ""}, editor="user")
        for item in (first, second):
            self.assertEqual(item["figma_original"], snapshot)
            for field in ("figma_provenance", "x", "y", "source_ids", "asserted_by"):
                self.assertEqual(item[field], original[field])
            self.assertEqual((item["created_by"], item["last_edited_by"]), ("assistant", "user"))
        self.assertEqual(second["image_url"], "")
        self.assertEqual(second["image_data"], "")
        self.assertEqual(self.vault.history(original["id"]), [second, first, original])
        self.assertEqual(self.vault.get("node", untouched["id"]), untouched)
        self.assertEqual(self.vault.get("source", self.source["id"]), self.source)
        remaining_rows = [tuple(row) for row in self.vault._db().execute("SELECT * FROM records")]
        self.assertTrue(all(row in remaining_rows for row in rows), "no old encrypted envelope was rewritten")
        self.assertTrue(self.vault.verify_audit())
        self.vault.close()
        disk = self.path.read_bytes()
        for private in (b"figma_original", snapshot["title"].encode(), snapshot["body"].encode(), PNG.encode()):
            self.assertNotIn(private, disk)
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.unlock(CREDENTIAL)
        self.assertEqual(self.vault.get("node", original["id"]), second)
        self.assertEqual(self.vault.history(original["id"])[-1], original)

    def test_each_content_field_independently_triggers_first_snapshot(self):
        for field, value in (("title", "Working title"), ("body", "Working body"), ("image_url", PNG), ("image_data", "")):
            with self.subTest(field=field):
                original = self.original()
                edited = self.edit(original, **{field: value})
                self.assertEqual(edited["figma_original"], {key: original.get(key) for key in CONTENT_FIELDS})

    def test_moves_resizes_styles_and_unchanged_full_payloads_create_no_snapshot(self):
        original = self.original()
        current = original
        for patch in ({"x": -500, "y": 750}, {"presentation": {"form": "image", "width": 600, "height": 280}},
                      {"color": "cyan", "pinned": True}, {}, {key: original.get(key) for key in CONTENT_FIELDS}):
            current = self.vault.put_node({**current, **patch}, editor="user")
            self.assertNotIn("figma_original", current)
            self.assertEqual(current["figma_provenance"], original["figma_provenance"])
        edited = self.edit(current, body="Working text after resize")
        self.assertEqual((edited["x"], edited["y"], edited["presentation"]), (current["x"], current["y"], current["presentation"]))
        self.assertEqual(edited["figma_original"]["body"], original["body"])

    def test_fabricated_or_modified_snapshots_are_rejected_without_revisions(self):
        original = self.original()
        snapshot = {field: original.get(field) for field in CONTENT_FIELDS}
        for value in (None, {}, snapshot):
            with self.subTest(value=value), self.assertRaisesRegex(VaultError, "server-owned"):
                self.edit(original, figma_original=value, body="Attempted edit")
            with self.assertRaisesRegex(VaultError, "server-owned"):
                self.vault.put_node({"title": "Fabricated new record", "figma_original": value})
        self.assertEqual(self.vault.history(original["id"]), [original])
        edited = self.edit(original, body="Real edit")
        for value in (None, {}, {**snapshot, "body": "Spoofed"}, {**snapshot, "image_data": ""}, {**snapshot, "extra": True}):
            with self.subTest(value=value), self.assertRaisesRegex(VaultError, "server-owned"):
                self.edit(edited, figma_original=value)
        self.assertEqual(self.vault.history(original["id"]), [edited, original])
        matching = self.edit(edited, figma_original=deepcopy(snapshot), title="Another working heading")
        self.assertEqual(matching["figma_original"], snapshot)

    def test_source_provenance_cannot_be_removed_replaced_or_changed(self):
        original = self.original()
        changes = [None, {}, {**PROVENANCE, "raw_geometry": {**PROVENANCE["raw_geometry"], "x": 999}}]
        for key in ("file_key", "node_id", "text_method", "raw_type", "source_note", "image_method"):
            changes.append({**PROVENANCE, key: "altered"})
        for source in changes:
            with self.subTest(source=source), self.assertRaisesRegex(VaultError, "provenance is immutable"):
                self.edit(original, figma_provenance=source, body="Cannot disguise this as source text")
        self.assertEqual(self.vault.history(original["id"]), [original])
        edited = self.edit(original, figma_provenance=deepcopy(PROVENANCE), body="Allowed working edit")
        with self.assertRaisesRegex(VaultError, "provenance is immutable"):
            self.edit(edited, figma_provenance=None)
        self.assertEqual(edited["figma_provenance"], original["figma_provenance"])

    def test_unrelated_import_metadata_and_ordinary_records_remain_editable(self):
        for source in (None, {}, {"source_note": "Curation only"}, {"file_key": "reference", "node_id": "1:2"}):
            original = self.original(figma_provenance=source, import_metadata={"note": "before"})
            edited = self.edit(original, body="Ordinary edit", figma_provenance={"source_note": "Updated curation"}, import_metadata={"note": "after"})
            self.assertNotIn("figma_original", edited)
            self.assertEqual(edited["import_metadata"], {"note": "after"})
        source_node = self.original(import_metadata={"note": "before"})
        edited = self.edit(source_node, import_metadata={"note": "after"})
        self.assertNotIn("figma_original", edited)
        self.assertEqual(edited["figma_provenance"], source_node["figma_provenance"])

    def test_conflicts_invalid_edits_and_reads_do_not_preserve_a_partial_snapshot(self):
        original = self.original()
        for payload, error in (({"body": "Stale", "revision": 0}, ConflictError), ({"body": "Invalid", "presentation": {"width": 1}}, VaultError)):
            with self.assertRaises(error):
                self.edit(original, **payload)
        self.assertEqual(self.vault.get("node", original["id"]), original)
        self.vault.state()
        self.assertEqual(self.vault.history(original["id"]), [original])
        self.assertTrue(self.vault.verify_audit())


if __name__ == "__main__":
    unittest.main()
