"""Behavioral, confidentiality, integrity and HTTP-boundary tests."""
from __future__ import annotations

from datetime import datetime, timezone
from http.cookiejar import CookieJar
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, Request

from backend.memory import ConflictError, LockedError, Vault, VaultError
from backend.server import AidaServer, extract_messages


PASSPHRASE = "this is a long local test passphrase"


class MemoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "vault.sqlite3"
        self.vault = Vault(self.path)
        self.vault.create(PASSPHRASE)

    def tearDown(self) -> None:
        self.vault.close()
        self.tmp.cleanup()

    def test_wrong_passphrase_and_locked_index(self) -> None:
        self.vault.put_node({"title": "Intimate memory", "body": "Private source"})
        self.vault.lock()
        self.assertIsNone(self.vault._fts)
        with self.assertRaises(LockedError):
            self.vault.state()
        with self.assertRaises(VaultError):
            self.vault.unlock("a wrong but long enough passphrase")
        self.assertFalse(self.vault.unlocked)
        self.vault.unlock(PASSPHRASE)
        self.assertEqual(self.vault.state()["stats"]["nodes"], 1)

    def test_no_plaintext_content_or_caller_identifier_at_rest(self) -> None:
        secret = "sensitive-needle-9672"
        self.vault.put_node({"id": "person-Private-Morgan", "title": secret, "body": "Family-private-confession", "tags": ["personal-sensitive"]})
        raw = self.path.read_bytes()
        for needle in (secret, "Family-private-confession", "person-Private-Morgan", "personal-sensitive", PASSPHRASE):
            self.assertNotIn(needle.encode(), raw)
        self.assertEqual(self.vault._db().execute("PRAGMA journal_mode").fetchone()[0], "delete")
        self.assertFalse(Path(str(self.path) + "-wal").exists())

    def test_revisions_conflicts_and_superseding_preserve_truth_history(self) -> None:
        old = self.vault.put_node({"type": "hypothesis", "title": "Initial interpretation", "body": "Unverified"})
        update = self.vault.put_node({"id": old["id"], "revision": old["revision"], "body": "Reconsidered"})
        self.assertEqual(update["revision"], 2)
        with self.assertRaises(ConflictError):
            self.vault.put_node({"id": old["id"], "revision": 1, "body": "stale overwrite"})
        replacement = self.vault.put_node({"type": "fact", "title": "Corrected interpretation", "supersedes": old["id"], "valid_from": "2026-10-24"})
        self.assertEqual(self.vault.get("node", old["id"])["status"], "superseded")
        self.assertEqual(self.vault.history(old["id"])[-1]["body"], "Unverified")
        self.assertTrue(replacement["source_ids"])
        self.assertEqual(self.vault.get("source", replacement["source_ids"][0])["format"], "user_manual")

    def test_graph_and_provenance_roundtrip(self) -> None:
        source = self.vault.import_text("[user] A real quoted statement", title="Meeting", actor="user")
        person = self.vault.put_node({"type": "person", "title": "Morgan", "source_ids": [source["id"]]})
        task = self.vault.put_node({"type": "task", "title": "Prepare scope", "x": 200, "y": -50})
        edge = self.vault.put_edge({"from_id": person["id"], "to_id": task["id"], "label": "awaits", "source_ids": [source["id"]]})
        self.vault.close()
        self.vault = Vault(self.path)
        self.vault.unlock(PASSPHRASE)
        self.assertEqual(self.vault.get("edge", edge["id"])["label"], "awaits")
        self.assertEqual(self.vault.get("node", task["id"])["x"], 200)
        self.assertEqual(self.vault.get("source", source["id"])["actor"], "user")
        with self.assertRaises(VaultError):
            self.vault.put_edge({"from_id": person["id"], "to_id": "missing"})

    def test_source_deduplication_and_chunk_citations(self) -> None:
        source = self.vault.add_source({"title": "Conference", "content": "We discussed robotics deployment and GPU costs.", "actor": "user", "external_id": "export-1"})
        duplicate = self.vault.add_source({"title": "Conference again", "content": "We discussed robotics deployment and GPU costs.", "actor": "user", "external_id": "export-1"})
        self.assertEqual(source["id"], duplicate["id"])
        self.assertTrue(duplicate["duplicate"])
        result = self.vault.search("GPU costs")["results"][0]
        self.assertEqual(result["citations"][0]["source_id"], source["id"])
        self.assertEqual(result["citations"][0]["start"], 0)
        self.assertEqual(len(self.vault._all("source")), 1)

    def test_fts_scopes_and_graph_neighbors_do_not_cross_scope(self) -> None:
        person = self.vault.put_node({"type": "person", "title": "Robotics expert", "tags": ["robotics"], "sensitivity": "public"})
        self.vault.put_node({"type": "note", "title": "Robotics private", "tags": ["family"], "sensitivity": "restricted"})
        neighbor = self.vault.put_node({"type": "org", "title": "Lab", "tags": ["robotics"], "sensitivity": "public"})
        hidden = self.vault.put_node({"type": "note", "title": "Secret", "tags": ["family"], "sensitivity": "restricted"})
        for other in (neighbor, hidden):
            self.vault.put_edge({"from_id": person["id"], "to_id": other["id"], "label": "knows"})
        results = self.vault.search("expert", tags=["robotics"], sensitivity=["public"])
        self.assertEqual([item["id"] for item in results["results"]], [person["id"]])
        self.assertEqual([item["node"]["id"] for item in results["neighbors"]], [neighbor["id"]])
        self.assertEqual(self.vault.search('" ) OR NEAR( robbery') ["results"], [])

    def test_ciphertext_corruption_fails_closed(self) -> None:
        node = self.vault.put_node({"title": "Private record"})
        storage_id = self.vault._storage_id(node["id"])
        row = self.vault._db().execute("SELECT envelope FROM records WHERE kind='node'").fetchone()
        bad = row[0][:-1] + bytes([row[0][-1] ^ 1])
        with self.vault._db():
            self.vault._db().execute("UPDATE records SET envelope=? WHERE id=?", (bad, storage_id))
        with self.assertRaises(VaultError):
            self.vault.state()

    def test_audit_chain_authentication_and_truncation_detection(self) -> None:
        self.vault.put_node({"title": "Audit target"})
        self.assertTrue(self.vault.verify_audit())
        tail = self.vault._db().execute("SELECT MAX(sequence) FROM audit").fetchone()[0]
        with self.vault._db():
            self.vault._db().execute("DELETE FROM audit WHERE sequence=?", (tail,))
        with self.assertRaises(VaultError):
            self.vault.verify_audit()

    def test_audit_entire_log_and_head_removal_fails_closed(self) -> None:
        with self.vault._db():
            self.vault._db().execute("DELETE FROM audit")
            self.vault._db().execute("DELETE FROM metadata WHERE key='audit-head'")
        with self.assertRaises(VaultError):
            self.vault.verify_audit()

    def test_temporal_comparison_uses_instants_not_lexicographic_offsets(self) -> None:
        # 10:00 +08 is before 04:00 UTC even though its hour looks greater.
        node = self.vault.put_node({"title": "Valid interval", "valid_from": "2026-10-24T10:00:00+08:00", "valid_to": "2026-10-24T04:00:00+00:00"})
        self.assertTrue(node)
        with self.assertRaises(VaultError):
            self.vault.put_node({"title": "Invalid interval", "valid_from": "2026-10-24T04:00:00+00:00", "valid_to": "2026-10-24T10:00:00+08:00"})

    def test_unknown_source_sensitivity_rejected(self) -> None:
        with self.assertRaises(VaultError):
            self.vault.add_source({"content": "Private", "sensitivity": "whatever"})

    def test_manual_assertion_forget_removes_automatic_source_copy(self) -> None:
        node = self.vault.put_node({"type": "fact", "title": "Private declaration", "body": "Needle confession"})
        self.assertTrue(self.vault.search("confession")["results"])
        self.vault.forget(node["id"])
        self.assertEqual(self.vault.search("confession")["results"], [])
        self.assertEqual(self.vault.state()["sources"], [])

    def test_message_actor_date_and_identifier_survive_retrieval(self) -> None:
        source = self.vault.import_conversation([{"actor": "user", "content": "Quoted robotics challenge", "at": "2026-10-24T15:00:00+08:00", "external_id": "message-42"}], "Imported Codex chat", format="codex")
        result = self.vault.search("challenge")["results"][0]
        citation = result["citations"][0]
        self.assertEqual(citation["message_at"], "2026-10-24T15:00:00+08:00")
        self.assertEqual(citation["actor"], "user")
        self.assertEqual(citation["message_id"], "message-42")
        self.assertEqual(source["content"][citation["start"]:citation["end"]], "Quoted robotics challenge")

    def test_encrypted_backup_and_actual_forget(self) -> None:
        source = self.vault.import_text("only source confidential needle", title="Private")
        node = self.vault.put_node({"type": "fact", "title": "Forget me", "source_ids": [source["id"]]})
        second = self.vault.put_node({"title": "Other node"})
        self.vault.put_node({"id": node["id"], "body": "Second revision"})
        self.vault.put_edge({"from_id": node["id"], "to_id": second["id"]})
        backup = self.vault.backup()
        self.assertNotIn(b"Forget me", Path(backup["path"]).read_bytes())
        restored = Vault(backup["path"])
        restored.unlock(PASSPHRASE)
        self.assertEqual(len(restored.history(node["id"])), 2)
        restored.close()
        self.vault.forget(node["id"])
        self.assertEqual(self.vault.history(node["id"]), [])
        self.assertEqual(self.vault.state()["edges"], [])
        self.vault.forget(source["id"], "source")
        self.assertEqual(self.vault.search("confidential")["results"], [])
        self.assertEqual(self.vault._all("chunk"), [])
        self.assertTrue(self.vault.verify_audit())

    def test_forgetting_source_removes_derived_content_from_all_revisions(self) -> None:
        source = self.vault.import_text("Supporting text")
        node = self.vault.put_node({"type": "fact", "title": "Claim", "source_ids": [source["id"]]})
        self.vault.put_node({"id": node["id"], "body": "Updated"})
        self.vault.forget(source["id"], "source")
        self.assertEqual(self.vault.history(node["id"]), [])

    def test_briefing_uses_explicit_dates_not_invented_strategy(self) -> None:
        overdue = self.vault.put_node({"type": "commitment", "title": "Contact Morgan", "due_at": "2026-10-23"})
        self.vault.put_node({"type": "task", "title": "Not yet due", "due_at": "2026-10-28"})
        completed = self.vault.put_node({"title": "Done", "status": "completed", "due_at": "2026-10-20"})
        question = self.vault.put_node({"type": "question", "title": "What matters?"})
        briefing = self.vault.briefing(datetime(2026, 10, 24, tzinfo=timezone.utc))
        self.assertEqual({item["node"]["id"] for item in briefing["items"]}, {overdue["id"], question["id"]})
        self.assertNotIn(completed["id"], str(briefing))

    def test_images_are_embedded_only_and_bounded(self) -> None:
        with self.assertRaises(VaultError):
            self.vault.put_node({"title": "External tracker", "image_url": "https://tracker.example/image.png"})
        with self.assertRaises(VaultError):
            self.vault.put_node({"title": "SVG", "image_data": "data:image/svg+xml;base64,AAAA"})


class ServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        static = Path(self.tmp.name) / "frontend"
        static.mkdir()
        (static / "index.html").write_text("<!doctype html><title>AIDA</title>")
        self.server = AidaServer(("127.0.0.1", 0), Path(self.tmp.name) / "vault.sqlite3", static, Path(self.tmp.name) / "agent.token")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.opener = build_opener(HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.tmp.cleanup()

    def request(self, path: str, data: dict | None = None, *, headers: dict | None = None, method: str | None = None) -> dict:
        request_headers = {"Content-Type": "application/json"}
        if hasattr(self, "csrf"):
            request_headers["X-AIDA-CSRF"] = self.csrf
        request_headers.update(headers or {})
        request = Request(self.url + path, data=json.dumps(data).encode() if data is not None else None, headers=request_headers, method=method)
        with self.opener.open(request, timeout=20) as response:
            return json.load(response)

    def test_locked_until_explicit_create_and_session_csrf_required(self) -> None:
        with self.assertRaises(HTTPError) as error:
            self.request("/api/state")
        self.assertEqual(error.exception.code, 403)
        with self.assertRaises(HTTPError) as error:
            self.request("/api/vault/create", {"passphrase": PASSPHRASE}, headers={"X-AIDA-CSRF": "wrong"})
        self.assertEqual(error.exception.code, 403)
        self.assertFalse(self.server.vault.exists)
        result = self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        self.assertTrue(result["unlocked"])
        node = self.request("/api/nodes", {"title": "HTTP graph record"})
        self.assertEqual(node["revision"], 1)
        self.request("/api/nodes/" + node["id"], method="DELETE")
        self.assertEqual(self.request("/api/state")["nodes"], [])

    def test_cross_origin_and_rebinding_host_rejected(self) -> None:
        for headers in ({"Origin": "https://evil.example"}, {"Host": "evil.example"}, {"Sec-Fetch-Site": "cross-site"}):
            with self.assertRaises(HTTPError) as error:
                self.request("/api/demo", {}, headers=headers)
            self.assertEqual(error.exception.code, 403)

    def test_demo_never_writes_personal_vault(self) -> None:
        state = self.request("/api/demo", {})
        self.assertEqual(state["stats"]["mode"], "demo")
        self.assertFalse(Path(self.server.vault.path).exists())
        self.request("/api/nodes", {"title": "Ephemeral-only secret"})
        self.server.close_vault()
        self.assertIsNone(self.server.demo)
        self.assertFalse(Path(self.server.vault.path).exists())

    def test_repository_http_is_authenticated_scoped_and_demo_isolated(self) -> None:
        with self.assertRaises(HTTPError) as denied:
            self.request("/api/repository")
        self.assertEqual(denied.exception.code, 403)
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        private = self.request("/api/state")
        action = {"action": "create_folder", "name": "Private fixture folder", "parent_id": "personals",
                  "revision": private["repository"]["revision"], "workspace_generation": private["workspace_generation"]}
        created = self.request("/api/repository", action)
        self.assertEqual(self.request("/api/repository")["repository"], created["repository"])
        self.request("/api/demo", {})
        demo = self.request("/api/state")
        self.assertNotIn(created["item"], demo["repository"]["folders"])
        with self.assertRaises(HTTPError) as stale:
            self.request("/api/repository", action)
        self.assertEqual(stale.exception.code, 409)
        demo_item = self.request("/api/repository", {**action, "name": "Demo fixture folder", "workspace_generation": demo["workspace_generation"]})["item"]
        self.request("/api/vault/unlock", {"passphrase": PASSPHRASE})
        reopened = self.request("/api/state")["repository"]
        self.assertIn(created["item"], reopened["folders"])
        self.assertNotIn(demo_item, reopened["folders"])

    def test_import_saves_evidence_without_asserting_claims(self) -> None:
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        result = self.request("/api/import", {"format": "claude", "source_title": "Example", "data": {"chat_messages": [{"sender": "human", "text": "I sent the mail"}, {"sender": "assistant", "text": "Then it is done"}]}})
        self.assertTrue(result["source"]["id"])
        state = self.request("/api/state")
        self.assertEqual(state["nodes"], [])
        source = self.request("/api/sources/" + result["source"]["id"])
        self.assertIn("[user]", source["content"])
        self.assertIn("[assistant]", source["content"])

    def test_native_bridge_conversation_form_preserves_format(self) -> None:
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        result = self.request("/api/import", {"format": "conversation", "source_format": "codex", "source_title": "History", "messages": [{"actor": "user", "content": "Historical commitment", "at": "2026-10-20", "external_id": "u1"}]})
        source = self.request("/api/sources/" + result["source"]["id"])
        self.assertEqual(source["format"], "codex")
        self.assertEqual(source["messages"][0]["at"], "2026-10-20")

    def test_anonymous_cookie_cannot_read_an_already_unlocked_vault(self) -> None:
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        self.request("/api/nodes", {"title": "Private browser record"})
        stranger = build_opener(HTTPCookieProcessor(CookieJar()))
        with stranger.open(self.url + "/api/status") as response:
            status = json.load(response)
        self.assertFalse(status["unlocked"])
        self.assertFalse(status["session_authenticated"])
        with self.assertRaises(HTTPError) as error:
            stranger.open(self.url + "/api/state")
        self.assertEqual(error.exception.code, 403)

    def test_paired_native_agent_reads_only_when_unlocked_and_token_cannot_unlock(self) -> None:
        token_header = {"Authorization": "Bearer " + self.server.agent_token}
        with self.assertRaises(HTTPError) as error:
            self.request("/api/vault/create", {"passphrase": PASSPHRASE}, headers=token_header)
        self.assertEqual(error.exception.code, 403)
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        state = self.request("/api/state", headers=token_header)
        self.assertEqual(state["nodes"], [])
        for headers in ({"Authorization": "Bearer invalid"}, {**token_header, "Origin": self.url}):
            with self.assertRaises(HTTPError) as error:
                self.request("/api/state", headers=headers)
            self.assertEqual(error.exception.code, 403)
        self.server.close_vault()
        with self.assertRaises(HTTPError) as error:
            self.request("/api/state", headers=token_header)
        self.assertEqual(error.exception.code, 423)

    def test_idle_time_never_locks_without_a_request(self) -> None:
        self.request("/api/vault/create", {"passphrase": PASSPHRASE})
        self.server.last_activity = time.monotonic() - 1900
        # The monitor thread ticks every second, so two seconds of it is proof enough:
        # leaving AIDA open must not put a passphrase back in front of the workspace.
        for _ in range(20):
            self.assertTrue(self.server.vault.unlocked)
            time.sleep(0.1)

    def test_chatgpt_current_branch_is_preserved(self) -> None:
        messages = extract_messages({"current_node": "b", "mapping": {"a": {"parent": None, "message": {"author": {"role": "user"}, "content": {"parts": ["Question"]}}}, "b": {"parent": "a", "message": {"author": {"role": "assistant"}, "content": {"parts": ["Chosen answer"]}}}, "c": {"parent": "a", "message": {"author": {"role": "assistant"}, "content": {"parts": ["Abandoned answer"]}}}}}, "chatgpt")
        self.assertEqual([message["content"] for message in messages], ["Question", "Chosen answer"])


if __name__ == "__main__":
    unittest.main()
