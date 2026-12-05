"""Repository persistence, compatibility and board membership with fictional data."""
from pathlib import Path
import tempfile
import unittest

from backend.memory import ConflictError, LEGACY_BOARD_ID, LockedError, Vault, VaultError, node_board_id


PASSPHRASE = "fictional repository test credential"


class RepositoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.path = Path(self.temporary.name) / "vault.sqlite3"
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        self.vault.create(PASSPHRASE)

    def tearDown(self) -> None:
        self.vault.close()
        self.temporary.cleanup()

    def change(self, action: str, **fields) -> dict:
        return self.vault.update_repository({"action": action, "revision": self.vault.repository()["revision"], **fields})["item"]

    def test_encrypted_catalog_reopens_without_migrating_legacy_records(self) -> None:
        legacy = self.vault.put_node({"title": "Original unit", "x": 172, "y": -19})
        before = self.path.read_bytes()
        catalog = self.vault.state()["repository"]
        self.assertEqual([folder["id"] for folder in catalog["folders"] if folder["parent_id"] is None], ["personals", "externals"])
        self.assertEqual(catalog["boards"][0]["id"], LEGACY_BOARD_ID)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertNotIn("board_id", legacy)
        parent = self.change("create_folder", name="Fictional private routine", parent_id="personals")
        child = self.change("create_folder", name="Fictional private skill", parent_id=parent["id"])
        board = self.change("create_board", name="Fictional practice map", folder_id=child["id"])
        self.assertEqual(self.vault.repository()["revision"], 3)
        for name in (parent["name"], child["name"], board["name"]):
            self.assertNotIn(name.encode(), self.path.read_bytes())
        self.vault.close()
        self.vault = Vault(self.path)
        self.vault.set_semantic_enabled(False)
        with self.assertRaises(LockedError):
            self.vault.repository()
        self.vault.unlock(PASSPHRASE)
        state = self.vault.state()
        self.assertIn(board, state["repository"]["boards"])
        self.assertIn(child, state["repository"]["folders"])
        self.assertEqual(state["nodes"], [legacy])
        self.assertTrue(self.vault.verify_audit())

    def test_board_membership_and_attachment_preserve_original_positions(self) -> None:
        folder = self.change("create_folder", name="Study", parent_id="externals")
        board = self.change("create_board", name="Study map", folder_id=folder["id"])
        legacy = self.vault.put_node({"title": "Original unit"})
        unit = self.vault.put_node({"title": "Independent unit", "board_id": board["id"], "x": 94, "y": 12})
        peer = self.vault.put_node({"title": "Related unit", "board_id": board["id"]})
        self.assertEqual(node_board_id(legacy), LEGACY_BOARD_ID)
        self.assertEqual(node_board_id(unit), board["id"])
        self.assertEqual(self.vault.put_edge({"from_id": unit["id"], "to_id": peer["id"]})["to_id"], peer["id"])
        with self.assertRaisesRegex(VaultError, "same board"):
            self.vault.put_edge({"from_id": legacy["id"], "to_id": unit["id"]})
        with self.assertRaisesRegex(VaultError, "original board"):
            self.vault.put_node({"id": unit["id"], "board_id": LEGACY_BOARD_ID})
        with self.assertRaisesRegex(VaultError, "existing board"):
            self.vault.put_node({"title": "Unknown destination", "board_id": "unknown"})
        self.change("move_board", id=board["id"], folder_id="personals")
        self.assertEqual(self.vault.get("node", unit["id"]), unit)
        self.assertEqual(self.vault.put_node({"id": unit["id"], "revision": unit["revision"], "x": 99})["board_id"], board["id"])

    def test_invalid_folder_moves_and_stale_writes_leave_catalog_unchanged(self) -> None:
        parent = self.change("create_folder", name="Skills", parent_id="personals")
        child = self.change("create_folder", name="Languages", parent_id=parent["id"])
        before = self.vault.repository()
        with self.assertRaisesRegex(VaultError, "inside itself"):
            self.change("move_folder", id=parent["id"], parent_id=child["id"])
        with self.assertRaisesRegex(VaultError, "fixed repository roots"):
            self.change("rename_folder", id="personals", name="Another root")
        with self.assertRaises(ConflictError):
            self.change("create_folder", name="skills", parent_id="personals")
        with self.assertRaises(ConflictError):
            self.vault.update_repository({"action": "rename_folder", "revision": 0, "id": parent["id"], "name": "Stale"})
        self.assertEqual(self.vault.repository(), before)
