"""Canvas styling remains bounded, optional and independent of source truth."""
from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from backend.memory import ConflictError, Vault, VaultError


PASSPHRASE = "Disposable presentation fixture passphrase"


class PresentationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.path = Path(self.temporary.name) / "vault.sqlite3"
        self.vault = Vault(self.path)
        self.vault.create(PASSPHRASE)

    def tearDown(self) -> None:
        self.vault.close()
        self.temporary.cleanup()

    def test_optional_empty_and_partial_presentation_preserve_their_shape(self) -> None:
        for presentation in (None, {}, {"width": 360.5}, {"height": 250}, {"fit": "cover"}):
            with self.subTest(presentation=presentation):
                payload = {"title": "Canvas fixture"}
                if presentation is not None:
                    payload["presentation"] = presentation
                original = self.vault.put_node(payload)
                edited = self.vault.put_node({"id": original["id"], "revision": original["revision"], "body": "Revised notes"})
                if presentation is None:
                    self.assertNotIn("presentation", original)
                    self.assertNotIn("presentation", edited)
                else:
                    self.assertEqual(original["presentation"], presentation)
                    self.assertEqual(edited["presentation"], presentation)

    def test_allowed_forms_fits_and_boundary_sizes_roundtrip_encrypted_storage(self) -> None:
        forms = ("landmark", "portrait", "image", "annotation", "paper", "commitment", "record")
        expected = {}
        for index, form in enumerate(forms):
            presentation = {"form": form, "width": 140 if index % 2 else 1000,
                            "height": 80 if index % 2 else 1600, "fit": "contain" if index % 2 else "cover"}
            node = self.vault.put_node({"title": f"Visual fixture {index}", "presentation": presentation})
            expected[node["id"]] = presentation
        self.vault.close()
        self.vault = Vault(self.path)
        self.vault.unlock(PASSPHRASE)
        self.assertEqual({node["id"]: node["presentation"] for node in self.vault.state()["nodes"]}, expected)
        self.assertNotIn(b'"presentation"', self.path.read_bytes())

    def test_invalid_shapes_unknown_keys_forms_and_fits_are_rejected(self) -> None:
        invalid = (None, [], "image", True, 1, {"rotation": 10}, {"form": "widget"}, {"form": []},
                   {"form": None}, {"fit": "fill"}, {"fit": {}}, {"fit": False}, {"width": 240, "css": "url(example)"})
        for presentation in invalid:
            with self.subTest(presentation=presentation), self.assertRaises(VaultError):
                self.vault.put_node({"title": "Rejected fixture", "presentation": presentation})
        self.assertEqual(self.vault.state()["nodes"], [])

    def test_invalid_dimensions_rejected_without_coercion_or_partial_revisions(self) -> None:
        original = self.vault.put_node({"title": "Stable fixture", "presentation": {"form": "paper", "width": 280}})
        for field, invalid in (("width", (139.9, 1000.1)), ("height", (79.9, 1600.1))):
            for dimension in (*invalid, True, False, None, "280", [], {}, float("nan"), float("inf"), -float("inf"), 10**500):
                with self.subTest(field=field, dimension=str(dimension)), self.assertRaises(VaultError):
                    self.vault.put_node({"id": original["id"], "revision": original["revision"], "presentation": {field: dimension}})
        self.assertEqual(self.vault.get("node", original["id"]), original)
        self.assertEqual(len(self.vault.history(original["id"])), 1)
        self.assertTrue(self.vault.verify_audit())

    def test_style_revisions_preserve_evidence_authorship_coordinates_and_conflicts(self) -> None:
        source = self.vault.add_source({"title": "Original quote", "content": "Synthetic evidence", "actor": "user"})
        original = self.vault.put_node({"type": "hypothesis", "title": "Working hypothesis", "body": "Unconfirmed",
                                        "source_ids": [source["id"]], "asserted_by": "assistant", "x": 312, "y": -40}, editor="assistant")
        styled = self.vault.put_node({"id": original["id"], "expected_revision": 1,
                                     "presentation": {"form": "annotation", "width": 440, "fit": "contain"}}, editor="user")
        self.assertEqual(styled["revision"], 2)
        self.assertEqual((styled["created_by"], styled["last_edited_by"], styled["asserted_by"]), ("assistant", "user", "assistant"))
        for field in ("type", "title", "body", "source_ids", "x", "y"):
            self.assertEqual(styled[field], original[field])
        with self.assertRaises(ConflictError):
            self.vault.put_node({"id": original["id"], "expected_revision": 1, "presentation": {"form": "record"}})
        reset = self.vault.put_node({"id": original["id"], "expected_revision": 2, "presentation": {}}, editor="user")
        history = self.vault.history(original["id"])
        self.assertEqual(reset["presentation"], {})
        self.assertEqual([node["revision"] for node in history], [3, 2, 1])
        self.assertEqual(history[1]["presentation"], styled["presentation"])
        self.assertNotIn("presentation", history[-1])


if __name__ == "__main__":
    unittest.main()
