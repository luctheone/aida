"""Native lifecycle regression checks; invented data and temporary credentials."""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))


class NativeLifecycleTests(unittest.TestCase):
    def test_local_account_bootstrap_stale_command_persistence_and_parent_exit(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            (data / "static").mkdir()
            (data / "static/index.html").write_text("AIDA native fixture")
            token, passphrase = secrets.token_urlsafe(48), secrets.token_urlsafe(48)
            child = subprocess.Popen([sys.executable, str(ROOT / "desktop/backend_entry.py"), "--data", str(data), "--static", str(data / "static"), "--port", "0"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env={**os.environ,"AIDA_SEMANTIC":"0"})
            try:
                assert child.stdin and child.stdout
                child.stdin.write(json.dumps({"desktop_token":token,"managed_passphrase":passphrase,"credential_mode":"local-account"}) + "\n"); child.stdin.flush()
                ready = json.loads(child.stdout.readline())
                self.assertTrue(ready["ready"])
                self.assertTrue(ready["unlocked"])
                self.assertEqual(ready["mode"],"local-account")
                base = f"http://127.0.0.1:{ready['port']}"
                opener = build_opener(ProxyHandler({}))

                def call(route: str, data: dict | None = None, capability: str | None = token, origin: str | None = None, authorization: str | None = None) -> dict:
                    headers = {"Content-Type":"application/json"}
                    if capability:
                        headers["X-AIDA-Desktop"] = capability
                    if origin:
                        headers["Origin"] = origin
                    if authorization:
                        headers["Authorization"] = authorization
                    request = Request(base + route, data=json.dumps(data).encode() if data is not None else None, headers=headers)
                    with opener.open(request,timeout=5) as response:
                        return json.loads(response.read())

                self.assertTrue(call("/api/status")["unlocked"])
                self.assertFalse(call("/api/status",capability=None)["unlocked"])
                with self.assertRaises(HTTPError) as denied:
                    call("/api/state",capability=None)
                self.assertEqual(denied.exception.code,403)
                with self.assertRaises(HTTPError):
                    call("/api/state",capability="wrong")
                with self.assertRaises(HTTPError):
                    call("/api/state",origin="https://untrusted.example")
                node=call("/api/nodes",{"type":"note","title":"Native persistence fixture","body":"Synthetic private body","sensitivity":"private"})
                # This pairing token belongs only to this disposable test vault.
                bearer = "Bearer " + (data / "agent.token").read_text()
                call("/api/agent/activity",{"mode":"reading","message":"Reviewing a native test fixture","focus_ids":[node["id"]]},capability=None,authorization=bearer)
                # The lock command is gone: a stale one is answered, and the workspace,
                # the live agent report and the saved record all stay in place.
                child.stdin.write(json.dumps({"command":"lock","request_id":"fixture-stale"}) + "\n"); child.stdin.flush()
                self.assertEqual(json.loads(child.stdout.readline())["event"],"command_unsupported")
                self.assertTrue(call("/api/status")["unlocked"])
                self.assertEqual(call("/api/status")["agent_activity"]["mode"],"reading")
                self.assertEqual(call("/api/state")["nodes"][0]["id"],node["id"])
                # The wrapper is the only process that can see a lock, so it pushes that
                # observation over the same private pipe; nothing here touches power settings.
                child.stdin.write(json.dumps({"command":"presence","screen":"locked","request_id":"fixture-lock"}) + "\n"); child.stdin.flush()
                ack=json.loads(child.stdout.readline())
                self.assertEqual((ack["event"],ack["screen"],ack["request_id"]),("presence","locked","fixture-lock"))
                agent_status=call("/api/status")["agent"]
                self.assertEqual(agent_status["screen"],"locked")
                self.assertFalse(agent_status["attended"])
                self.assertIn("screen is locked",agent_status["reason"])
                child.stdin.write(json.dumps({"command":"presence","screen":"screen-saver"}) + "\n"); child.stdin.flush()
                self.assertIsNone(json.loads(child.stdout.readline())["screen"])
                self.assertIsNone(call("/api/status")["agent"]["screen"],"an unrecognised value clears the claim instead of keeping the old one")
                child.stdin.write(json.dumps({"command":"presence","screen":"awake"}) + "\n"); child.stdin.flush()
                self.assertEqual(json.loads(child.stdout.readline())["screen"],"awake")
                self.assertEqual(call("/api/status")["agent"]["screen"],"awake")
                child.stdin.write(json.dumps({"command":"unlock","request_id":"fixture"}) + "\n"); child.stdin.flush()
                self.assertEqual(json.loads(child.stdout.readline())["event"],"unlocked")
                self.assertEqual(call("/api/state")["nodes"][0]["id"],node["id"])
                # EOF on the parent pipe must stop and close the unlocked service.
                child.stdin.close()
                self.assertEqual(child.wait(timeout=10),0)
                ciphertext=(data / "vault.sqlite3").read_bytes()
                self.assertNotIn(b"Synthetic private body",ciphertext)
                from backend.memory import Vault
                vault=Vault(data / "vault.sqlite3")
                vault.unlock(passphrase)
                self.assertEqual(vault.state()["nodes"][0]["title"],"Native persistence fixture")
                vault.close()
            finally:
                if child.poll() is None:
                    child.terminate(); child.wait(timeout=10)
                for stream in (child.stdout,child.stderr):
                    if stream:
                        stream.close()


class NativeRelaunchTests(unittest.TestCase):
    """A relaunch with only the account-local credential must not ask for a passphrase."""

    def spawn(self, data: Path, token: str, passphrase: str | None) -> tuple[subprocess.Popen, dict]:
        child = subprocess.Popen([sys.executable, str(ROOT / "desktop/backend_entry.py"), "--data", str(data),
                                  "--static", str(data / "static"), "--port", "0"], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                 env={**os.environ, "AIDA_SEMANTIC": "0"})
        assert child.stdin and child.stdout
        child.stdin.write(json.dumps({"desktop_token": token, "managed_passphrase": passphrase,
                                      "credential_mode": "local-account"}) + "\n")
        child.stdin.flush()
        return child, json.loads(child.stdout.readline())

    def call(self, ready: dict, token: str, route: str, payload: dict | None = None) -> dict:
        headers = {"Content-Type": "application/json", "X-AIDA-Desktop": token}
        request = Request(f"http://127.0.0.1:{ready['port']}" + route,
                          data=json.dumps(payload).encode() if payload is not None else None, headers=headers)
        with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
            return json.loads(response.read())

    def test_the_second_launch_opens_from_the_local_file_alone(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            (data / "static").mkdir()
            (data / "static/index.html").write_text("AIDA native relaunch fixture")
            token, passphrase = secrets.token_urlsafe(48), secrets.token_urlsafe(48)
            first, ready = self.spawn(data, token, passphrase)
            try:
                self.assertTrue(ready["unlocked"])
                self.call(ready, token, "/api/nodes", {"type": "note", "title": "Before the restart",
                                                       "body": "Synthetic private body"})
                first.stdin.write(json.dumps({"command": "quit"}) + "\n")
                first.stdin.flush()
                self.assertEqual(first.wait(timeout=10), 0)
            finally:
                for stream in (first.stdout, first.stderr):
                    if stream:
                        stream.close()
            # This is what desktop/local-credential.cjs persistValidated leaves behind.
            (data / "vault-key.local").write_text(passphrase + "\n")
            os.chmod(data / "vault-key.local", 0o600)
            second, relaunched = self.spawn(data, token, None)
            try:
                self.assertTrue(relaunched["ready"])
                self.assertTrue(relaunched["unlocked"])
                self.assertEqual(relaunched["mode"], "local-account")
                state = self.call(relaunched, token, "/api/state")
                self.assertEqual([node["title"] for node in state["nodes"]], ["Before the restart"])
                self.assertNotIn(passphrase.encode(), (data / "vault.sqlite3").read_bytes())
            finally:
                if second.poll() is None:
                    second.terminate(); second.wait(timeout=10)
                for stream in (second.stdout, second.stderr):
                    if stream:
                        stream.close()


if __name__ == "__main__":
    unittest.main()
