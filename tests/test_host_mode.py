"""What a hosted instance is allowed to be.

Hosted mode is the same code with a narrower door decided by the platform, never by a
request. These tests run the real server with the deployment's environment variables set,
against a temporary vault, and check the door: the host name, the refused routes, the
configuration a browser cannot write, and the responder list a container may publish.

Nothing here contacts a vendor; the deployment under test ships no responder at all.
"""

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend import server as server_module  # noqa: E402
from backend.server import AidaServer  # noqa: E402

HOST = "aida.example.run.app"
PASSPHRASE = "a-demonstration-passphrase-that-is-long-enough"


class HostedServer(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="aida-host-mode-"))
        self.saved = (server_module.HOST_MODE, server_module.PUBLIC_HOST, server_module.DEMO_PASSPHRASE)
        server_module.HOST_MODE = True
        server_module.PUBLIC_HOST = HOST
        server_module.DEMO_PASSPHRASE = PASSPHRASE
        self.server = AidaServer(("127.0.0.1", 0), self.root / "vault.sqlite3",
                                 self.root / "frontend", self.root / "agent.token")
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.origin = f"https://{HOST}"
        # Every request is addressed to the ephemeral loopback port but carries the host the
        # deployment was configured with; that is exactly the pair a platform forwards.
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor())

    def tearDown(self):
        self.server.shutdown()
        self.worker.join(timeout=5)
        self.server.server_close()
        server_module.HOST_MODE, server_module.PUBLIC_HOST, server_module.DEMO_PASSPHRASE = self.saved

    def call(self, path, body=None, host=HOST, origin=None):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Host": host, "Content-Type": "application/json"}
        if origin is not None:
            headers["Origin"] = origin
        request = urllib.request.Request(self.base + path, data=data, headers=headers)
        try:
            with self.browser.open(request, timeout=30) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())


class HostGateTests(HostedServer):
    def test_the_configured_host_is_the_only_one_that_gets_a_workspace(self):
        code, status = self.call("/api/status")
        self.assertEqual(code, 200)
        self.assertTrue(status["hosted"], "a hosted instance must announce itself as hosted")
        self.assertFalse(status["models_enabled"], "nothing loads weights inside this container")

    def test_a_forged_host_never_reaches_the_vault(self):
        code, body = self.call("/api/status", host="attacker.example")
        self.assertEqual(code, 403)
        self.assertIn("configured dashboard host", body["error"])

    def test_a_foreign_origin_is_blocked_before_the_route_runs(self):
        code, body = self.call("/api/demo", body={}, origin="https://evil.example")
        self.assertEqual(code, 403)
        self.assertIn("Cross-origin", body["error"])

    def test_a_cross_site_fetch_is_blocked(self):
        request = urllib.request.Request(self.base + "/api/status",
                                         headers={"Host": HOST, "Sec-Fetch-Site": "cross-site"})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.browser.open(request, timeout=30)
        self.assertEqual(caught.exception.code, 403)


class HostedRefusalTests(HostedServer):
    def test_a_visitor_cannot_create_or_unlock_a_real_vault(self):
        for path in ("/api/vault/create", "/api/vault/unlock", "/api/vault/open"):
            code, body = self.call(path, {"passphrase": "0123456789ab"}, origin=self.origin)
            self.assertEqual(code, 400, path)
            self.assertIn("hosted workspace", body["error"], path)

    def test_the_deployment_owns_the_responder_and_the_permissions(self):
        for path in ("/api/settings/models", "/api/settings/endpoints", "/api/tools/permissions"):
            code, body = self.call(path, {}, origin=self.origin)
            self.assertEqual(code, 400, path)
            self.assertIn("configured by its deployment", body["error"], path)

    def test_a_container_refuses_the_tools_it_has_no_sandbox_for(self):
        for path in ("/api/voice/transcribe", "/api/export", "/api/backup"):
            code, body = self.call(path, {}, origin=self.origin)
            self.assertEqual(code, 400, path)
            self.assertIn("hosted workspace", body["error"], path)


class HostedRosterTests(HostedServer):
    def test_the_roster_lists_only_responders_a_container_can_run(self):
        rows = self.server.responders()
        self.assertEqual([row["id"] for row in rows], [],
                         "a deployment with no responder in its environment may not list one")
        for name in ("codex", "gemini", "local"):
            self.assertNotIn(name, [row["id"] for row in rows],
                             f"{name} needs a CLI or a model server that a container does not have")

    def test_the_status_says_what_a_deployment_without_a_responder_will_do(self):
        status = self.server.responder_status()
        self.assertEqual(status["preferred"], "")
        self.assertIn("ships no responder", status["notice"])
        self.assertFalse(status["local_only"], "a saved desktop preference is not a hosted choice")

    def test_answering_is_refused_with_the_deployment_sentence(self):
        with self.assertRaises(server_module.InferenceError) as caught:
            self.server.require_answering()
        self.assertIn("holds and searches records", str(caught.exception))

    def test_reading_the_roster_creates_no_credential_home(self):
        self.server.responders()
        self.server.responder_status()
        stray = [item for item in self.root.iterdir() if item.name != "vault.sqlite3" and "home" in item.name]
        self.assertEqual(stray, [], "reporting state must not fabricate the directory it reports on")


if __name__ == "__main__":
    unittest.main()
