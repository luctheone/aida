"""Account-local opening: encrypted at rest, no passphrase ceremony, strict file rules.

The operator rejected repeated password prompts, so the vault opens with a 0600 file that
macOS protects by user ownership. These tests pin both halves of that deal: the
ceremony is gone, and a credential file that is group- or world-readable is refused
rather than quietly used.
"""
from __future__ import annotations

from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
import secrets
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener

from backend.local_credential import CREDENTIAL, LOCAL_FILE, LocalCredentialError, read
from backend.memory import Vault
from backend.server import AidaServer

MARKER = "Zephyr-Kettle-Marker"


def credential() -> str:
    value = secrets.token_urlsafe(48)
    assert CREDENTIAL.match(value)
    return value


class LocalCredentialFileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.file = self.dir / LOCAL_FILE

    def tearDown(self) -> None:
        self.dir.chmod(0o700)
        self.tmp.cleanup()

    def write(self, text: str, mode: int = 0o600) -> None:
        self.file.write_text(text)
        os.chmod(self.file, mode)

    def test_a_missing_credential_means_no_auto_open_and_no_error(self) -> None:
        self.assertIsNone(read(self.dir))

    def test_a_group_readable_credential_is_refused_not_used(self) -> None:
        self.write(credential(), 0o644)
        with self.assertRaises(LocalCredentialError) as refused:
            read(self.dir)
        self.assertIn("0600", str(refused.exception))

    def test_a_world_readable_data_directory_is_refused(self) -> None:
        self.write(credential())
        os.chmod(self.dir, 0o755)
        try:
            with self.assertRaises(LocalCredentialError) as refused:
                read(self.dir)
            self.assertIn("0700", str(refused.exception))
        finally:
            os.chmod(self.dir, 0o700)

    def test_a_symlinked_credential_is_refused(self) -> None:
        real = self.dir / "elsewhere"
        real.write_text(credential())
        os.chmod(real, 0o600)
        self.file.symlink_to(real)
        with self.assertRaises(LocalCredentialError):
            read(self.dir)

    def test_a_malformed_credential_is_refused_and_never_echoed(self) -> None:
        secret = credential()
        self.write(secret[:40])
        with self.assertRaises(LocalCredentialError) as refused:
            read(self.dir)
        self.assertNotIn(secret[:20], str(refused.exception))

    def test_a_valid_credential_reads_back_byte_for_byte(self) -> None:
        secret = credential()
        self.write(secret + "\n")
        self.assertEqual(read(self.dir), secret)


