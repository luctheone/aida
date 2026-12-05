"""Authenticated ephemeral progress, not simulated thought or a memory record."""
from __future__ import annotations

from contextlib import redirect_stdout
from http.cookiejar import CookieJar
import io
import json
from pathlib import Path
import secrets
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from backend.server import AidaServer


class AgentActivityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        static = root / "frontend"
        static.mkdir()
        (static / "index.html").write_text("AIDA synthetic activity fixture")
        self.vault_path = root / "vault.sqlite3"
        self.desktop = secrets.token_urlsafe(48)
        self.server = AidaServer(("127.0.0.1", 0), self.vault_path, static, root / "agent.token", desktop_token=self.desktop)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]
        self.passphrase = "Disposable test credential for activity only"
        self.request("/api/vault/create", {"passphrase": self.passphrase})
        self.node = self.request("/api/nodes", {"type":"note","title":"Synthetic focus node","body":"Invented fixture, no personal data"})
        self.agent = {"Authorization":"Bearer " + self.server.agent_token}

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.tmp.cleanup()

    def request(self, path: str, payload: dict | None = None, *, headers: dict | None = None, opener=None) -> dict:
        request_headers = {"Content-Type":"application/json", "X-AIDA-CSRF":getattr(self,"csrf", "")}
        request_headers.update(headers or {})
        request = Request(self.url + path, data=json.dumps(payload).encode() if payload is not None else None, headers=request_headers)
        with (opener or self.browser).open(request, timeout=20) as response:
            return json.load(response)

    def report(self, **overrides) -> dict:
        payload = {"mode":"reading","message":"Reviewing a synthetic source","focus_ids":[self.node["id"]],"ttl":120,**overrides}
        return self.request("/api/agent/activity", payload, headers=self.agent)["agent_activity"]

    def test_only_bearer_agent_can_report_browser_and_desktop_cannot(self) -> None:
        reported = self.report()
        self.assertEqual(reported["mode"],"reading")
        self.server.desktop_authenticated = True
        for headers in ({}, {"X-AIDA-Desktop":self.desktop}, {**self.agent,"Origin":self.url}):
            with self.assertRaises(HTTPError) as rejected:
                self.request("/api/agent/activity",{"mode":"building","message":"Should not appear"},headers=headers)
            self.assertEqual(rejected.exception.code,403)
        self.assertEqual(self.request("/api/status")["agent_activity"],reported)
        self.assertEqual(self.request("/api/state")["stats"]["agent_activity"],reported)

    def test_activity_hidden_from_anonymous_and_locked_status(self) -> None:
        self.report()
        stranger = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.assertNotIn("agent_activity",self.request("/api/status",opener=stranger))
        self.server.close_vault()
        self.assertIsNone(self.server._agent_activity)
        self.assertNotIn("agent_activity",self.request("/api/status",headers=self.agent))
        with self.assertRaises(HTTPError) as rejected:
            self.report()
        self.assertEqual(rejected.exception.code,423)
        self.request("/api/vault/unlock",{"passphrase":self.passphrase})
        self.assertEqual(self.request("/api/status")["agent_activity"]["mode"],"idle")

    def test_ttl_expires_without_manual_clear(self) -> None:
        report = self.report(ttl=1)
        self.assertIsNotNone(report["updated_at"])
        self.assertIsNotNone(report["expires_at"])
        time.sleep(1.05)
        self.assertEqual(self.request("/api/status")["agent_activity"],{"mode":"idle","message":"","focus_ids":[],"updated_at":None,"expires_at":None})
        self.assertIsNone(self.server._agent_activity)

    def test_explicit_idle_clears_focus_and_idle_time_never_locks(self) -> None:
        self.report(mode="researching")
        idle = self.request("/api/agent/activity",{"mode":"idle"},headers=self.agent)["agent_activity"]
        self.assertEqual((idle["mode"],idle["message"],idle["focus_ids"]),("idle","",[]))
        self.report(mode="writing", ttl=300)
        # The user opens AIDA and leaves it running: an idle clock must not put a
        # passphrase back in front of him or drop the work he started.
        with self.server.guard:
            self.server.last_activity = time.monotonic() - 1900
        self.assertTrue(self.server.vault.unlocked)
        self.assertEqual(self.request("/api/status")["agent_activity"]["mode"],"writing")

    def test_invalid_payload_does_not_replace_current_activity(self) -> None:
        original = self.report(mode="building",ttl=300)
        invalid = [
            {"mode":"thinking"}, {"mode":[]}, {"message":""}, {"message":"x"*201},
            {"message":"line one\nline two"}, {"message":"hidden\x00control"},
            {"ttl":301}, {"ttl":0}, {"ttl":True}, {"ttl":1.5},
            {"focus_ids":["missing-node"]}, {"focus_ids":[self.node["id"]]*13},
            {"focus_ids":"not-a-list"}, {"raw_thoughts":"not accepted"},
            {"mode":"idle","message":"Do not retain this"},
        ]
        for payload in invalid:
            with self.subTest(payload_keys=list(payload)):
                with self.assertRaises(HTTPError) as rejected:
                    self.report(**payload)
                self.assertEqual(rejected.exception.code,400)
        self.assertEqual(self.request("/api/status")["agent_activity"],original)

    def test_reports_are_ram_only_and_focus_ids_are_deduplicated(self) -> None:
        original_database = self.vault_path.read_bytes()
        reported = self.report(focus_ids=[self.node["id"],self.node["id"]])
        self.assertEqual(reported["focus_ids"],[self.node["id"]])
        self.assertEqual(self.vault_path.read_bytes(),original_database)
        self.request("/api/agent/activity",{"mode":"idle"},headers=self.agent)
        self.assertEqual(self.vault_path.read_bytes(),original_database)


class ActivityCliTests(unittest.TestCase):
    def test_activity_and_idle_cli_call_the_narrow_endpoint(self) -> None:
        import agent_bridge
        with patch.object(agent_bridge,"MemoryClient") as client, redirect_stdout(io.StringIO()):
            client.return_value.call.return_value={"agent_activity":{"mode":"reading"}}
            with patch("sys.argv",["agent_bridge.py","activity","reading","--message","Reviewing sources","--ttl","90","--focus","fixture"]):
                agent_bridge.main()
            client.return_value.call.assert_called_with("/api/agent/activity",{"mode":"reading","message":"Reviewing sources","ttl":90,"focus_ids":["fixture"]})
            with patch("sys.argv",["agent_bridge.py","idle"]):
                agent_bridge.main()
            client.return_value.call.assert_called_with("/api/agent/activity",{"mode":"idle"})


if __name__ == "__main__":
    unittest.main()
