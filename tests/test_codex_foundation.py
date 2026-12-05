"""The Codex harness foundation: home isolation, JSON-RPC correlation, Seatbelt shell.

Nothing here talks to the user's plan, spawns the real CLI or opens a credential. The homes live
in a temp data directory whose `HOME` is redirected there, so `~/.codex` cannot be reached even
by accident; the peer is driven with in-memory OS pipes; and the sandbox cases only generate and
stat profile text — they never execute `sandbox-exec`.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.dont_write_bytecode = True

from backend import codex_home as ch  # noqa: E402
from backend import codex_rpc as rpc  # noqa: E402
from backend import codex_sandbox as cs  # noqa: E402

SECRET_KEYS = ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CODEX_API_KEY", "https_proxy", "HTTP_PROXY")


def frame(payload: dict) -> str:
    return json.dumps(payload) + "\n"


class HomesTestCase(unittest.TestCase):
    """Every case shares the same guard: the fake HOME makes ~/.codex unreachable."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home_dir = self.root / "fakehome"
        self.home_dir.mkdir()
        self.data = self.root / "data"
        self.patcher = patch.dict(os.environ, {"HOME": str(self.home_dir), "USER": "fixture"})
        self.patcher.start()
        self.homes = ch.CodexHomes(self.data, vendor_url="http://127.0.0.1:9/v1", model="gpt-fixture")

    def tearDown(self) -> None:
        self.patcher.stop()
        for entry in self.root.iterdir():
            shutil.rmtree(entry, ignore_errors=True) if entry.is_dir() else entry.unlink(missing_ok=True)
        self.tmp.cleanup()

    def foreign_codex(self) -> Path:
        return self.home_dir / ".codex"


