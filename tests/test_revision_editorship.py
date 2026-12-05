"""Authenticated revision editing is distinct from assertion authorship."""
from __future__ import annotations

from http.cookiejar import CookieJar
import json
from pathlib import Path
import secrets
import tempfile
import threading
import unittest
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from backend.server import AidaServer


class RevisionEditorshipTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.desktop = secrets.token_urlsafe(48)
        self.server = AidaServer(("127.0.0.1", 0), self.root / "vault.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token=self.desktop)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]
        self.request("/api/vault/create", {"passphrase": "Disposable synthetic editorship fixture"})
        self.server.desktop_authenticated = True

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()
        self.temporary.cleanup()

    def request(self, path: str, payload: dict | None = None, *, editor: str = "browser") -> dict:
        headers = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", "")}
        if editor == "agent":
            headers["Authorization"] = "Bearer " + self.server.agent_token
        elif editor == "native":
            headers["X-AIDA-Desktop"] = self.desktop
        request = Request(self.url + path, data=json.dumps(payload).encode() if payload is not None else None, headers=headers)
        with self.browser.open(request, timeout=20) as response:
            return json.load(response)

    def test_agent_creation_browser_body_edit_preserves_assertion_and_original_history(self) -> None:
        original = self.request("/api/nodes", {"type": "hypothesis", "title": "Synthetic assessment", "body": "Original assistant assessment"}, editor="agent")
        self.assertEqual((original["created_by"], original["last_edited_by"], original["asserted_by"]), ("assistant", "assistant", "assistant"))
        edited = self.request("/api/nodes", {**original, "body": "Human edited wording"})
        self.assertEqual((edited["created_by"], edited["last_edited_by"], edited["asserted_by"]), ("assistant", "user", "assistant"))
        history = self.request(f"/api/nodes/{original['id']}/history")["revisions"]
        self.assertEqual([item["last_edited_by"] for item in history], ["user", "assistant"])
        self.assertEqual(history[-1]["body"], "Original assistant assessment")
        event = next(item for item in self.request("/api/events")["events"] if item["entity_id"] == self.server.vault._storage_id(original["id"]))
        self.assertEqual(event["details"], {"revision": 2, "last_edited_by": "user"})
        self.assertNotIn(b"last_edited_by", (self.root / "vault.sqlite3").read_bytes())

    def test_client_spoof_fields_cannot_override_authenticated_editor_or_creator(self) -> None:
        original = self.request("/api/nodes", {"title": "User-created fixture", "created_by": "assistant", "last_edited_by": "assistant", "editorship_version": 999})
        self.assertEqual((original["created_by"], original["last_edited_by"], original["editorship_version"]), ("user", "user", 1))
        edited = self.request("/api/nodes", {**original, "created_by": "assistant", "last_edited_by": "user", "body": "Agent revision"}, editor="agent")
        self.assertEqual((edited["created_by"], edited["last_edited_by"]), ("user", "assistant"))
        native = self.request("/api/nodes", {"title": "Native window fixture", "last_edited_by": "assistant"}, editor="native")
        self.assertEqual((native["created_by"], native["last_edited_by"]), ("user", "user"))

    def test_pin_and_image_changes_are_user_edits_without_endorsing_agent_fact(self) -> None:
        source = self.request("/api/sources", {"title": "Original synthetic quote", "content": "A quoted statement", "actor": "user"})
        original = self.request("/api/nodes", {"type": "fact", "title": "Cited agent interpretation", "source_ids": [source["id"]]}, editor="agent")
        pinned = self.request("/api/nodes", {**original, "x": 120, "y": 240, "pinned": True})
        image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII="
        pictured = self.request("/api/nodes", {**pinned, "image_data": image})
        for item in (pinned, pictured):
            self.assertEqual((item["created_by"], item["last_edited_by"], item["asserted_by"]), ("assistant", "user", "assistant"))
            self.assertEqual(item["source_ids"], [source["id"]])
        self.assertEqual(self.request("/api/sources/" + source["id"])["actor"], "user")

    def test_edges_stamp_authenticated_creation_and_editing_without_rewriting_history(self) -> None:
        first = self.request("/api/nodes", {"title": "First fixture"})
        second = self.request("/api/nodes", {"title": "Second fixture"})
        original = self.request("/api/edges", {"from_id": first["id"], "to_id": second["id"], "label": "Proposed relation", "created_by": "user", "last_edited_by": "user"}, editor="agent")
        edited = self.request("/api/edges", {**original, "label": "Human revised label", "created_by": "user", "last_edited_by": "assistant"})
        self.assertEqual((original["created_by"], original["last_edited_by"]), ("assistant", "assistant"))
        self.assertEqual((edited["created_by"], edited["last_edited_by"]), ("assistant", "user"))
        history = self.server.vault.history(original["id"], "edge")
        self.assertEqual([item["last_edited_by"] for item in history], ["user", "assistant"])
        self.assertEqual(history[-1]["label"], "Proposed relation")
        browser_edge = self.request("/api/edges", {"from_id": first["id"], "to_id": second["id"], "label": "User relation", "created_by": "assistant"})
        agent_revision = self.request("/api/edges", {**browser_edge, "created_by": "assistant", "last_edited_by": "user", "label": "Agent revision"}, editor="agent")
        self.assertEqual((browser_edge["created_by"], browser_edge["last_edited_by"]), ("user", "user"))
        self.assertEqual((agent_revision["created_by"], agent_revision["last_edited_by"]), ("user", "assistant"))

    def test_legacy_creator_is_not_retroactively_inferred_and_old_envelope_is_preserved(self) -> None:
        legacy = self.server.vault.put_node({"title": "Legacy synthetic record", "body": "Unchanged old body", "asserted_by": "assistant"})
        legacy.pop("editorship_version")
        legacy.pop("last_edited_by")
        legacy["created_by"] = "assistant"  # Untrusted arbitrary pre-feature field.
        vault = self.server.vault
        storage_id = vault._storage_id(legacy["id"])
        envelope = vault._seal(legacy, f"aida:node:{storage_id}:1")
        with vault._db():
            vault._db().execute("UPDATE records SET envelope=? WHERE kind='node' AND id=? AND revision=1", (envelope, storage_id))
        edited = self.request("/api/nodes", {"id": legacy["id"], "revision": 1, "x": 50, "created_by": "user"})
        self.assertNotIn("created_by", edited)
        self.assertEqual((edited["last_edited_by"], edited["asserted_by"]), ("user", "assistant"))
        row = vault._db().execute("SELECT envelope FROM records WHERE kind='node' AND id=? AND revision=1", (storage_id,)).fetchone()
        self.assertEqual(row[0], envelope)
        old = self.request(f"/api/nodes/{legacy['id']}/history")["revisions"][-1]
        self.assertNotIn("last_edited_by", old)
        self.assertNotIn("editorship_version", old)

    def test_automatic_superseding_revision_records_the_actual_editor(self) -> None:
        original = self.request("/api/nodes", {"title": "Earlier synthetic assessment", "type": "hypothesis"}, editor="agent")
        self.request("/api/nodes", {"title": "Replacement assessment", "type": "hypothesis", "supersedes": original["id"]})
        superseded = self.request(f"/api/nodes/{original['id']}/history")["revisions"][0]
        self.assertEqual((superseded["created_by"], superseded["last_edited_by"], superseded["asserted_by"]), ("assistant", "user", "assistant"))
        self.assertEqual(superseded["status"], "superseded")


if __name__ == "__main__":
    unittest.main()
