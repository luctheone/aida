"""Loopback API/auth tests against disposable fixture vaults, never native data."""
from http.cookiejar import CookieJar
import json
from pathlib import Path
import secrets
import stat
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from backend.board_scene import EXPORT_CONSENT
from backend.memory import Vault, VaultError
from backend.server import AidaServer, demo_vault, write_scene_export


BOARD = "robotics-conquest"
ROUTE = "/api/boards/robotics%2Dconquest/scene"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII="


class SceneApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.desktop = secrets.token_urlsafe(48)
        self.server = AidaServer(("127.0.0.1", 0), self.root / "fixture.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token=self.desktop)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")[1]["csrf"]
        code, _ = self.request("/api/vault/create", {"passphrase": "Disposable fictional API fixture only"})
        self.assertEqual(code, 200)
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        self.counter = 0

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()
        self.tmp.cleanup()

    def request(self, route, payload=None, *, editor="browser", headers=None, anonymous=False):
        fields = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", "")}
        if editor == "agent":
            fields["Authorization"] = "Bearer " + self.server.agent_token
        elif editor == "native":
            fields["X-AIDA-Desktop"] = self.desktop
        fields.update(headers or {})
        request = Request(self.url + route, data=json.dumps(payload).encode() if payload is not None else None, headers=fields)
        opener = build_opener(ProxyHandler({})) if anonymous else self.browser
        try:
            with opener.open(request, timeout=20) as response:
                return response.status, json.load(response)
        except HTTPError as exc:
            return exc.code, json.load(exc)

    def payload(self, **fields):
        self.counter += 1
        return {"action": "apply", "expected_revision": self.request(ROUTE)[1]["revision"],
                "command_id": f"api-{self.counter}", "label": "Fictional scene edit", "workspace_generation": self.generation, **fields}

    def test_get_and_post_shapes_and_encoded_asset_path(self):
        before = (self.root / "fixture.sqlite3").read_bytes()
        code, result = self.request(ROUTE)
        self.assertEqual(code, 200)
        self.assertEqual(result, {"board_id": BOARD, "revision": 0, "items": [], "can_undo": False, "can_redo": False,
                                  "workspace_generation": self.generation})
        self.assertEqual((self.root / "fixture.sqlite3").read_bytes(), before)
        payload = self.payload(items=[{"id": "image", "expected_revision": 0, "kind": "image", "asset_id": "test-asset"}],
                               assets=[{"id": "test-asset", "data": PNG}], nodes=[{"id": "note", "expected_revision": 0, "title": "Fixture note"}])
        code, result = self.request(ROUTE, payload)
        self.assertEqual(code, 200)
        self.assertEqual(set(result), {"scene", "nodes", "workspace_generation"})
        self.assertEqual(set(result["scene"]), {"board_id", "revision", "items", "can_undo", "can_redo", "workspace_generation"})
        self.assertEqual(result["workspace_generation"], self.generation)
        self.assertEqual(result["scene"]["workspace_generation"], self.generation)
        code, asset = self.request(ROUTE + "/assets/test%2Dasset")
        self.assertEqual(code, 200)
        self.assertEqual(asset, {"id": "test-asset", "board_id": BOARD, "data": PNG, "sensitivity": "private", "workspace_generation": self.generation})
        self.assertEqual(self.request(ROUTE, payload), (200, result))
        self.assertEqual(self.request(ROUTE, {**payload, "label": "Mismatched retry"})[0], 409)

    def test_browser_auth_csrf_origin_and_lock_are_enforced(self):
        payload = self.payload()
        self.assertEqual(self.request(ROUTE, anonymous=True)[0], 403)
        self.assertEqual(self.request(ROUTE, payload, anonymous=True)[0], 403)
        self.assertEqual(self.request(ROUTE, payload, headers={"X-AIDA-CSRF": "wrong"})[0], 403)
        self.assertEqual(self.request(ROUTE, headers={"Origin": "https://example.invalid"})[0], 403)
        self.assertEqual(self.request(ROUTE, payload, editor="agent", headers={"Origin": self.url})[0], 403)
        self.assertEqual(self.request(ROUTE, payload, headers={"Authorization": "Bearer wrong"})[0], 403)
        self.assertEqual(self.request(ROUTE)[1]["revision"], 0)
        self.server.close_vault()
        self.assertEqual(self.request(ROUTE)[0], 403)
        self.assertEqual(self.request(ROUTE, editor="agent", anonymous=True)[0], 423)

    def test_generation_is_mandatory_for_apply_undo_redo_and_retries(self):
        payload = self.payload(items=[{"id": "shape", "expected_revision": 0, "kind": "rect"}])
        self.assertEqual(self.request(ROUTE, payload)[0], 200)
        for action in ("apply", "undo", "redo"):
            base = {"action": action, "command_id": "guard-" + action, "expected_revision": 1}
            if action == "apply":
                base["label"] = "Guard check"
            for value in (None, True, 1, "stale", "\u2603"):
                with self.subTest(action=action, value=value):
                    code, result = self.request(ROUTE, {**base, "workspace_generation": value})
                    self.assertEqual(code, 409)
                    self.assertEqual(result["code"], "WORKSPACE_CHANGED")
            self.assertEqual(self.request(ROUTE, base)[0], 409)
        self.assertEqual(self.request(ROUTE)[1]["revision"], 1)
        self.request("/api/demo", {})
        code, error = self.request(ROUTE, payload)
        self.assertEqual((code, error["code"]), (409, "WORKSPACE_CHANGED"))
        self.assertEqual(self.request(ROUTE)[1]["revision"], 0)
        # Even a previously committed ID must not bypass a new auth scope.
        self.request("/api/vault/unlock", {"passphrase": "Disposable fictional API fixture only"})
        self.assertEqual(self.request(ROUTE, payload)[0], 409)
        fresh = self.request("/api/status")[1]["workspace_generation"]
        self.assertEqual(self.request(ROUTE, {**payload, "workspace_generation": fresh})[0], 200)

    def test_authenticated_editorship_preserves_assertion_and_evidence(self):
        payload = self.payload(nodes=[{"id": "canonical", "expected_revision": 0, "title": "Assistant draft", "body": "Original draft"}])
        code, result = self.request(ROUTE, payload, editor="agent", anonymous=True)
        self.assertEqual(code, 200)
        node = result["nodes"][0]
        self.assertEqual((node["created_by"], node["last_edited_by"], node["asserted_by"]), ("assistant", "assistant", "assistant"))
        code, edited = self.request(ROUTE, self.payload(nodes=[{"id": "canonical", "expected_revision": 1, "body": "Browser wording"}]))
        self.assertEqual(code, 200)
        self.assertEqual((edited["nodes"][0]["last_edited_by"], edited["nodes"][0]["asserted_by"]), ("user", "assistant"))
        undo = {"action": "undo", "expected_revision": 2, "command_id": "agent-undo", "workspace_generation": self.generation}
        code, undone = self.request(ROUTE, undo, editor="agent", anonymous=True)
        self.assertEqual(code, 200)
        self.assertEqual(undone["nodes"][0]["body"], "Original draft")
        self.assertEqual(undone["nodes"][0]["last_edited_by"], "assistant")
        self.assertEqual(undone["nodes"][0]["asserted_by"], "assistant")
        self.server.desktop_authenticated = True
        self.generation = self.server.workspace_generation
        native_payload = self.payload(nodes=[{"id": "native-note", "expected_revision": 0, "title": "Native fixture"}])
        code, native = self.request(ROUTE, native_payload, editor="native", anonymous=True)
        self.assertEqual(code, 200)
        self.assertEqual(native["nodes"][0]["created_by"], "user")
        events = self.request("/api/events")[1]["events"]
        self.assertTrue(any(e["action"] == "board_scene.command" and e["details"]["editor"] == "assistant" for e in events))
        self.assertTrue(self.server.vault.verify_audit())

    def test_strict_payloads_bad_paths_and_revision_errors(self):
        payload = self.payload(items=[{"id": "shape", "expected_revision": 0}])
        self.assertEqual(self.request(ROUTE, payload)[0], 200)
        for fields, expected in (({"expected_revision": 0}, 409), ({"expected_revision": True}, 400),
                                 ({"items": [{"id": "shape", "expected_revision": 0}]}, 409),
                                 ({"extra": "forbidden"}, 400), ({"items": [{"id": "shape", "expected_revision": 1, "x": float("nan")}]}, 400),
                                 ({"nodes": [{"id": "spoof", "expected_revision": 0, "title": "Spoof", "asserted_by": "user"}]}, 400)):
            with self.subTest(fields=fields):
                self.assertEqual(self.request(ROUTE, self.payload(**fields))[0], expected)
        self.assertEqual(self.request(ROUTE + "/assets/missing")[0], 400)
        for route in ("/api/boards/a%2Fb/scene", "/api/boards/__proto__/scene", "/api/boards/unknown/scene",
                      ROUTE + "/assets/..%2Fsecret", ROUTE + "/assets/file%3A%2F%2Ftmp"):
            self.assertEqual(self.request(route)[0], 400)
        undo = {"action": "undo", "expected_revision": 1, "command_id": "invalid-undo", "workspace_generation": self.generation, "items": []}
        self.assertEqual(self.request(ROUTE, undo)[0], 400)
        self.assertEqual(self.request(ROUTE)[1]["revision"], 1)

    def test_concurrent_commands_one_winner_and_failed_write_has_no_partial_state(self):
        first = self.payload(items=[{"id": "one", "expected_revision": 0}])
        second = {**first, "command_id": "concurrent-other", "items": [{"id": "two", "expected_revision": 0}]}
        barrier = threading.Barrier(2)
        codes = []
        def send(payload):
            barrier.wait()
            codes.append(self.request(ROUTE, payload, editor="agent", anonymous=True)[0])
        workers = [threading.Thread(target=send, args=(payload,)) for payload in (first, second)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join()
        self.assertEqual(sorted(codes), [200, 409])
        self.assertEqual(len(self.request(ROUTE)[1]["items"]), 1)
        payload = self.payload(nodes=[{"id": "never", "expected_revision": 0, "title": "Never published"}])
        before = (self.root / "fixture.sqlite3").read_bytes()
        original = self.server.vault._write
        def fail_header(kind, *args, **kwargs):
            result = original(kind, *args, **kwargs)
            if kind == "board_scene":
                raise RuntimeError("private fixture failure detail")
            return result
        with patch.object(self.server.vault, "_write", side_effect=fail_header):
            code, error = self.request(ROUTE, payload)
        self.assertEqual(code, 500)
        self.assertNotIn("private fixture failure detail", str(error))
        self.assertEqual((self.root / "fixture.sqlite3").read_bytes(), before)
        self.assertIsNone(self.server.vault.get("node", "never"))
        self.assertEqual(self.server.vault.search("published")["results"], [])
        self.assertTrue(self.server.vault.verify_audit())

    def test_export_files_need_consent_and_land_only_in_the_private_folder(self):
        route = ROUTE + "/export"
        exports = self.root / "exports"
        vault_bytes = (self.root / "fixture.sqlite3").read_bytes()
        base = {"workspace_generation": self.generation, "format": "json",
                "name": "aida-board.scene.json", "document": '{"fictional":[]}'}
        self.assertEqual(self.request(route, {k: v for k, v in base.items() if k != "workspace_generation"})[0], 409)
        self.assertEqual(self.request(route, {**base, "workspace_generation": "other-scope"})[0], 409)
        self.assertEqual(self.request(route, {k: v for k, v in base.items() if k != "document"})[0], 400)
        self.assertEqual(self.request(route, {**base, "consent": "wrong"})[0], 400)
        self.assertEqual(self.request(route, {**base, "format": "fig"})[0], 400)
        self.assertEqual(self.request(route, base)[0], 400)
        self.assertEqual(self.request(route, {**base, "consent": EXPORT_CONSENT, "document": ""})[0], 400)
        self.assertEqual(self.request(route, {**base, "consent": EXPORT_CONSENT}, editor="agent",
                                     anonymous=True)[0], 400)
        self.assertEqual(self.request(route, {**base, "consent": EXPORT_CONSENT}, anonymous=True)[0], 403)
        self.assertEqual(self.request(route)[0], 400)
        self.assertFalse(exports.exists())
        self.assertEqual((self.root / "fixture.sqlite3").read_bytes(), vault_bytes)

        def save(fields):
            return self.request(route, {**fields, "consent": EXPORT_CONSENT})

        code, result = save(base)
        self.assertEqual(code, 200)
        self.assertEqual(set(result), {"name", "bytes", "folder", "workspace_generation"})
        self.assertEqual(result["workspace_generation"], self.generation)
        self.assertEqual(result["folder"], "exports")
        self.assertEqual(result["bytes"], len('{"fictional":[]}'))
        self.assertTrue(result["name"].startswith("aida-board-"))
        self.assertTrue(result["name"].endswith(".scene.json"))
        target = exports / result["name"]
        self.assertEqual(target.read_text(), '{"fictional":[]}')
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(exports.stat().st_mode), 0o700)

        code, second = save({**base, "name": "../../etc/evil.scene.json"})
        self.assertEqual(code, 200)
        self.assertNotIn("/", second["name"])
        self.assertFalse(second["name"].startswith("."))
        self.assertNotEqual(second["name"], result["name"])
        self.assertEqual((exports / second["name"]).read_text(), '{"fictional":[]}')

        code, picture = save({**base, "format": "svg", "name": "board.svg", "document": "<svg/>"})
        self.assertEqual(code, 200)
        self.assertTrue(picture["name"].startswith("board-"))
        self.assertTrue(picture["name"].endswith(".svg"))
        self.assertEqual((exports / picture["name"]).read_bytes(), b"<svg/>")
        self.assertEqual(len(list(exports.iterdir())), 3)
        self.assertEqual((self.root / "fixture.sqlite3").read_bytes(), vault_bytes)
        self.assertEqual(self.request(ROUTE)[1]["revision"], 0)
        self.assertTrue(self.server.vault.verify_audit())
        self.server.close_vault()
        self.assertEqual(self.request(route, {**base, "consent": EXPORT_CONSENT})[0], 403)

    def test_write_scene_export_refuses_the_in_memory_demo_vault(self):
        with self.assertRaises(VaultError) as caught:
            write_scene_export(demo_vault(semantic_enabled=False), "json", "aida-board", "{}")
        self.assertIn("no private folder", str(caught.exception))



if __name__ == "__main__":
    unittest.main()