class CodexHomesTests(HomesTestCase):
    def test_env_pins_codex_home_and_carries_no_provider_keys_or_proxies(self) -> None:
        home = self.homes.ensure("row-a", label="Row A")
        env = home.env()
        self.assertEqual(env["CODEX_HOME"], str(home.path))
        self.assertEqual(env["PATH"], ch.CHILD_PATH)
        for name in SECRET_KEYS:
            self.assertNotIn(name, env)
        self.assertNotIn("CODEX_HOME", {k for k in env if k != "CODEX_HOME"})
        # A stray provider key in AIDA's own environment must not leak into the child either.
        with patch.dict(os.environ, {"OPENAI_API_KEY": "SECRET-NEVER-PASSED"}):
            self.assertNotIn("OPENAI_API_KEY", home.env())

    def test_require_on_a_never_created_account_names_the_fix_and_touches_nothing(self) -> None:
        with self.assertRaises(ch.HomeError) as refused:
            self.homes.require("never-made")
        self.assertIn("Sign it in from Models first", str(refused.exception))
        # The whole point of failing closed: no fallback to this Mac's own login appeared.
        self.assertFalse(self.foreign_codex().exists())
        self.assertFalse(self.homes.root.exists())

    def test_path_for_rejects_every_attempt_to_climb_out(self) -> None:
        for attempt in ("../escape", "..", "/etc", "UPPERCASE", "", "a", "x" * 33, "acct/../other"):
            with self.subTest(attempt=attempt):
                with self.assertRaises(ch.HomeError):
                    self.homes.path_for(attempt)
        for attempt in (None, 7, ["a"], True):
            with self.subTest(nonstring=repr(attempt)):
                with self.assertRaises(ch.HomeError):
                    self.homes.path_for(attempt)
        self.assertFalse((self.homes.root.parent / "escape").exists())

    def test_ensure_makes_private_modes_and_leaves_an_edited_config_alone(self) -> None:
        home = self.homes.ensure("row-b", label="Row B")
        self.assertEqual(home.directory_mode(), 0o700)
        self.assertEqual(home.config_path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(home.config_path.is_file())
        home.config_path.write_text("# the user edited this\n")
        again = self.homes.ensure("row-b", label="Row B")
        self.assertEqual(again.path, home.path)
        self.assertEqual(again.config_path.read_text(), "# the user edited this\n")
        self.assertEqual(again.directory_mode(), 0o700)
        self.assertTrue((again.path / "sessions").is_dir())

    def test_render_config_pins_responses_wire_and_the_user_reviewer(self) -> None:
        text = ch.render_config(vendor_url="http://127.0.0.1:9/v1", model="gpt-fixture")
        self.assertIn('wire_api = "responses"', text)
        self.assertNotIn('wire_api = "chat"', text)
        self.assertIn('approvals_reviewer = "user"', text)
        self.assertIn('base_url = "http://127.0.0.1:9/v1"', text)
        self.assertIn('model = "gpt-fixture"', text)
        # Without a vendor there is no provider block to mislead a future CLI default.
        self.assertNotIn("wire_api", ch.render_config())

    def test_has_credential_only_for_a_private_regular_file(self) -> None:
        home = self.homes.ensure("row-c")
        auth = home.auth_path
        self.assertFalse(home.has_credential())
        self.assertEqual(home.credential_mode(), "absent")
        real = self.root / "somewhere-else.json"
        real.write_text("{}")
        os.chmod(real, 0o600)
        auth.symlink_to(real)
        self.assertFalse(home.has_credential(), "a symlinked credential is not AIDA's to trust")
        auth.unlink()
        auth.write_text("{}")
        os.chmod(auth, 0o644)
        self.assertFalse(home.has_credential(), "group-readable is as good as absent")
        os.chmod(auth, 0o600)
        self.assertTrue(home.has_credential())
        self.assertEqual(home.credential_mode(), "0o600")
        self.assertFalse(self.foreign_codex().exists())

    def test_disk_report_lists_stores_rollouts_and_names_the_plaintext_databases(self) -> None:
        home = self.homes.ensure("row-d")
        for name, size in (("state_5.sqlite", 4096), ("thread_history_1.sqlite", 2048),
                           ("logs_2.sqlite", 1024), ("notes.txt", 16)):
            body = bytes(size)
            (home.path / name).write_bytes(body)
            os.chmod(home.path / name, 0o600)
        rollout_dir = home.path / "sessions" / "2026" / "12" / "03"
        rollout_dir.mkdir(parents=True)
        (rollout_dir / "rollout-1.jsonl").write_text('{"type":"session_meta"}\n')
        (rollout_dir / "rollout-2.jsonl").write_text('{"type":"response_item"}\n')
        (rollout_dir / "not-a-rollout.txt").write_text("ignored\n")
        report = home.disk_report()
        self.assertEqual(sorted(report["stores"]),
                         ["logs_2.sqlite", "state_5.sqlite", "thread_history_1.sqlite"])
        self.assertEqual(report["rollout_count"], 2)
        self.assertEqual(len(report["rollouts"]), 2)
        self.assertEqual(report["transcript_stores"], ["state_5.sqlite", "thread_history_1.sqlite"])
        self.assertGreaterEqual(report["bytes"], 4096 + 2048 + 1024)
        self.assertEqual(report["mode"], 0o700)
        self.assertFalse(self.foreign_codex().exists())

    def test_forget_takes_the_echoed_id_and_removes_only_that_directory(self) -> None:
        target = self.homes.ensure("row-e", label="Goes away")
        sibling = self.homes.ensure("row-f", label="Stays")
        with self.assertRaises(ch.HomeError) as refused:
            self.homes.forget("row-e", confirm="yes")
        self.assertIn("Type the account id", str(refused.exception))
        self.assertTrue(target.path.is_dir())
        outcome = self.homes.forget("row-e", confirm="row-e")
        self.assertTrue(outcome["removed"])
        self.assertFalse(target.path.exists())
        self.assertTrue(sibling.path.is_dir())
        # An unknown account reports the absence rather than deleting something else.
        missing = self.homes.forget("row-z", confirm="row-z")
        self.assertFalse(missing["removed"])
        self.assertTrue(sibling.path.is_dir())

    def test_rows_round_trips_and_never_persists_a_key(self) -> None:
        path = self.root / "accounts.json"
        rows = [
            {"account_id": "row-a", "label": "First", "api_key": "SECRET-NEVER-SAVED",
             "created_at": "2026-12-03", "workspace": "/tmp/w"},
            {"account_id": "row-a", "label": "Duplicate"},
            *[{"account_id": f"row-{i}"} for i in range(20)],
        ]
        ch.save_rows(path, rows)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["version"], 1)
        for secret in ("SECRET-NEVER-SAVED", "api_key"):
            self.assertNotIn(secret, path.read_text())
        loaded = ch.load_rows(path)
        self.assertEqual(len(loaded), 16)
        self.assertEqual([row["account_id"] for row in loaded].count("row-a"), 1)
        self.assertEqual(set(loaded[0]), {"account_id", "label", "created_at", "workspace"})
        self.assertEqual(loaded[0]["label"], "First")
        # Malformed rows inside the stored file are dropped on read, never promoted.
        path.write_text(json.dumps({"version": 1, "rows": [
            {"account_id": "row-a"}, "not a row", {"label": "No id at all"},
            {"account_id": "Bad ID"}, {"account_id": "row-b", "api_key": "SECRET-NEVER-SAVED"}]}))
        self.assertEqual([row["account_id"] for row in ch.load_rows(path)], ["row-a", "row-b"])
        # Malformed stores read as an empty roster instead of crashing an interface.
        self.assertEqual(ch.load_rows(self.root / "absent.json"), [])
        (self.root / "broken.json").write_text("{not json")
        self.assertEqual(ch.load_rows(self.root / "broken.json"), [])
        (self.root / "shape.json").write_text(json.dumps({"version": 1, "rows": "nope"}))
        self.assertEqual(ch.load_rows(self.root / "shape.json"), [])
        # A malformed row inside save_rows fails closed rather than writing a bad id.
        with self.assertRaises(ch.HomeError):
            ch.save_rows(self.root / "reject.json", [{"account_id": "NOPE"}])

    def test_save_rows_caps_the_store_at_sixteen_entries(self) -> None:
        # load_rows truncates to 16, so the writer is expected to hold the same line; it does not.
        path = self.root / "many.json"
        ch.save_rows(path, [{"account_id": f"row-{i}"} for i in range(20)])
        self.assertEqual(len(json.loads(path.read_text())["rows"]), 16)


