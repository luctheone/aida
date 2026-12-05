"""The Codex harness routes, driven over HTTP against a scripted CLI.

`test_codex_harness.py` proves the domain layer; this file proves the surface a client actually
calls. Every case here goes through `AidaServer` on a loopback port with a disposable vault, and the
Codex child is the fake app-server from the harness tests, so nothing reaches a real account, a real
plan or `~/.codex`. The assertions are the ones that matter for the boundaries the operator set: the first
row can be created before any row exists, an unknown row is refused rather than guessed, a name
outside the authorised folder is refused, and every spawn names an AIDA-owned home.
"""

import base64
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from backend.codex_harness import ACCOUNTS_LIMIT, NO_ACCOUNT_NOTICE, CodexHarness  # noqa: E402
from backend.server import AidaServer  # noqa: E402
from test_codex_harness import FAKE_CLI  # noqa: E402

ROW = "qa-row"
DESKTOP_TOKEN = "fixture-desktop-token"


class CodexRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        (self.project / "notes.txt").write_text("The fixture note says the deploy is on Thursday.\n")
        self.server = AidaServer(("127.0.0.1", 0), self.root / "vault.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token=DESKTOP_TOKEN)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor())
        self.csrf = self.request("/api/status")[1]["csrf"]
        self.assertEqual(self.request("/api/vault/create",
                                      {"passphrase": "Disposable fictional codex fixture only"})[0], 200)
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        self.assertEqual(self.request("/api/tools/permissions", {
            "workspace_generation": self.generation, "tools_enabled": True, "file_read": True,
            "file_list": True, "read_roots": [str(self.project)], "edit_roots": [str(self.project)],
            "selected_folder": str(self.project)})[0], 200)

        # The scripted CLI: a file AIDA can spawn that speaks the same line protocol.
        self.binary = self.root / "fake-codex"
        self.binary.write_text(FAKE_CLI)
        self.binary.chmod(0o755)
        self.harness = CodexHarness(app_dir=self.server.app_dir, binary=str(self.binary))
        self.server.codex = self.harness
        self.addCleanup(self.harness.pool.close_all)
        self.addCleanup(self.teardown)

    def teardown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=10)
        self.tmp.cleanup()

    # -- transport ---------------------------------------------------------
    def request(self, route, payload=None, *, method=None, scope=True):
        body = dict(payload or {}) if payload is not None else None
        if body is not None and scope:
            body.setdefault("workspace_generation", getattr(self, "generation", ""))
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", ""),
                   "Origin": self.url}
        request = Request(self.url + route, data=data, method=method or ("POST" if data else "GET"),
                          headers=headers)
        try:
            with self.browser.open(request, timeout=30) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def account(self, action, **body):
        return self.request("/api/codex/accounts", {"action": action, **body})

    def create_row(self, account_id: str = ROW, **body) -> dict:
        code, answer = self.account("add", account_id=account_id, **body)
        self.assertEqual(code, 200, answer)
        return answer

    def script(self, spec: dict, account_id: str = ROW) -> Path:
        home = self.harness.homes.require(account_id)
        (home.path / "aida-script.json").write_text(json.dumps(spec))
        return home.path

    def seen(self, account_id: str = ROW) -> list[dict]:
        path = self.harness.homes.locate(account_id).path / "aida-seen.jsonl"
        if not path.is_file():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def sign_in_row(self, account_id: str = ROW) -> None:
        """Give the row its own 0600 credential so `signed_in` reads true without a real login."""
        home = self.harness.homes.require(account_id)
        home.auth_path.write_text('{"fixture":"not a real token"}')
        home.auth_path.chmod(0o600)

    # -- the first row -----------------------------------------------------
    def test_the_first_row_is_created_while_no_row_exists(self):
        code, answer = self.request("/api/codex/accounts")
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["accounts"], [])
        self.assertEqual(answer["notice"], NO_ACCOUNT_NOTICE)

        body = self.create_row(label="QA row")
        self.assertTrue(body["created"], body)
        self.assertEqual(Path(body["home"]).parent, self.harness.homes.root)

        listed = self.request("/api/codex/accounts")[1]["accounts"]
        self.assertEqual([row["account_id"] for row in listed], [ROW])
        self.assertEqual(listed[0]["label"], "QA row")
        self.assertFalse(listed[0]["signed_in"])
        self.assertIn("no AIDA sign-in yet", listed[0]["notice"])

    def test_a_row_named_by_nobody_mints_its_own_id(self):
        """Adding an account is a choice of login, not a request to name a directory.

        The id still exists — it is what binds a conversation to a home — but the client that just
        wants to sign in is never asked to invent one, and a minted id cannot land on a home that is
        already there.
        """
        code, answer = self.account("add", label="Work plan")
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["account_id"], "plan-1")
        self.assertEqual(Path(answer["home"]).parent, self.harness.homes.root)
        self.assertEqual(self.account("add")[1]["account_id"], "plan-2")
        self.assertEqual([row["account_id"] for row in self.request("/api/codex/accounts")[1]["accounts"]],
                         ["plan-1", "plan-2"])

        self.create_row(account_id="plan-3")
        self.assertEqual(self.account("add")[1]["account_id"], "plan-4")

    def test_minting_stops_at_the_roster_limit(self):
        for _ in range(ACCOUNTS_LIMIT):
            self.assertEqual(200, self.account("add")[0])
        code, answer = self.account("add")
        self.assertNotEqual(code, 200, answer)
        self.assertIn("at most", answer["error"])

    def test_a_name_the_cli_cannot_use_is_refused(self):
        for bad in ("../outside", "A Row", "x" * 40):
            code, answer = self.account("add", account_id=bad)
            self.assertNotEqual(code, 200, (bad, answer))
            # A row name is an identifier, so an over-long one is refused rather than cut down to a
            # different home than the window asked for.
            if bad == "x" * 40:
                self.assertIn("too long", answer.get("error", ""))
        self.no_homes_created()

    def no_homes_created(self):
        """A refused row leaves nothing behind — not even the private homes folder."""
        root = self.harness.homes.root
        created = sorted(p.name for p in root.iterdir()) if root.is_dir() else []
        self.assertFalse(root.is_dir() and created, f"a row that was refused still created {created}")

    def test_the_foreign_home_is_measured_untouched_across_a_row_creation(self):
        self.create_row()
        answer = self.request("/api/codex/accounts")[1]
        isolation = answer["isolation"]
        self.assertEqual(Path(isolation["root"]), self.harness.homes.root)
        self.assertEqual(Path(isolation["foreign"]["path"]), Path.home() / ".codex")
        self.assertIn("none", isolation["fallback"])
        self.assertNotIn("fallback in use", json.dumps(answer))
        # The claim is a measurement, not a constant: a row creation is compared against the same
        # stat-only fingerprint taken before it, and the whole payload is checked for any path that
        # climbs out of AIDA's own folder.
        before = self.harness.homes.foreign_signature()
        self.assertEqual(isolation["foreign"], before)
        self.request("/api/codex/accounts", {"action": "add", "label": "Second row", "account_id": "qa-second"})
        self.assertEqual(self.harness.homes.foreign_signature(), before, "creating a home wrote to ~/.codex")
        created = sorted(row["home"] for row in self.harness.homes.rows())
        self.assertTrue(all(Path(row).parent == self.harness.homes.root for row in created), created)
        self.assertNotIn(str(Path.home() / ".codex"), json.dumps(created))

    def test_an_account_operation_carrying_an_extra_field_is_refused(self):
        self.create_row()
        code, answer = self.account("add", account_id="second", token="not-accepted")
        self.assertNotEqual(code, 200, answer)
        self.assertIn("only its action", answer["error"])

    def test_a_post_from_another_workspace_is_refused(self):
        code, answer = self.request("/api/codex/accounts", {"action": "add", "account_id": ROW},
                                    scope=False)
        self.assertNotEqual(code, 200, answer)
        self.assertIn("another AIDA session", answer.get("error", ""))
        self.assertEqual(self.request("/api/codex/accounts")[1]["accounts"], [])

    def test_an_unknown_row_is_refused_instead_of_guessed(self):
        self.create_row()
        code, answer = self.request("/api/codex/models?account_id=not-a-row")
        self.assertNotEqual(code, 200, answer)
        self.assertIn("not one of AIDA's own rows", answer["error"])

    # -- sign-in is the CLI's act, reported honestly -----------------------
    def test_sign_in_starts_the_login_in_that_home_and_names_no_credential(self):
        self.create_row()
        home = self.script({"answers": {"account/login/start": {"notice": "Open the browser to finish"}}})
        code, answer = self.account("sign-in", account_id=ROW)
        self.assertEqual(code, 200, answer)
        self.assertTrue(answer["started"], answer)
        self.assertIn("Open the browser", answer["notice"])
        self.assertEqual(Path(answer["home"]), home)
        methods = [row["method"] for row in self.seen()]
        self.assertIn("account/login/start", methods)
        # AIDA asked the CLI it started; it never opened a credential file of its own.
        self.assertNotIn("auth.json", json.dumps(self.seen()))
        self.assertFalse((home / "auth.json").exists(),
                         "a sign-in request must not write a credential into the row's home")

    def test_sign_in_returns_the_complete_browser_url_as_data_not_a_truncated_notice(self):
        self.create_row()
        url = "https://auth.openai.com/oauth/authorize?state=" + "fictional" * 80
        self.script({"answers": {"account/login/start": {"authUrl": url, "loginId": "fixture-login"}}})
        code, answer = self.account("sign-in", account_id=ROW)
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["auth_url"], url)
        self.assertEqual(answer["login_id"], "fixture-login")
        self.assertNotIn("state=", answer["notice"])

    def device_login(self):
        self.create_row()
        self.script({"answers": {"account/login/start": {
            "type": "chatgptDeviceCode", "loginId": "fixture-device",
            "verificationUrl": "https://auth.openai.com/codex/device", "userCode": "ABCD-1234"}}})
        code, answer = self.account("sign-in", account_id=ROW, login_method="device")
        self.assertEqual(code, 200, answer)
        return answer

    def test_device_code_start_is_scoped_and_returns_only_the_cli_code(self):
        answer = self.device_login()
        self.assertEqual(answer["user_code"], "ABCD-1234")
        self.assertEqual(answer["verification_url"], "https://auth.openai.com/codex/device")
        self.assertEqual(answer["login_method"], "device")
        calls = [row for row in self.seen() if row.get("method") == "account/login/start"]
        self.assertEqual(calls[-1]["params"], {"type": "chatgptDeviceCode"})
        self.assertFalse((self.harness.homes.require(ROW).path / "auth.json").exists())
        report = json.dumps(self.harness.report())
        self.assertNotIn("ABCD-1234", report)
        self.assertNotIn("verification_url", report)

    def test_device_completion_requires_the_matching_event_and_a_saved_login(self):
        self.device_login()
        self.sign_in_row()
        self.assertEqual(self.account("login-status", account_id=ROW, login_id="fixture-device")[1]["state"], "pending")
        child = self.harness.pool.peek(ROW)
        child._event("account/login/completed", {"loginId": "another-login", "success": True}, None)
        self.assertEqual(self.account("login-status", account_id=ROW, login_id="fixture-device")[1]["state"], "pending")
        child._event("account/login/completed", {"loginId": "fixture-device", "success": True}, None)
        self.assertEqual(self.account("login-status", account_id=ROW, login_id="fixture-device")[1]["state"], "completed")

    def test_a_completed_sign_in_does_not_block_a_new_explicit_sign_in(self):
        self.device_login()
        self.sign_in_row()
        self.harness.pool.peek(ROW)._event("account/login/completed", {
            "loginId": "fixture-device", "success": True}, None)
        code, answer = self.account("sign-in", account_id=ROW, login_method="device")
        self.assertEqual(code, 200, answer)
        self.assertTrue(answer["started"], answer)
        self.assertEqual(len([row for row in self.seen()
                             if row.get("method") == "account/login/start"]), 2)
        self.assertNotIn("account/logout", [row.get("method") for row in self.seen()])

    def test_failed_or_expired_approval_cannot_become_success_from_an_old_credential(self):
        self.device_login()
        self.sign_in_row()
        child = self.harness.pool.peek(ROW)
        child._event("account/login/completed", {"loginId": "fixture-device", "success": False, "error": "The code expired."}, None)
        code, result = self.account("login-status", account_id=ROW, login_id="fixture-device")
        self.assertEqual(code, 200, result)
        self.assertEqual(result["state"], "failed")
        self.assertIn("expired", result["notice"])

    def test_cancel_only_reaches_the_current_account_attempt_and_never_logs_out(self):
        self.device_login()
        child = self.harness.pool.peek(ROW)
        stale = self.account("cancel-sign-in", account_id=ROW, login_id="stale-login")[1]
        self.assertFalse(stale["cancelled"])
        self.assertFalse(any(row.get("method") == "account/login/cancel" for row in self.seen()))
        result = self.account("cancel-sign-in", account_id=ROW, login_id="fixture-device")[1]
        self.assertTrue(result["cancelled"], result)
        self.assertEqual(self.account("login-status", account_id=ROW, login_id="fixture-device")[1]["state"], "cancelled")
        calls = [row for row in self.seen() if row.get("method") == "account/login/cancel"]
        self.assertEqual(calls[-1]["params"], {"loginId": "fixture-device"})
        self.assertNotIn("account/logout", [row.get("method") for row in self.seen()])
        self.assertIsNone(self.harness.pool.peek(ROW), "an unsigned cancelled login releases its slot")
        child._event("account/login/completed", {"loginId": "fixture-device", "success": True}, None)
        self.sign_in_row()
        self.assertEqual(self.account("login-status", account_id=ROW, login_id="fixture-device")[1]["state"], "cancelled")

    def test_cancel_does_not_close_a_signed_in_connection(self):
        self.device_login()
        self.sign_in_row()
        child = self.harness.pool.peek(ROW)
        self.assertTrue(self.account("cancel-sign-in", account_id=ROW,
                                    login_id="fixture-device")[1]["cancelled"])
        self.assertIs(self.harness.pool.peek(ROW), child)

    def test_an_already_ended_login_does_not_claim_cancelled_or_block_a_retry(self):
        from unittest.mock import patch
        self.device_login()
        child = self.harness.pool.peek(ROW)
        with patch.object(child, "call", return_value={"status": "notFound"}):
            result = self.account("cancel-sign-in", account_id=ROW, login_id="fixture-device")[1]
        self.assertFalse(result["cancelled"])
        self.assertEqual(result["state"], "unknown")
        self.assertIsNone(self.harness.pool.peek(ROW))
        answer = self.account("sign-in", account_id=ROW, login_method="device")[1]
        self.assertTrue(answer["started"], answer)

    def test_device_status_does_not_cross_accounts_and_missing_attempts_are_refused(self):
        self.device_login()
        self.create_row("other-account")
        result = self.account("login-status", account_id="other-account", login_id="fixture-device")[1]
        self.assertEqual(result["state"], "unknown")
        self.assertNotEqual(self.account("login-status", account_id=ROW)[0], 200)
        self.assertNotEqual(self.account("cancel-sign-in", login_id="fixture-device")[0], 200)

    def test_device_connection_failure_and_unconfirmed_timeout_are_not_success(self):
        self.device_login()
        self.harness._login_attempts[ROW]["started_at"] = time.monotonic() - 601
        result = self.account("login-status", account_id=ROW, login_id="fixture-device")[1]
        self.assertEqual(result["state"], "timed_out")
        self.harness.pool.drop(ROW)
        result = self.account("login-status", account_id=ROW, login_id="fixture-device")[1]
        self.assertEqual(result["state"], "failed")

    def test_arbitrary_login_types_are_refused_before_a_cli_call(self):
        self.create_row()
        code, result = self.account("sign-in", account_id=ROW, login_method="apiKey")
        self.assertNotEqual(code, 200, result)
        self.assertNotIn("account/login/start", [row.get("method") for row in self.seen()])

    def test_a_sign_in_that_answers_nothing_says_what_aida_asked(self):
        self.create_row()
        # The fake CLI answers an unscripted method with `{}`, which is what a real one can do too.
        self.script({"answers": {"account/login/start": {}}})
        code, answer = self.account("sign-in", account_id=ROW)
        self.assertEqual(code, 200, answer)
        self.assertTrue(answer["started"], answer)
        self.assertNotIn("{}", answer["notice"], answer)
        self.assertIn("finish it in the browser", answer["notice"],
                      "an empty RPC payload is not a sentence someone can decide on")

    def test_sign_in_for_a_row_with_no_home_fails_closed(self):
        code, answer = self.account("add", account_id="ghost")
        self.assertEqual(code, 200, answer)
        self.harness.homes.forget("ghost", confirm="ghost")
        # `account_of` lists rows from the roster, so the id still resolves; the home does not.
        code, answer = self.account("sign-in", account_id="ghost")
        self.assertNotEqual(code, 200, answer)
        self.assertIn("AIDA-owned", answer["error"])

    def test_a_signed_in_row_is_the_one_reported_as_default(self):
        self.create_row()
        self.sign_in_row()
        listed = self.request("/api/codex/accounts")[1]["accounts"]
        self.assertTrue(listed[0]["signed_in"], listed)
        self.assertTrue(listed[0]["default"], listed)
        self.assertEqual(listed[0]["notice"], "")

    def test_removing_a_row_needs_its_id_typed_back(self):
        self.create_row()
        home = self.harness.homes.require(ROW)
        code, answer = self.account("remove", account_id=ROW, confirm="something else")
        self.assertNotEqual(code, 200, answer)
        self.assertIn("Type the account id", answer["error"])
        self.assertTrue(home.path.is_dir())

        code, answer = self.account("remove", account_id=ROW, confirm=ROW)
        self.assertEqual(code, 200, answer)
        self.assertTrue(answer["removed"], answer)
        self.assertFalse(home.path.exists())
        self.assertEqual(self.request("/api/codex/accounts")[1]["accounts"], [])

    # -- reads that must show what the CLI answered ------------------------
    def test_the_model_list_is_what_the_cli_returned(self):
        self.create_row()
        self.script({"answers": {"model/list": {"models": [
            {"id": "gpt-5-codex", "label": "GPT-5-Codex", "context": 400000},
            {"id": "gpt-5.1-codex-max", "label": "Max"}]}}})
        code, answer = self.request("/api/codex/models?account_id=ROW".replace("ROW", ROW))
        self.assertEqual(code, 200, answer)
        self.assertEqual([row["id"] for row in answer["models"]], ["gpt-5-codex", "gpt-5.1-codex-max"])

    def test_a_method_the_cli_lacks_keeps_its_own_failure_sentence(self):
        self.create_row()
        self.script({"answers": {"model/list": {"__error__": "model/list is not supported by this build"}},
                     "strict": True})
        code, answer = self.request("/api/codex/models?account_id=" + ROW)
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["models"], [])
        self.assertIn("not supported by this build", answer["notice"])

    def test_the_thread_list_and_the_report_read_the_same_home(self):
        self.create_row()
        # Measured: `thread/list` answers `{"data": [...]}` and `updatedAt` is an integer epoch.
        self.script({"answers": {"thread/list": {"data": [
            {"id": "thr-1", "name": "Fixture thread", "cwd": str(self.project), "updatedAt": 1796291752,
             "ephemeral": False, "status": "notLoaded",
             "path": "/home/.codex/sessions/2026/12/03/rollout-thr-1.jsonl"}]}}})
        code, answer = self.request("/api/codex/threads?account_id=" + ROW)
        self.assertEqual(code, 200, answer)
        self.assertEqual([row["thread_id"] for row in answer["threads"]], ["thr-1"])
        self.assertEqual(answer["threads"][0]["updated_at"],
                         time.strftime("%Y-%m-%d %H:%M", time.localtime(1796291752)))
        self.assertTrue(answer["threads"][0]["rollout"], "a rollout path is the plain disk evidence")
        self.assertFalse(answer["threads"][0]["ephemeral"])
        report = self.request("/api/codex/report")[1]
        self.assertEqual(report["pool"]["live"], 1, report)

    def test_a_catalog_kind_aida_does_not_have_is_refused(self):
        self.create_row()
        code, answer = self.request("/api/codex/catalogs?kind=secrets&account_id=" + ROW)
        self.assertNotEqual(code, 200, answer)
        self.assertIn("one of skills", answer["error"])

    # -- the work area -----------------------------------------------------
    def test_files_are_read_only_under_the_authorised_folder(self):
        self.create_row()
        # Both answers use the shapes measured from the installed CLI: a directory is
        # `{"entries": [{fileName, isFile, isDirectory}]}` and a file is `{"dataBase64": …}`.
        body = (self.project / "notes.txt").read_text()
        self.script({"answers": {
            "fs/readDirectory": {"entries": [{"fileName": "notes.txt", "isFile": True,
                                              "isDirectory": False},
                                             {"fileName": "src", "isFile": False, "isDirectory": True}]},
            "fs/readFile": {"dataBase64": base64.b64encode(body.encode()).decode()}}})
        code, answer = self.request("/api/codex/files?account_id=" + ROW + "&path=")
        self.assertEqual(code, 200, answer)
        self.assertEqual([entry["name"] for entry in answer["entries"]], ["notes.txt", "src"])
        self.assertEqual([entry["kind"] for entry in answer["entries"]], ["file", "directory"])

        code, answer = self.request("/api/codex/files?account_id=" + ROW + "&file=notes.txt")
        self.assertEqual(code, 200, answer)
        self.assertIn("Thursday", answer["text"])

    def test_a_file_outside_the_work_area_is_refused_before_any_call(self):
        self.create_row()
        home = self.script({})
        for escape in ("../vault.sqlite3", "../../etc/passwd", str(self.server.app_dir / "vault-key.local")):
            code, answer = self.request(f"/api/codex/files?account_id={ROW}&file={escape}")
            self.assertNotEqual(code, 200, (escape, answer))
            self.assertIn("outside this conversation's work area", answer["error"])
        self.assertEqual([row["method"] for row in self.seen()], [], "an escape must not reach the CLI")
        self.assertTrue(home.is_dir())

    def test_an_attachment_cannot_name_a_file_outside_the_folder(self):
        self.create_row()
        self.script({})
        secret = self.server.app_dir / "vault-key.local"
        secret.write_text("not-a-real-key")
        secret.chmod(0o600)
        self.addCleanup(secret.unlink, missing_ok=True)
        for escape in ("../vault-key.local", "../../..%s" % secret.relative_to(secret.parents[2])):
            code, answer = self.request("/api/codex/attachments",
                                        {"account_id": ROW, "thread_id": "thr-1", "path": escape})
            self.assertNotEqual(code, 200, (escape, answer))
            self.assertIn("outside this conversation's work area", answer["error"])
        code, answer = self.request("/api/codex/attachments",
                                    {"account_id": ROW, "thread_id": "thr-1", "path": "notes.txt"})
        self.assertEqual(code, 200, answer)

    def test_an_attachment_is_read_back_by_the_thread_that_received_it(self):
        self.create_row()
        self.script({"answers": {"thread/attachment/add": {"ok": True}}})
        code, answer = self.request("/api/codex/attachments",
                                    {"account_id": ROW, "thread_id": "thr-1", "path": "notes.txt"})
        self.assertEqual(code, 200, answer)
        code, listed = self.request(f"/api/codex/attachments?account_id={ROW}&thread_id=thr-1")
        self.assertEqual(code, 200, listed)
        self.assertEqual([row["name"] for row in listed["attachments"]], ["notes.txt"],
                         "the rail reads the same registry the control wrote")
        self.assertEqual(listed["attachments"][0]["kind"], "localFile")
        # Another thread in the same home was never handed the file, so it reports none rather than
        # borrowing a name from a conversation that is not its own.
        _, other = self.request(f"/api/codex/attachments?account_id={ROW}&thread_id=thr-2")
        self.assertEqual(other["attachments"], [])
        self.assertEqual(len([row for row in self.seen()
                              if row["method"] == "thread/attachment/add"]), 1)

    def test_an_attachment_the_child_rejected_never_appears_in_the_list(self):
        self.create_row()
        self.script({})
        # A name inside the folder that is not a file passes containment but fails the read, so the
        # registry must stay empty: a control that lists a file as shared when the child refused it
        # would tell the user the responder can see something it cannot.
        code, answer = self.request("/api/codex/attachments",
                                    {"account_id": ROW, "thread_id": "thr-1", "path": "src"})
        self.assertNotEqual(code, 200, answer)
        self.assertIn("not a file AIDA can read", answer["error"])
        _, listed = self.request(f"/api/codex/attachments?account_id={ROW}&thread_id=thr-1")
        self.assertEqual(listed["attachments"], [])

    def test_with_no_folder_authorised_the_work_area_says_so(self):
        self.create_row()
        # An empty folder is refused by the permissions route on purpose, so the authorised area is
        # withdrawn the way a quitting app does: by the record itself, not by a client POST.
        self.server.tools_permissions.selected_folder = ""
        answer = self.request("/api/codex/files?account_id=" + ROW)[1]
        self.assertEqual(answer["entries"], [])
        self.assertIn("No coding folder is authorised", answer["notice"])
        code, answer = self.request("/api/codex/attachments", {"account_id": ROW, "thread_id": "t",
                                                                "path": "notes.txt"})
        self.assertEqual(code, 200, answer)
        self.assertIn("nothing was attached", answer["notice"])

    # -- turns, steering, goals -------------------------------------------
    def test_steering_a_thread_that_is_not_running_is_a_notice_not_a_crash(self):
        self.create_row()
        for action, sentence in (("steer", "no turn to steer"), ("interrupt", "no turn to stop")):
            code, answer = self.request("/api/codex/turn", {"account_id": ROW, "thread_id": "thr-none",
                                                            "action": action, "text": "later"})
            self.assertEqual(code, 200, (action, answer))
            self.assertFalse(answer["ok"], answer)
            # Each control says what it tried to do, so a refused steer is not mistaken for a refused stop.
            self.assertIn(sentence, answer["notice"].lower(), answer)

    def test_a_goal_read_answers_with_what_the_cli_said(self):
        self.create_row()
        # Measured shape: the goal is one object under `goal`, so the route names it rather than
        # leaving an interface to guess which row of a list holds it.
        self.script({"answers": {"thread/goal/get": {"goal": {"objective": "Ship the fixture",
                                                              "tokenBudget": 50000}}}})
        code, answer = self.request("/api/codex/goal", {"action": "get", "account_id": ROW,
                                                        "thread_id": "thr-1"})
        self.assertEqual(code, 200, answer)
        self.assertEqual(answer["method"], "thread/goal/get", answer)
        self.assertEqual(answer["goal"], {"objective": "Ship the fixture", "tokenBudget": 50000}, answer)

    def test_a_read_of_a_method_that_answers_one_object_keeps_its_fields(self):
        self.create_row()
        # An empty answer must read as no goal, not as a row invented from the envelope.
        self.script({"answers": {"thread/goal/get": {}}})
        answer = self.request("/api/codex/goal", {"action": "get", "account_id": ROW,
                                                  "thread_id": "thr-1"})[1]
        self.assertEqual(answer["goal"], {}, answer)
        self.script({"answers": {"thread/list": {"data": []}}})
        self.assertEqual(self.request("/api/codex/threads?account_id=" + ROW)[1]["threads"], [])

    def test_a_thread_item_list_unwraps_the_items_the_cli_nests(self):
        self.create_row()
        # Measured shape: `thread/items/list` answers `{"data": [{"turnId": …, "item": {…}}]}`, and a
        # message item holds its prose in `content: [{type:"text", text:…}]`. Reading the wrapper
        # showed a list of blank rows, so the inner item is what the transcript gets.
        self.script({"answers": {"thread/items/list": {"data": [
            {"turnId": "turn-1", "item": {"id": "i-1", "type": "agentMessage",
                                          "content": [{"type": "text", "text": "Deploy Thursday."}]}},
            {"turnId": "turn-1", "item": {"id": "i-2", "type": "commandExecution", "command": ["pytest"],
                                          "status": "completed", "exitCode": 0,
                                          "aggregatedOutput": "5 passed"}},
            {"turnId": "turn-2", "item": {"id": "i-3", "type": "fileChange",
                                          "changes": [{"path": "rail.tsx"}],
                                          "unifiedDiff": "--- a/rail.tsx\n+++ b/rail.tsx\n-boot\n+load"}}]}}})
        code, answer = self.request("/api/codex/threads", {"action": "items", "account_id": ROW,
                                                           "thread_id": "thr-1"})
        self.assertEqual(code, 200, answer)
        rows = answer["items"]
        self.assertEqual([row["kind"] for row in rows], ["agentMessage", "commandExecution", "fileChange"])
        self.assertEqual([row["turn_id"] for row in rows], ["turn-1", "turn-1", "turn-2"])
        self.assertIn("Deploy Thursday.", rows[0]["detail"], "a message item is not an empty row")
        self.assertEqual(rows[1]["tool"], "Run a command")
        self.assertIn("5 passed", rows[1]["output"])
        # The step row's `status` is the coarse done/failed the renderer styles, so the CLI's own
        # state and exit code belong to the detail line instead of being flattened into it.
        self.assertEqual(rows[1]["status"], "done")
        self.assertIn("completed · exit 0", rows[1]["detail"])
        self.assertIn("rail.tsx", rows[2]["detail"])
        self.assertIn("+load", rows[2]["diff"])

    def test_an_unknown_action_on_each_route_is_refused(self):
        self.create_row()
        cases = [("/api/codex/accounts", {"action": "impersonate", "account_id": ROW}),
                 ("/api/codex/threads", {"action": "erase", "account_id": ROW, "thread_id": "thr-1"}),
                 ("/api/codex/goal", {"action": "promise", "account_id": ROW, "thread_id": "thr-1"}),
                 ("/api/codex/turn", {"action": "restart", "account_id": ROW, "thread_id": "thr-1"}),
                 ("/api/codex/sections", {"action": "shuffle", "account_id": ROW})]
        for route, payload in cases:
            code, answer = self.request(route, payload)
            self.assertNotEqual(code, 200, (route, answer))
            self.assertTrue(answer.get("error"), (route, answer))

    def test_an_unknown_codex_route_is_not_answered(self):
        self.create_row()
        code, answer = self.request("/api/codex/nowhere")
        self.assertNotEqual(code, 200, answer)

    def test_codex_uses_shared_window_without_a_coding_folder_over_http(self):
        from dataclasses import replace
        from backend import agent_service
        self.create_row()
        self.sign_in_row()
        agent_service.report_screen("awake")
        self.addCleanup(agent_service.report_screen, None)
        # This replaces only the disposable test provider. Every subprocess is the scripted CLI.
        provider = self.server.inference.provider_for("codex")
        provider.config = replace(provider.config, binary=str(self.binary), model="gpt-5-codex")
        self.script({"answers": {"thread/start": {"thread": {"id": "thr-native-http"}},
                                 "turn/start": {"turnId": "turn-native-http"}},
                     "after": {"turn/start": [
                         {"delay": .35, "kind": "request", "id": 901, "method": "item/tool/call",
                          "params": {"threadId": "thr-native-http", "turnId": "turn-native-http",
                                     "callId": "http-inspect", "tool": "computer_inspect", "arguments": {}}}]}})
        self.assertEqual(self.request("/api/settings/models", {"provider": "codex", "model": "gpt-5-codex"})[0], 200)
        self.assertEqual(self.request("/api/tools/permissions", {"tools_enabled": True, "selected_folder": None,
                                                                "computer_use": True})[0], 200)

        def native(route, body):
            body={"workspace_generation":self.generation,**body}
            request=Request(self.url+route,data=json.dumps(body).encode(),headers={
                "Content-Type":"application/json","X-AIDA-Desktop":DESKTOP_TOKEN,"Origin":self.url})
            with self.browser.open(request,timeout=10) as response:
                return json.load(response)

        native("/api/agent/targets", {"computer":"window-http-fixture","browser":None})
        code, started = self.request("/api/agent/run", {"prompt":"Read the shared fictional window.",
            "use_tools":True,"native_targets":{"computer":"window-http-fixture"},"codex":{"account_id":ROW}})
        self.assertEqual(code,200,started)
        run_id=started["run_id"]
        deadline=time.monotonic()+10
        pending=None
        while time.monotonic()<deadline:
            rows=self.request("/api/agent/runs")[1]["runs"]
            row=next(item for item in rows if item["run_id"]==run_id)
            if row.get("pending_approval"):
                pending=row["pending_approval"];break
            time.sleep(.03)
        self.assertIsNotNone(pending,rows)
        self.assertEqual(pending["tool"],"computer_inspect")
        self.assertTrue(self.request("/api/agent/approval", {"run_id":run_id,
            "approval_id":pending["approval_id"],"approved":True})[1]["resolved"])
        operation=None
        while time.monotonic()<deadline:
            operation=native("/api/agent/native",{"action":"take","run_id":run_id})["operation"]
            if operation: break
            time.sleep(.03)
        self.assertIsNotNone(operation)
        self.assertEqual(operation["target_id"],"window-http-fixture")
        self.assertTrue(native("/api/agent/native",{"action":"complete","run_id":run_id,
            "operation_id":operation["operation_id"],"result":{"ok":True,"controls":1,"text":"c1_1 Button Fictional",
                "control_labels":[{"ref":"c1_1","label":"Button Fictional"}]}})["completed"])
        response=None
        while time.monotonic()<deadline:
            response=next((row for row in self.seen() if row.get("answered")==901),None)
            if response: break
            time.sleep(.03)
        self.assertTrue(response["result"]["success"],response)
        params=next(row["params"] for row in self.seen() if row.get("method")=="thread/start")
        self.assertEqual(params["sandbox"],"read-only")
        self.assertEqual(params["cwd"],str(self.server.app_dir/"desktop-workspace"))
        self.assertEqual({row["name"] for row in params["dynamicTools"]},
                         {"computer_inspect","computer_press","computer_write"})
        self.assertNotIn("control_labels",response["result"]["contentItems"][0]["text"])
        self.server.agent.stop(run_id)

    # -- what a child is allowed to see ------------------------------------
    def test_every_spawn_names_an_aida_home_and_never_the_users_one(self):
        self.create_row()
        self.script({"answers": {"model/list": {"models": []}, "thread/list": {"threads": []}}})
        self.request("/api/codex/models?account_id=" + ROW)
        self.request("/api/codex/threads?account_id=" + ROW)
        deadline = time.monotonic() + 10
        seen = self.seen()
        while time.monotonic() < deadline and not any(row["method"] == "initialize" for row in seen):
            time.sleep(0.05)
            seen = self.seen()
        self.assertTrue(any(row["method"] == "initialize" for row in seen), seen)
        foreign = str(Path.home() / ".codex")
        self.assertNotIn(foreign, json.dumps(seen))
        for row in seen:
            self.assertNotIn("auth.json", json.dumps(row))


if __name__ == "__main__":
    unittest.main()
