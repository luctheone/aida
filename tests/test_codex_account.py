"""AIDA's plan meter, proved against a fake Codex CLI inside an AIDA-owned home.

The module spawns `codex app-server` and asks it two read-only JSON-RPC questions. Since 4 December
the spawn takes an explicit home and refuses to run in `~/.codex` at all, so the cases here are split
in two: what a row home reports, and the three ways an absent or foreign home is turned away without
a child ever starting. Nothing here touches the operator's plan, credentials or allowance.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend import codex_account  # noqa: E402
from backend.codex_account import (MAC_LOGIN_CLOSED_NOTICE, NO_ROW_NOTICE, CodexAccount,  # noqa: E402
                                   describe_window, usage_stop)
from backend.codex_home import HomeError, save_rows  # noqa: E402
from backend.server import AidaServer  # noqa: E402

RESET = int(time.time()) + 7200
ACCOUNT_ANSWER = {
    "account": {"type": "chatgpt", "email": "fixture@example.test", "planType": "plus",
                "workspaceName": None, "accessToken": "SECRET-NEVER-COPIED-BY-AIDA"},
    "userId": "user-UW9UpqecLyAlWhN1sdgyFIXT", "requiresOpenaiAuth": True,
}
LIMITS_ANSWER = {
    "ordinaryUsageAllowed": True,
    "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 45, "windowDurationMins": 300, "resetsAt": RESET},
                   "secondary": {"usedPercent": 7, "windowDurationMins": 10080, "resetsAt": RESET + 604800},
                   "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
                   "spendControlReached": False, "planType": "plus", "rateLimitReachedType": None},
    "rateLimitResetCredits": {"availableCount": 1, "credits": [
        {"id": "rc-fixture", "status": "available", "title": "Full reset (Weekly + 5 hr)"}]},
}

FAKE_BINARY = '''#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path

here = Path(__file__).resolve().parent
args = sys.argv[1:]
with (here / "calls.jsonl").open("a") as handle:
    handle.write(json.dumps([args, os.environ.get("CODEX_HOME", "")]) + "\\n")
mode = (here / "mode.txt").read_text().strip() if (here / "mode.txt").exists() else "ok"
account = json.loads((here / "account.json").read_text())
limits = json.loads((here / "limits.json").read_text())

if args[:1] != ["app-server"]:
    raise SystemExit(9)
if mode == "silent":
    time.sleep(60)
    raise SystemExit(0)

# A real `codex app-server` leaves a plaintext diagnostic log in the home it runs in, and the measured
# analytics/otel switches do not stop it. The fixture reproduces that only on request, and only inside
# the test tree, so the pruning rule can be proved on a home AIDA owns.
declared = Path(os.environ.get("CODEX_HOME", "")).resolve() if os.environ.get("CODEX_HOME") else None
if declared is not None and (here / "trail.txt").exists() and str(declared).startswith(str(here)):
    declared.mkdir(parents=True, exist_ok=True)
    (declared / "logs_2.sqlite").write_text("plaintext trail")
    (declared / "logs_2.sqlite-wal").write_text("plaintext trail")


def emit(payload):
    print(json.dumps(payload), flush=True)


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    message = json.loads(line)
    method, ident = message.get("method"), message.get("id")
    if ident is None:
        continue
    if method == "initialize":
        emit({"jsonrpc": "2.0", "id": ident, "result": {"userAgent": "fixture", "codexHome": str(here)}})
    elif method == "account/read":
        if mode == "error":
            emit({"jsonrpc": "2.0", "id": ident, "error": {"message": "account/read is not available offline"}})
        else:
            emit({"jsonrpc": "2.0", "id": ident, "result": account})
    elif method == "account/rateLimits/read":
        emit({"jsonrpc": "2.0", "id": ident, "result": limits})
'''


class AccountProbeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.binary = self.root / "codex"
        self.binary.write_text(FAKE_BINARY)
        self.binary.chmod(self.binary.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP)
        (self.root / "account.json").write_text(json.dumps(ACCOUNT_ANSWER))
        (self.root / "limits.json").write_text(json.dumps(LIMITS_ANSWER))
        self.home = self.root / "row-home"
        self.home.mkdir()
        self.account = CodexAccount(str(self.binary))

    def tearDown(self):
        self.tmp.cleanup()

    def probe(self, *, home=None, account_id="row-a", refresh=True):
        return self.account.snapshot(refresh=refresh, home=str(self.home if home is None else home),
                                     account_id=account_id)

    def calls(self):
        path = self.root / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def mode(self, value):
        (self.root / "mode.txt").write_text(value)

    def test_the_plan_card_and_meter_are_the_cli_answers(self):
        state = self.probe()
        self.assertTrue(state["available"])
        self.assertTrue(state["signed_in"])
        self.assertEqual(state["account"]["label"], "Plus")
        self.assertEqual(state["account"]["email"], "fixture@example.test")
        self.assertEqual(state["account"]["account_title"], "Personal account")
        self.assertEqual(state["account"]["user_id_tail"], "gyFIXT")
        windows = state["limits"]["windows"]
        self.assertEqual([row["kind"] for row in windows], ["five_hour", "weekly"])
        self.assertEqual([row["remaining"] for row in windows], [55, 93])
        self.assertEqual(state["reset_credits"]["available"], 1)
        self.assertEqual(self.calls()[0][0], ["app-server"])

    def test_the_child_is_pointed_at_the_row_home_and_nowhere_else(self):
        self.probe()
        # Both levers: the environment the CLI reads and the directory it starts in.
        self.assertEqual(self.calls()[0][1], str(self.home))
        self.assertEqual(self.account._env(str(self.home))["CODEX_HOME"], str(self.home))

    def test_a_credential_field_in_the_answer_never_reaches_AIDA(self):
        state = self.probe()
        self.assertNotIn("SECRET-NEVER-COPIED-BY-AIDA", json.dumps(state))
        # The projection keeps its own keys and nothing else from the child's payload.
        self.assertEqual(set(state["account"]), {"kind", "email", "plan", "label", "account_title", "user_id_tail"})
        # And no path travels in an account payload, so a home directory name stays local.
        self.assertNotIn(str(self.root), json.dumps(state))

    def test_the_module_touches_the_account_only_through_one_read_only_command(self):
        import inspect
        import re as expressions

        source = inspect.getsource(codex_account)
        for named in ("auth.json", "auth.toml", "cookies", "keychain", ".read_bytes", "find-generic-password"):
            self.assertNotIn(named, source)
        # One command, spawned once, and it starts inside the home it was handed rather than wherever
        # the parent happened to be.
        self.assertEqual(expressions.findall(r'\[binary, "([a-z-]+)"\]', source), ["app-server"])
        self.assertEqual(expressions.findall(r"cwd=([A-Za-z_.]+)", source), ["directory"])
        self.assertEqual(source.count("subprocess.Popen("), 1)

    # -- the isolation gate ------------------------------------------------

    def test_no_row_means_no_meter_and_no_child(self):
        state = self.account.snapshot(refresh=True, home="", account_id="")
        self.assertFalse(state["available"])
        self.assertEqual(state["notice"], NO_ROW_NOTICE)
        self.assertIsNone(state["limits"])
        self.assertEqual(self.calls(), [], "a refusal must not spawn a CLI")

    def test_the_mac_login_home_is_closed_even_though_it_exists(self):
        # The whole point of requirement 1, stated in code rather than convention: the login this Mac
        # already holds is not read, not littered in, and not shown as AIDA's plan.
        real = Path.home() / ".codex"
        self.assertTrue(real.is_dir(), "this Mac really does hold a Codex login")
        before = self.fingerprint(real)
        state = self.account.snapshot(refresh=True, home=str(real))
        self.assertFalse(state["available"])
        self.assertEqual(state["notice"], MAC_LOGIN_CLOSED_NOTICE)
        self.assertIsNone(state["limits"])
        self.assertEqual(self.calls(), [])
        # Nothing was written there either, which is the half a refusal-only test would miss. Only a
        # count and a newest mtime are compared, so no name inside the operator's home enters a test log.
        self.assertEqual(self.fingerprint(real), before)

    @staticmethod
    def fingerprint(directory: Path) -> tuple[int, int]:
        rows = [row.lstat() for row in directory.iterdir()]
        return len(rows), max((row.st_mtime_ns for row in rows), default=0)

    def test_a_symlinked_route_into_the_mac_login_is_still_closed(self):
        alias = self.root / "alias"
        alias.symlink_to(Path.home() / ".codex")
        self.assertEqual(self.account.snapshot(refresh=True, home=str(alias))["notice"], MAC_LOGIN_CLOSED_NOTICE)
        self.assertEqual(self.calls(), [])

    def test_a_row_with_no_home_yet_is_named_as_such(self):
        state = self.account.snapshot(refresh=True, home=str(self.root / "never-made"))
        self.assertFalse(state["available"])
        self.assertIn("no AIDA home yet", state["notice"])
        self.assertEqual(self.calls(), [])

    def test_a_cached_bar_for_one_row_never_paints_another(self):
        self.probe(home=self.home)
        other = self.root / "second-row"
        other.mkdir()
        self.assertFalse(self.account.cached(home=str(other), account_id="row-b")["available"])
        self.assertTrue(self.account.cached(home=str(self.home), account_id="row-a")["available"])

    # -- what a row home reports -------------------------------------------

    def test_a_probe_prunes_the_plaintext_trail_in_a_home_AIDA_owns(self):
        (self.root / "trail.txt").write_text("1")
        state = self.probe()
        self.assertTrue(state["available"])
        self.assertEqual(state["home_kind"], "row")
        self.assertEqual(state["account_id"], "row-a")
        self.assertTrue(state["home_changed"])
        self.assertGreaterEqual(state["trail_pruned"], 1)
        self.assertEqual(state["trail_left"], [])
        self.assertEqual(list(self.home.glob("logs_2.sqlite*")), [])

    def test_a_probe_that_wrote_nothing_says_so(self):
        state = self.probe()
        self.assertEqual(state["trail_left"], [])
        self.assertEqual(state["trail_pruned"], 0)
        self.assertEqual(state["home_changed"], False)

    def test_a_probe_that_never_started_carries_the_same_shape(self):
        missing = CodexAccount(str(self.root / "not-codex"))
        with patch.object(codex_account.shutil, "which", lambda *_: None):
            state = missing.snapshot(refresh=True, home=str(self.home))
        self.assertEqual(state["home_kind"], "")
        self.assertEqual(state["trail_left"], [])
        self.assertIsNone(state["home_changed"])

    def test_a_silent_child_is_reported_as_unavailable_not_as_a_full_bar(self):
        self.mode("silent")
        started = time.monotonic()
        with patch.object(codex_account, "HANDSHAKE_SECONDS", 1.0):
            state = self.probe()
        self.assertLess(time.monotonic() - started, 12.0)
        self.assertFalse(state["available"])
        self.assertEqual(state["limits"], None)
        self.assertTrue(state["notice"])

    def test_an_error_from_the_CLI_becomes_one_safe_sentence(self):
        self.mode("error")
        state = self.probe()
        self.assertFalse(state["available"])
        self.assertIn("not available offline", state["notice"])
        self.assertNotIn(str(self.root), state["notice"])

    def test_a_signed_out_row_says_so_rather_than_showing_an_empty_meter(self):
        (self.root / "account.json").write_text(json.dumps({"account": None, "userId": None,
                                                            "requiresOpenaiAuth": False}))
        state = self.probe()
        self.assertTrue(state["available"])
        self.assertFalse(state["signed_in"])
        self.assertEqual(state["account"], None)
        self.assertEqual(state["notice"], "Not signed in to a ChatGPT plan")

    def test_a_missing_CLI_is_named_and_nothing_is_invented(self):
        missing = CodexAccount(str(self.root / "not-codex"))
        with patch.object(codex_account.shutil, "which", lambda *_: None):
            state = missing.snapshot(refresh=True, home=str(self.home))
        self.assertFalse(state["available"])
        self.assertIn("not installed", state["notice"])

    def test_the_child_gets_a_declared_environment(self):
        self.probe()
        keys = set(self.account._env(str(self.home)))
        self.assertEqual(keys, {"PATH", "HOME", "USER", "LANG", "TERM", "CODEX_HOME"})


class WindowCopyTests(unittest.TestCase):
    def test_windows_are_named_and_counteddown_the_way_the_app_words_them(self):
        # Offsets sit 30 s inside their minute/hour so the countdown floor cannot land on a boundary and
        # disagree with the assertion a second later.
        five = describe_window({"kind": "five_hour", "minutes": 300, "used": 45, "remaining": 55,
                                "resets_at": int(time.time()) + 8_430})
        self.assertEqual(five["label"], "5-hour limit")
        self.assertEqual(five["resets_in"], "Resets in 2h 20m")
        weekly = describe_window({"kind": "weekly", "minutes": 10080, "used": 7, "remaining": 93,
                                  "resets_at": int(time.time()) + 586_830})
        self.assertEqual([weekly["label"], weekly["resets_in"]], ["Weekly limit", "Resets in 6d 19h"])
        soon = describe_window({"kind": "five_hour", "minutes": 300, "used": 99, "remaining": 1,
                                "resets_at": int(time.time()) + 40})
        self.assertEqual(soon["resets_in"], "Resets now")
        self.assertEqual(describe_window({"minutes": 60, "remaining": 50})["label"], "1-hour limit")


class UsageStopTests(unittest.TestCase):
    """What the meter can say about a turn that produced no answer — and what it must not claim."""

    def test_a_meter_with_room_or_no_meter_at_all_says_nothing(self):
        for rates in ({}, None, "junk", [], {"rateLimits": {}}, LIMITS_ANSWER):
            self.assertEqual(usage_stop(rates), "", "an unread meter is not evidence of usage")

    def test_a_reached_window_is_named_with_the_time_it_returns(self):
        spent = {"rateLimits": {
            "primary": {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": int(time.time()) + 8_430},
            "secondary": {"usedPercent": 40, "windowDurationMins": 10080, "resetsAt": int(time.time()) + 586_830},
            "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
            "spendControlReached": False, "rateLimitReachedType": "primary"}}
        said = usage_stop(spent)
        self.assertTrue(said.startswith("Codex cannot answer: this plan is out of usage."), said)
        self.assertIn("Your 5-hour limit is spent (100% used)", said)
        self.assertIn("resets in 2h 20m", said)
        self.assertNotIn("Weekly", said, "the window that is not full must not be blamed")

    def test_a_reached_type_with_no_window_stops_at_what_the_meter_actually_said(self):
        # Without a window there is no reset time to promise, and inventing one is worse than saying less.
        said = usage_stop({"rateLimits": {"credits": {}, "rateLimitReachedType": "weekly"}})
        self.assertIn("The plan reports its usage limit is reached", said)
        self.assertNotIn("Resets", said)

    def test_a_spend_control_is_named_as_the_account_setting_it_is(self):
        said = usage_stop({"rateLimits": {"spendControlReached": True, "rateLimitReachedType": "primary",
                                          "credits": {"hasCredits": False, "unlimited": False}}})
        self.assertIn("spend control", said)
        self.assertNotIn("out of usage", said, "a spend cap is not the same problem as a spent window")

    def test_credits_present_keep_the_claim_narrow(self):
        # A reached window with credits left is the one case where usage may not be the whole story,
        # so the sentence has to say so instead of sending him to wait for a reset that is not needed.
        said = usage_stop({"rateLimits": {
            "primary": {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": int(time.time()) + 8_400},
            "credits": {"hasCredits": True, "unlimited": False, "balance": "12"},
            "rateLimitReachedType": "primary"}})
        self.assertIn("credits remain", said)

    def test_an_available_reset_credit_is_pointed_at_rather_than_left_hidden(self):
        for count, wording in ((1, "1 reset credit to"), (2, "2 reset credits to")):
            said = usage_stop({"rateLimits": {"primary": {"usedPercent": 100, "windowDurationMins": 300,
                                                          "resetsAt": int(time.time()) + 8_400},
                                              "rateLimitReachedType": "primary"},
                               "rateLimitResetCredits": {"availableCount": count, "credits": []}})
            self.assertIn(f"You have {wording} redeem in Models", said)



class AccountRouteTests(unittest.TestCase):
    """`/api/accounts` through a real harness whose rows have fictional homes and credentials.

    The resolution is the thing on trial: which home the meter is read from, and that an absent or
    unknown row stops with a sentence instead of falling back to the login this Mac holds.
    """

    ROW_A = "plan-a"
    ROW_B = "plan-b"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "frontend").mkdir()
        self.server = AidaServer(("127.0.0.1", 0), self.root / "fixture.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token="fixture-desktop-token")
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor())
        self.csrf = self.request("/api/status")[1]["csrf"]
        code, _ = self.request("/api/vault/create", {"passphrase": "Disposable fictional account fixture only"})
        self.assertEqual(code, 200)
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        # A real CodexAccount pointed at the fake CLI so the route's home resolution is on trial, not
        # only the projection. The harness stays the server's own, under this temp app_dir.
        self.binary = self.root / "codex"
        self.binary.write_text(FAKE_BINARY)
        self.binary.chmod(self.binary.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP)
        (self.root / "account.json").write_text(json.dumps(ACCOUNT_ANSWER))
        (self.root / "limits.json").write_text(json.dumps(LIMITS_ANSWER))
        self.server.codex_account = CodexAccount(str(self.binary))

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()
        self.tmp.cleanup()

    def sign_in(self, *accounts):
        """The state `sign_in()` leaves behind: a roster row, an AIDA home, a private credential."""
        for account in accounts:
            home = self.server.codex.homes.ensure(account)
            home.auth_path.write_text('{"tokens": {"fake": "fictional"}}')
            home.auth_path.chmod(0o600)
        save_rows(self.server.codex.roster_path, [
            {"account_id": account, "label": account.upper(), "created_at": "", "workspace": str(self.root)}
            for account in accounts])

    def request(self, route, payload=None, *, method=None):
        body = json.dumps(payload).encode() if payload is not None else None
        request = Request(self.url + route, data=body, method=method or ("POST" if body else "GET"),
                          headers={"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", ""),
                                  "Origin": self.url})
        try:
            with self.browser.open(request, timeout=25) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def calls(self):
        path = self.root / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def last_home(self):
        return self.calls()[-1][1]

    def test_the_sheet_gets_the_row_account_the_meter_and_this_Macs_ledger(self):
        self.sign_in(self.ROW_A)
        code, body = self.request("/api/accounts")
        self.assertEqual(code, 200)
        self.assertEqual(body["account"]["account"]["email"], "fixture@example.test")
        self.assertEqual([body["account"]["home_kind"], body["account"]["account_id"]], ["row", self.ROW_A])
        window = body["account"]["limits"]["windows"][0]
        self.assertEqual([window["label"], window["remaining"]], ["5-hour limit", 55])
        self.assertTrue(window["resets_in"].startswith("Resets in"))
        # Counts only: the ledger summary carries numbers, and the route adds no text of its own.
        self.assertIn("rows_total", body["local"])
        self.assertEqual(body["workspace_generation"], self.generation)
        self.assertEqual(self.last_home(), str(self.server.codex.homes.path_for(self.ROW_A)))

    def test_the_meter_follows_the_named_row(self):
        self.sign_in(self.ROW_A, self.ROW_B)
        refresh = {"workspace_generation": self.generation, "action": "refresh"}
        self.request("/api/accounts", {**refresh, "account_id": self.ROW_B})
        # Naming a row must not fall back to the roster's first one.
        self.assertEqual(self.last_home(), str(self.server.codex.homes.path_for(self.ROW_B)))
        self.request("/api/accounts", refresh)
        self.assertEqual(self.last_home(), str(self.server.codex.homes.path_for(self.ROW_A)))

    def test_an_unknown_row_is_named_rather_than_reading_another_row(self):
        # A row with no home is a sentence on the sheet, not a 500 and not somebody else's meter.
        self.sign_in(self.ROW_A)
        code, body = self.request("/api/accounts", {"action": "refresh", "account_id": "row-zzz",
                                                    "workspace_generation": self.generation})
        self.assertEqual(code, 200)
        self.assertFalse(body["account"]["available"])
        self.assertTrue(body["account"]["notice"])
        self.assertEqual(body["account"]["home_kind"], "", "a refusal names no home")
        self.assertEqual(len(self.calls()), 0, "a refusal must not spawn a CLI")

    def test_no_signed_row_means_no_meter_and_no_child(self):
        self.assertEqual(len(self.calls()), 0)
        code, body = self.request("/api/accounts")
        self.assertEqual(code, 200)
        self.assertFalse(body["account"]["available"])
        self.assertIn("no Codex account of its own", body["account"]["notice"])
        self.assertEqual(self.calls(), [])

    def test_a_row_home_the_mac_login_is_never_probed_even_when_asked_directly(self):
        # A hand-made request naming `~/.codex` cannot buy the meter back: the route resolves homes
        # from the roster, and the probe refuses any home it did not create.
        code, body = self.request("/api/accounts", {"action": "refresh", "account_id": str(Path.home()),
                                                    "workspace_generation": self.generation})
        self.assertEqual(code, 200)
        self.assertFalse(body["account"]["available"])
        self.assertEqual(self.calls(), [])

    def test_a_refresh_probes_the_row_again(self):
        self.sign_in(self.ROW_A)
        self.request("/api/accounts")
        self.request("/api/accounts", {"action": "refresh", "workspace_generation": self.generation})
        self.assertEqual(len(self.calls()), 2, "the first read then a fresh probe")

    def test_the_meter_never_signs_this_Mac_in_or_out(self):
        # Requirement 1: AIDA does not sign anyone in, sign him out or run the old one-login switch.
        # The row a turn is billed to signs into its own home through /api/codex/accounts, so no
        # confirmation word can buy these actions back on the read-only account sheet.
        self.sign_in(self.ROW_A)
        for action, confirm in (("login", ""), ("logout", "log out"), ("switch", "switch accounts"),
                                ("switch", "")):
            payload = {"action": action, "workspace_generation": self.generation}
            if confirm:
                payload["confirm"] = confirm
            code, body = self.request("/api/accounts", payload)
            self.assertEqual(code, 400, action)
            self.assertIn(MAC_LOGIN_CLOSED_NOTICE, body.get("error", ""), action)
        self.assertEqual(self.calls(), [], "a refused verb must not spawn anything")

    def test_another_window_cannot_drive_the_account_sheet(self):
        self.sign_in(self.ROW_A)
        code, body = self.request("/api/accounts", {"action": "refresh", "workspace_generation": "other-session"})
        self.assertEqual((code, body.get("code")), (409, "WORKSPACE_CHANGED"))

    def test_only_known_actions_are_accepted(self):
        code, body = self.request("/api/accounts", {"action": "delete-everything",
                                                    "workspace_generation": self.generation})
        self.assertEqual((code, body.get("error")), (400, "Unknown account action"))

    def test_the_report_is_never_written_to_the_vault_or_the_ledger(self):
        # An email address is account metadata, not a memory: reading the sheet must not create
        # either a thread or a ledger row, because both outlive the window that asked.
        self.sign_in(self.ROW_A)
        self.request("/api/accounts")
        self.request("/api/accounts", {"action": "refresh", "workspace_generation": self.generation})
        self.assertEqual(self.server.agent.list(), [])
        ledger = self.server.app_dir / "model-usage.jsonl"
        self.assertFalse(ledger.exists() and "fixture@example.test" in ledger.read_text())
        # Nor does the row home gain a memory of the read beyond the CLI's own litter, which is pruned.
        home = self.server.codex.homes.path_for(self.ROW_A)
        self.assertEqual(list(Path(home).glob("logs_2.sqlite*")), [])


if __name__ == "__main__":
    unittest.main()