class ServerAutoOpenTests(unittest.TestCase):
    """A launch opens the workspace with this account's credential; a window only attaches."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.dir.chmod(0o700)
        self.static = self.dir / "frontend"
        self.static.mkdir()
        (self.static / "index.html").write_text("<!doctype html><title>AIDA</title>")
        self.servers: list[tuple[AidaServer, threading.Thread]] = []

    def tearDown(self) -> None:
        for server, thread in self.servers:
            server.shutdown()
            server.server_close()
            thread.join()
        self.servers.clear()
        self.dir.chmod(0o700)
        self.tmp.cleanup()

    def boot(self) -> AidaServer:
        server = AidaServer(("127.0.0.1", 0), self.dir / "vault.sqlite3", self.static, self.dir / "agent.token")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        self.url = f"http://127.0.0.1:{server.server_port}"
        self.browser = build_opener(HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]
        return server

    def request(self, path: str, payload: dict | None = None, *, headers: dict | None = None) -> dict:
        request_headers = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", "")}
        request_headers.update(headers or {})
        request = Request(self.url + path, data=json.dumps(payload).encode() if payload is not None else None, headers=request_headers)
        with self.browser.open(request, timeout=20) as response:
            return json.load(response)

    def place(self, secret: str, mode: int = 0o600) -> None:
        (self.dir / LOCAL_FILE).write_text(secret + "\n")
        os.chmod(self.dir / LOCAL_FILE, mode)

    def seeded(self, secret: str) -> None:
        vault = Vault(self.dir / "vault.sqlite3")
        vault.create(secret)
        vault.put_node({"type": "note", "title": MARKER, "body": "A private note"})
        vault.close()
        self.place(secret)

    def test_a_restart_opens_the_existing_vault_without_a_passphrase(self) -> None:
        self.seeded(credential())
        server = self.boot()
        self.assertTrue(server.vault.unlocked)
        self.assertEqual(server.credential_note, "")
        self.assertEqual(server.vault.state()["stats"]["nodes"], 1)
        raw = (self.dir / "vault.sqlite3").read_bytes()
        self.assertNotIn(MARKER.encode(), raw)

    def test_the_stored_credential_never_appears_in_the_database(self) -> None:
        secret = credential()
        self.seeded(secret)
        self.boot()
        self.assertNotIn(secret.encode(), (self.dir / "vault.sqlite3").read_bytes())

    def test_a_window_attaches_with_no_passphrase_and_reads_the_board(self) -> None:
        self.seeded(credential())
        server = self.boot()
        status = self.request("/api/status")
        self.assertEqual((status["unlocked"], status["local_open"]), (False, True))
        self.assertTrue(server.vault.unlocked)
        with self.assertRaises(HTTPError) as before:
            self.request("/api/state")
        self.assertEqual(before.exception.code, 403)
        self.assertEqual(self.request("/api/vault/open", {})["unlocked"], True)
        attached = self.request("/api/status")
        self.assertEqual((attached["unlocked"], attached["local_open"]), (True, False))
        self.assertEqual([node["title"] for node in self.request("/api/state")["nodes"]], [MARKER])

    def test_a_credential_that_cannot_open_the_vault_leaves_the_passphrase_gate_up(self) -> None:
        self.seeded(credential())
        (self.dir / "vault.sqlite3").unlink()
        other = Vault(self.dir / "vault.sqlite3")
        other.create(credential())
        other.put_node({"type": "note", "title": "Belongs to a different key"})
        other.close()
        server = self.boot()
        self.assertFalse(server.vault.unlocked)
        self.assertTrue(server.vault.exists)
        self.assertIn("passphrase", server.credential_note)
        self.assertEqual(len((self.dir / LOCAL_FILE).read_text().strip()), 64)
        with self.assertRaises(HTTPError) as refused:
            self.request("/api/vault/open", {})
        self.assertEqual(refused.exception.code, 400)

    def test_attach_requires_the_session_csrf_and_cannot_be_claimed_by_the_agent(self) -> None:
        self.seeded(credential())
        server = self.boot()
        self.assertTrue(server.vault.unlocked)
        stranger = build_opener(HTTPCookieProcessor(CookieJar()))
        stranger_csrf = json.load(stranger.open(self.url + "/api/status", timeout=20))["csrf"]
        request = Request(self.url + "/api/vault/open", data=b"{}",
                          headers={"Content-Type": "application/json", "X-AIDA-CSRF": stranger_csrf[:-1] + "X"})
        with self.assertRaises(HTTPError) as forged:
            stranger.open(request, timeout=20)
        self.assertEqual(forged.exception.code, 403)
        with self.assertRaises(HTTPError) as native:
            self.request("/api/vault/open", {}, headers={"Authorization": "Bearer " + server.agent_token})
        self.assertEqual(native.exception.code, 403)

    def test_a_group_readable_credential_does_not_open_the_workspace(self) -> None:
        secret = credential()
        vault = Vault(self.dir / "vault.sqlite3")
        vault.create(secret)
        vault.close()
        self.place(secret, 0o644)
        server = self.boot()
        self.assertFalse(server.vault.unlocked)
        self.assertIn("0600", server.credential_note)
        self.assertFalse(self.request("/api/status")["local_open"])

    def test_a_first_run_with_no_credential_creates_through_the_passphrase_route(self) -> None:
        server = self.boot()
        self.assertFalse(server.vault.unlocked)
        self.assertFalse(self.request("/api/status")["local_open"])
        created = self.request("/api/vault/create", {"passphrase": credential()})
        self.assertEqual(created["unlocked"], True)
        self.assertEqual(self.request("/api/state")["nodes"], [])


if __name__ == "__main__":
    unittest.main()
