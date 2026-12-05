"""Browser import provenance, native-agent authorship and workspace-teardown boundaries."""
from __future__ import annotations

from http.cookiejar import CookieJar
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener

from backend.server import AidaServer


class ServerImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        root = Path(self.temporary.name)
        self.server = AidaServer(("127.0.0.1", 0), root / "vault.sqlite3", root / "frontend", root / "agent.token")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]
        self.request("/api/vault/create", {"passphrase": "Synthetic test vault only"})

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temporary.cleanup()

    def request(self, path: str, data: dict | None = None, *, native: bool = False) -> dict:
        headers = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", "")}
        if native:
            headers["Authorization"] = "Bearer " + self.server.agent_token
        request = Request(self.url + path, data=json.dumps(data).encode() if data is not None else None, headers=headers)
        with self.browser.open(request, timeout=20) as response:
            return json.load(response)

    def test_browser_claude_import_preserves_roles_dates_and_ids(self) -> None:
        result = self.request("/api/import", {"format": "claude", "source_title": "A real exchange", "data": {
            "uuid": "claude-conversation-1", "chat_messages": [
                {"sender": "human", "text": "I sent the request.", "created_at": "2026-10-23T08:30:00Z", "uuid": "user-message"},
                {"sender": "assistant", "text": "A suggested response.", "created_at": "2026-10-23T08:31:00Z", "uuid": "assistant-message"},
                {"sender": "tool", "text": "Tool secret must not be imported"},
            ]}})
        source = self.request("/api/sources/" + result["source"]["id"])
        self.assertEqual(source["external_id"], "claude-conversation-1")
        self.assertEqual([message["actor"] for message in source["messages"]], ["user", "assistant"])
        self.assertEqual(source["messages"][0]["at"], "2026-10-23T08:30:00Z")
        self.assertEqual(source["messages"][0]["external_id"], "user-message")
        self.assertNotIn("Tool secret", source["content"])
        self.assertNotIn("messages", result["source"])

    def test_browser_chatgpt_import_excludes_internal_and_tool_messages(self) -> None:
        def node(parent: str | None, role: str, text: str, channel: str | None = None) -> dict:
            return {"parent": parent, "message": {"id": role + text, "author": {"role": role}, "channel": channel,
                    "create_time": 1792715400, "content": {"content_type": "text", "parts": [text]}}}
        result = self.request("/api/import", {"format": "chatgpt", "source_title": "Visible exchange", "data": {
            "id": "chatgpt-conversation-1", "current_node": "final", "mapping": {
                "user": node(None, "user", "User question"),
                "analysis": node("user", "assistant", "Hidden reasoning", "analysis"),
                "tool": node("analysis", "tool", "Tool output"),
                "final": node("tool", "assistant", "Visible reply", "final"),
                "abandoned": node("user", "assistant", "Abandoned alternative", "final"),
            }}})
        source = self.request("/api/sources/" + result["source"]["id"])
        self.assertEqual([message["content"] for message in source["messages"]], ["User question", "Visible reply"])
        self.assertEqual(source["messages"][0]["at"], "2026-10-23T00:30:00+00:00")
        self.assertTrue(source["messages"][0]["external_id"])

    def test_browser_batch_export_stays_separate_sources(self) -> None:
        result = self.request("/api/import", {"format": "claude", "source_title": "Batch export", "data": [
            {"uuid": "first", "name": "First conversation", "chat_messages": [{"sender": "human", "text": "First exchange"}]},
            {"uuid": "second", "name": "Second conversation", "chat_messages": [{"sender": "human", "text": "Second exchange"}]},
        ]})
        self.assertEqual(result["imported_count"], 2)
        self.assertEqual([source["title"] for source in result["sources"]], ["First conversation", "Second conversation"])
        self.assertEqual([source["external_id"] for source in result["sources"]], ["first", "second"])
        self.assertEqual(len(self.request("/api/state")["sources"]), 2)

    def test_native_agent_cannot_create_unsourced_user_fact(self) -> None:
        with self.assertRaises(HTTPError) as error:
            self.request("/api/nodes", {"type": "fact", "title": "An unsupported assertion", "asserted_by": "user"}, native=True)
        self.assertEqual(error.exception.code, 400)
        self.assertEqual(self.request("/api/state")["sources"], [])
        hypothesis = self.request("/api/nodes", {"type": "hypothesis", "title": "Working assessment", "asserted_by": "user"}, native=True)
        self.assertEqual(hypothesis["asserted_by"], "assistant")
        source = self.request("/api/sources", {"title": "Original user source", "content": "A quoted statement", "actor": "user"})
        fact = self.request("/api/nodes", {"type": "fact", "title": "A cited assertion", "source_ids": [source["id"]]}, native=True)
        self.assertEqual(fact["asserted_by"], "assistant")

    def test_status_poll_is_not_counted_as_user_activity(self) -> None:
        # Idle time is reported to the user rather than used to lock them out, so a background
        # status poll must not pretend to be an operation and erase the real interval.
        old_activity = time.monotonic() - 1500
        self.server.last_activity = old_activity
        self.assertTrue(self.request("/api/status")["unlocked"])
        self.assertEqual(self.server.last_activity, old_activity)
        self.request("/api/state")
        self.assertGreater(self.server.last_activity, old_activity)
        self.server.last_activity = time.monotonic() - 1900
        self.assertTrue(self.request("/api/status")["unlocked"])
        self.assertTrue(self.server.vault.unlocked)

    def test_anonymous_csrf_session_cannot_write_unlocked_vault(self) -> None:
        stranger = build_opener(HTTPCookieProcessor(CookieJar()))
        with stranger.open(self.url + "/api/status") as response:
            csrf = json.load(response)["csrf"]
        for path, data in (("/api/nodes", {"title": "Intruding write"}),
                           ("/api/sources", {"content": "Intruding source"}),
                           ("/api/import", {"format": "text", "data": "Intruding import"}),
                           ("/api/backup", {}), ("/api/demo/close", {})):
            request = Request(self.url + path, data=json.dumps(data).encode(), headers={"Content-Type": "application/json", "X-AIDA-CSRF": csrf})
            with self.assertRaises(HTTPError) as error:
                stranger.open(request, timeout=20)
            self.assertEqual(error.exception.code, 403)
        self.assertEqual(self.request("/api/state")["nodes"], [])
        self.assertTrue(self.request("/api/status")["unlocked"])


if __name__ == "__main__":
    unittest.main()