class PeerTestCase(unittest.TestCase):
    """A peer wired to two OS pipes: one we feed inbound frames into, one we drain."""

    def setUp(self) -> None:
        self.in_read, self.in_write = os.pipe()
        self.out_read, self.out_write = os.pipe()
        self.events: list[tuple[str, dict, object]] = []
        self.peer = rpc.JsonRpcPeer(read=os.fdopen(self.in_read, "r"), write=os.fdopen(self.out_write, "w"),
                                    name="fixture", on_event=self.record, max_line=4096)
        self.feed = os.fdopen(self.in_write, "w")
        self.collected: list[str] = []
        self.peer.start()

    def tearDown(self) -> None:
        self.peer.close("teardown")
        for fd in (self.out_read,):
            try:
                os.close(fd)
            except OSError:
                pass
        for stream in (self.feed, self.peer._read, self.peer._write):
            try:
                stream.close()
            except OSError:
                pass

    def record(self, method: str, params: dict, reply) -> None:
        self.events.append((method, params, reply))

    def answer_after(self, delay: float, payload: dict) -> None:
        def run() -> None:
            time.sleep(delay)
            try:
                self.feed.write(frame(payload))
                self.feed.flush()
            except OSError:
                pass
        threading.Thread(target=run, daemon=True).start()

    def drain(self, wait: float = 0.6) -> list[dict]:
        os.set_blocking(self.out_read, False)
        time.sleep(wait)
        try:
            raw = os.read(self.out_read, 1 << 16)
        except (BlockingIOError, OSError):
            raw = b""
        return [json.loads(line) for line in raw.decode().splitlines() if line.strip()]

    def test_a_response_resolves_its_call_even_when_other_traffic_arrives_first(self) -> None:
        self.answer_after(0.05, {"jsonrpc": "2.0", "method": "turn/delta", "params": {"text": "hi"}})
        self.answer_after(0.10, {"jsonrpc": "2.0", "id": 99, "result": {"unrelated": True}})
        self.answer_after(0.25, {"jsonrpc": "2.0", "id": 1, "result": {"answered": True}})
        result = self.peer.call("turn/start", {"input": "x"}, timeout=3.0)
        self.assertEqual(result, {"answered": True})
        self.assertEqual([row[0] for row in self.events], ["turn/delta"])
        self.assertEqual(self.peer.diagnostics()["pending"], 0)

    def test_an_error_response_raises_with_the_child_code_and_message(self) -> None:
        self.answer_after(0.05, {"jsonrpc": "2.0", "id": 1,
                                 "error": {"code": -32601, "message": "no such method", "data": {"x": 1}}})
        with self.assertRaises(rpc.RpcError) as raised:
            self.peer.call("mystery/method", {}, timeout=3.0)
        self.assertEqual(raised.exception.code, -32601)
        self.assertIn("no such method", str(raised.exception))
        self.assertEqual(raised.exception.data, {"x": 1})

    def test_close_wakes_a_waiting_call_exactly_once_and_later_calls_refuse(self) -> None:
        outcomes: list[tuple[str, int]] = []
        notices: list[str] = []

        def parked() -> None:
            try:
                self.peer.call("approval/wait", {}, timeout=10.0)
                outcomes.append(("answered", 0))
            except rpc.RpcError as failure:
                # A close reports the loss as an RpcError carrying GONE, never a silent retry.
                outcomes.append((type(failure).__name__, failure.code))

        self.peer.on_closed = lambda notice: notices.append(notice)
        thread = threading.Thread(target=parked, daemon=True)
        thread.start()
        deadline = time.monotonic() + 2.0
        while self.peer.diagnostics()["pending"] == 0 and time.monotonic() < deadline:
            time.sleep(0.02)
        self.peer.close("child exited")
        thread.join(3.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(outcomes, [("RpcError", rpc.GONE)])
        self.assertEqual(notices, ["child exited"])
        self.peer.close("again")
        self.assertEqual(notices, ["child exited"], "the teardown notice fires once")
        with self.assertRaises(rpc.RpcClosed):
            self.peer.call("anything", {}, timeout=0.5)

    def test_a_timeout_names_the_method_and_leaves_the_peer_usable(self) -> None:
        with self.assertRaises(rpc.RpcError) as stuck:
            self.peer.call("turn/slow", {}, timeout=0.3)
        self.assertIn("turn/slow", str(stuck.exception))
        self.assertEqual(self.peer.diagnostics()["pending"], 0)
        self.answer_after(0.05, {"jsonrpc": "2.0", "id": 2, "result": {"ok": True}})
        self.assertEqual(self.peer.call("turn/fast", {}, timeout=3.0), {"ok": True})

    def test_an_inbound_request_gets_a_reply_callable_and_a_notification_none(self) -> None:
        self.feed.write(frame({"jsonrpc": "2.0", "id": 77, "method": "execCommandApproval",
                               "params": {"command": "ls"}}))
        self.feed.write(frame({"jsonrpc": "2.0", "method": "notification/only", "params": {"a": 1}}))
        self.feed.flush()
        deadline = time.monotonic() + 2.0
        while len(self.events) < 2 and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual([row[0] for row in self.events], ["execCommandApproval", "notification/only"])
        request_reply = self.events[0][2]
        self.assertTrue(callable(request_reply), "an inbound request must be answerable")
        request_reply(result={"decision": "allow"})
        self.assertIsNone(self.events[1][2], "a notification has nothing to reply to")
        sent = self.drain()
        self.assertIn({"jsonrpc": "2.0", "id": 77, "result": {"decision": "allow"}}, sent)

    def test_an_unparsable_line_is_recorded_and_the_reader_survives(self) -> None:
        self.feed.write("this is not json {{{\n")
        self.feed.write("[1,2,3]\n")
        self.feed.flush()
        self.answer_after(0.15, {"jsonrpc": "2.0", "id": 1, "result": {"still": "alive"}})
        self.assertEqual(self.peer.call("after/garbage", {}, timeout=3.0), {"still": "alive"})
        methods = [row["method"] for row in self.peer.recent]
        self.assertIn("<unparsed>", methods)
        self.assertIsNone(self.peer.closed)

    def test_an_oversized_line_closes_the_peer_rather_than_buffering_it(self) -> None:
        self.feed.write("x" * 9000 + "\n")
        self.feed.flush()
        deadline = time.monotonic() + 2.0
        while self.peer.closed is None and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.peer.closed, "oversized line")
        with self.assertRaises(rpc.RpcClosed):
            self.peer.call("after/oversize", {}, timeout=0.5)


class SandboxProfileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home_dir = self.root / "fakehome"
        self.home_dir.mkdir()
        self.data = self.root / "data"
        self.patcher = patch.dict(os.environ, {"HOME": str(self.home_dir)})
        self.patcher.start()

    def tearDown(self) -> None:
        self.patcher.stop()
        shutil.rmtree(self.root, ignore_errors=True)
        self.tmp.cleanup()

    def test_build_profile_orders_allow_default_then_denies_then_allows(self) -> None:
        denied = self.home_dir / ".codex"
        denied.mkdir()
        kept = self.data / "codex-homes"
        kept.mkdir(parents=True)
        text = cs.build_profile(deny_dirs=(denied,), allow_dirs=(kept,), network=False)
        lines = [row for row in text.splitlines() if row.startswith("(")]
        self.assertEqual(lines[0], "(version 1)")
        self.assertEqual(lines[1], "(allow default)")
        deny_at = max(i for i, row in enumerate(lines) if row.startswith("(deny file-"))
        allow_at = min(i for i, row in enumerate(lines) if row.startswith("(allow file-"))
        self.assertLess(deny_at, allow_at, "last match wins, so an allow must come after its deny")
        self.assertLess(lines.index("(allow default)"), deny_at)
        self.assertIn(f'(deny file-read* (subpath "{denied}"))', text)
        self.assertIn('(deny network*)', text)
        for name in ("~/.netrc", "~/.npmrc", "~/.pypirc", "~/.git-credentials"):
            expanded = str(Path(name).expanduser().resolve())
            self.assertIn(f'(deny file-read* (literal "{expanded}"))', text)

    def test_profile_paths_keeps_the_homes_subtree_and_tmpdir_through_the_data_denial(self) -> None:
        deny, keep, allow = cs.profile_paths(self.data)
        resolved_data = self.data.resolve()
        self.assertIn(resolved_data, keep)
        self.assertIn(resolved_data / "codex-homes", allow)
        self.assertIn(Path(os.environ.get("TMPDIR", "/tmp")).resolve(), allow)
        for name in cs.DENY_READ_DIRS:
            self.assertIn(Path(name).expanduser().resolve(), deny)
        for name in cs.DENY_READ_FILES:
            self.assertIn(Path(name).expanduser().resolve(), deny)
        # The homes root must be re-allowed even though its parent data dir is taken back.
        self.assertNotIn(resolved_data / "codex-homes", deny)

    def test_argv_passes_the_profile_as_a_file_and_not_as_inline_policy(self) -> None:
        directory = self.data / "codex-sandbox"
        profile = cs.SandboxProfile(directory / "profile-1.sb", text="(version 1)\n", enforced=True)
        argv = profile.argv("codex", ["app-server", "--config", 'model="x"'])
        self.assertEqual(argv[0], cs.SANDBOX_EXEC)
        self.assertEqual(argv[1], "-f")
        self.assertEqual(argv[2], str(profile.path))
        self.assertEqual(argv[3:], ["codex", "app-server", "--config", 'model="x"'])
        self.assertNotIn("-p", argv, "inline policy text would put every path in one argument blob")
        joined = " ".join(argv)
        self.assertNotIn("(allow default)", joined)
        self.assertNotIn("(deny file-read*", joined)

    def test_write_lands_a_0600_profile_that_reports_its_counts(self) -> None:
        directory = self.data / "codex-sandbox"
        blocked = self.home_dir / ".ssh"
        blocked.mkdir()
        kept = self.data / "codex-homes"
        kept.mkdir(parents=True)
        profile = cs.SandboxProfile.write(directory, deny_dirs=[blocked], allow_dirs=[kept], network=False)
        self.assertIsNotNone(profile, "this Mac does have /usr/bin/sandbox-exec")
        assert profile is not None
        self.assertEqual(profile.path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(profile.enforced)
        text = profile.path.read_text()
        lines = [row for row in text.splitlines() if row.startswith("(")]
        self.assertEqual(lines[0], "(version 1)")
        self.assertEqual(lines[1], "(allow default)")
        self.assertLess(max(i for i, row in enumerate(lines) if row.startswith("(deny file-")),
                        min(i for i, row in enumerate(lines) if row.startswith("(allow file-")))
        self.assertIn('(deny network*)', text)
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        summary = profile.summary()
        self.assertEqual((summary["denied"], summary["allowed"]), (1, 1))
        self.assertTrue(summary["enforced"])
        profile.remove()
        self.assertFalse(profile.path.exists())
        profile.remove()

    def test_a_mac_without_sandbox_exec_yields_no_profile_and_says_so(self) -> None:
        missing = self.root / "not-sandbox-exec"
        with patch.object(cs, "SANDBOX_EXEC", str(missing)):
            profile = cs.SandboxProfile.write(self.data / "codex-sandbox",
                                              deny_dirs=[self.home_dir / ".ssh"], allow_dirs=[])
        self.assertIsNone(profile, "None is the caller's signal that no shell exists here")
        self.assertFalse((self.data / "codex-sandbox").exists())
        # With the binary present the same call reports enforcement rather than silence.
        present = cs.SandboxProfile.write(self.data / "second", deny_dirs=[], allow_dirs=[])
        assert present is not None
        self.assertTrue(present.enforced)
        present.remove()


if __name__ == "__main__":
    unittest.main()
