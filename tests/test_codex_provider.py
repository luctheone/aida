"""The Codex responder is tested against a fake CLI, never against the user's plan.

The fake binary under these tests is a Python script that answers the same
subcommands as codex-cli 0.171.0 and records what AIDA actually passed it, so
argv leakage, stdin delivery, cancellation and JSON handling are all observable
without a network turn.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from unittest.mock import patch

from backend.codex_home import CodexHomes
from backend.codex_provider import (HARNESS_OVERHEAD_TOKENS, NO_RESPONDER_CREDENTIAL, CodexConfig,
                                    CodexProvider)
from backend.local_inference import Generation, InferenceCancelled, InferenceError

FAKE_BINARY = """#!/usr/bin/env python3
import json, os, sys, time
from pathlib import Path
here = Path(__file__).resolve().parent
args = sys.argv[1:]
(here / "argv.json").write_text(json.dumps(args))
(here / "env.json").write_text(json.dumps({"PATH": os.environ.get("PATH", ""),
                                           "CODEX_HOME": os.environ.get("CODEX_HOME", "")}))
if args[:1] == ["--version"]:
    print("codex-cli 9.9.9-fake")
    raise SystemExit(0)
if args[:2] == ["login", "status"]:
    print("Logged in as a fixture plan")
    raise SystemExit(0)
if args[:2] == ["debug", "models"]:
    print(json.dumps({"models": json.loads((here / "catalog.json").read_text())}))
    raise SystemExit(0)
if args[:1] == ["exec"]:
    (here / "prompt.txt").write_text(sys.stdin.read())
    for row in json.loads((here / "events.json").read_text()):
        if isinstance(row, list):
            time.sleep(row[1])
            continue
        if isinstance(row, str):
            print(row, flush=True)
            continue
        print(json.dumps(row), flush=True)
    code = int((here / "exit.txt").read_text()) if (here / "exit.txt").exists() else 0
    if code:
        print("boom at /Users/fixture/private/vault-note.txt", file=sys.stderr)
    raise SystemExit(code)
raise SystemExit(9)
"""

CATALOG = [
    {"slug": "sol-fake", "display_name": "Sol Fake", "description": "Everyday.", "visibility": "list",
     "context_window": 500000, "default_reasoning_level": "low",
     "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}]},
    {"slug": "hidden-fake", "display_name": "Hidden", "description": "", "visibility": "hide",
     "context_window": 200000, "default_reasoning_level": "low", "supported_reasoning_levels": []},
]


def turn_events(text="An answer", usage=None):
    return [{"type": "thread.started", "thread_id": "thread-fixture"},
            {"type": "turn.started"},
            {"type": "item.completed", "item": {"type": "agent_message", "text": text}},
            {"type": "turn.completed", "usage": usage or {"input_tokens": 20100, "cached_input_tokens": 19000,
                                                           "output_tokens": 7, "reasoning_output_tokens": 0}}]


class FakeCli:
    def __init__(self, directory: str, *, events=None, exit_code=0, catalog=None) -> None:
        self.root = Path(directory)
        self.bin_dir = self.root / "cli"
        self.bin_dir.mkdir(mode=0o700)
        binary = self.bin_dir / "codex"
        binary.write_text(FAKE_BINARY)
        binary.chmod(binary.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP)
        (self.bin_dir / "catalog.json").write_text(json.dumps(catalog if catalog is not None else CATALOG))
        (self.bin_dir / "events.json").write_text(json.dumps(events if events is not None else turn_events()))
        if exit_code:
            (self.bin_dir / "exit.txt").write_text(str(exit_code))
        self.work = self.root / "turn"
        self.work.mkdir(mode=0o700)
        self.config = CodexConfig(binary=str(binary), timeout_seconds=15)

    def provider(self, *, signed: bool = True, **changes) -> CodexProvider:
        provider = CodexProvider(replace(self.config, **changes) if changes else self.config,
                                 work_dir=self.work, data_dir=self.root)
        if signed:
            # What a real sign-in leaves behind: a 0600 auth.json inside AIDA's own home. The
            # provider only ever stats this file, never reads it.
            credential = provider.home().path / "auth.json"
            credential.write_text("{}")
            credential.chmod(0o600)
        return provider

    def argv(self) -> list[str]:
        return json.loads((self.bin_dir / "argv.json").read_text())

    def prompt(self) -> str:
        return (self.bin_dir / "prompt.txt").read_text()

    def child_env(self) -> dict[str, str]:
        """What the spawned process actually had in its environment, read from the child."""
        return json.loads((self.bin_dir / "env.json").read_text())


class ProviderDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.fixture.cleanup()

    def test_version_and_login_come_from_the_cli_not_from_assumption(self):
        cli = FakeCli(self.fixture.name)
        provider = cli.provider()
        self.assertEqual(provider.version(), "codex-cli 9.9.9-fake")
        self.assertTrue(provider.login_state()["available"])
        status = provider.status()
        self.assertTrue(status["ready"])
        self.assertFalse(status["local_model_verified"], "a hosted answer is never presented as a verified local model")

    def test_the_plan_responder_declares_that_it_carries_no_aida_tools(self):
        """An empty capability set is what makes a Tools-on run refuse instead of crashing."""
        provider = FakeCli(self.fixture.name).provider()
        self.assertEqual(provider.agent_capabilities(Generation()), set())

    def test_a_hosted_turn_runs_when_the_bundle_environment_has_no_usable_path(self):
        """A Finder-launched app inherits a PATH without Homebrew; the CLI still has to start."""
        cli = FakeCli(self.fixture.name)
        (cli.bin_dir / "python3").symlink_to(Path(sys.executable))
        provider = cli.provider()
        with patch.dict(os.environ, {"PATH": "/nonexistent-bundle-path"}):
            events = list(provider.stream([{"role": "user", "content": "Any word?"}], 64, Generation()))
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(json.loads((cli.bin_dir / "env.json").read_text())["PATH"].split(os.pathsep)[0],
                         str(cli.bin_dir), "the configured CLI directory leads the child PATH")

    def test_a_missing_cli_says_where_it_looked_and_how_to_point_elsewhere(self):
        provider = CodexProvider(CodexConfig(binary=str(Path(self.fixture.name) / "absent-codex")),
                                 work_dir=Path(self.fixture.name), data_dir=Path(self.fixture.name))
        status = provider.status()
        self.assertFalse(status["reachable"])
        self.assertIn("absent-codex", status["notice"])
        self.assertIn("AIDA_CODEX_BIN", status["notice"])

    def test_inventory_lists_only_models_this_install_marks_visible(self):
        cli = FakeCli(self.fixture.name)
        rows = provider_inventory = {row["name"]: row for row in cli.provider().inventory()["models"]}
        self.assertIn("sol-fake", rows)
        self.assertNotIn("hidden-fake", rows)
        self.assertTrue(rows["sol-fake"]["selectable"])
        self.assertIsNone(rows["sol-fake"]["size_bytes"], "a hosted model must not report resident memory")
        self.assertEqual(rows["sol-fake"]["catalog_context_window"], 500000)
        self.assertLess(rows["sol-fake"]["context_tokens"], 500000, "the harness reserve is taken out of the budget")

    def test_budget_never_claims_a_loopback_origin_and_reserves_harness_overhead(self):
        cli = FakeCli(self.fixture.name)
        budget = cli.provider().local_config()
        self.assertFalse(hasattr(budget, "base_url"))
        self.assertEqual(budget.context_tokens, 64_000)
        self.assertLessEqual(HARNESS_OVERHEAD_TOKENS, 20_000)

    def test_selecting_an_unlisted_model_refuses_instead_of_downloading(self):
        cli = FakeCli(self.fixture.name)
        with self.assertRaisesRegex(InferenceError, "nothing was downloaded"):
            cli.provider().select("hidden-fake", Generation())
        with self.assertRaisesRegex(InferenceError, "not in this Codex install"):
            cli.provider().select("gpt-invented", Generation())
        chosen = cli.provider().select("sol-fake", Generation())
        self.assertEqual(chosen.local_config().model, "sol-fake")


class ProviderTurnTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.fixture.cleanup()

    def events(self, provider: CodexProvider, job: Generation | None = None) -> list[dict]:
        return list(provider.stream([{"role": "system", "content": "Policy."},
                                     {"role": "user", "content": "Question about Cedar observatory."}],
                                    64, job or Generation()))

    def test_one_turn_reports_real_phases_and_the_single_completed_answer(self):
        cli = FakeCli(self.fixture.name)
        events = self.events(cli.provider())
        types = [event["type"] for event in events]
        self.assertEqual(types[0], "stage")
        self.assertEqual(types[-2], "delta")
        self.assertEqual(types[-1], "done")
        self.assertEqual([event["stage"] for event in events if event["type"] == "stage"], ["starting", "thinking", "writing"])
        self.assertEqual([event for event in events if event["type"] == "delta"][0]["text"], "An answer")
        done = events[-1]
        self.assertFalse(done["streamed"], "the CLI answers in one completed item, and AIDA says so")
        self.assertFalse(done["saved_to_memory"])
        self.assertEqual(done["metrics"]["input_tokens"], 20100)
        self.assertEqual(done["metrics"]["cached_input_tokens"], 19000)
        self.assertFalse(done["metrics"]["output_tokens"] > 1024)

    def test_prompt_travels_on_stdin_and_the_child_gets_only_safe_arguments(self):
        cli = FakeCli(self.fixture.name)
        self.events(cli.provider())
        argv = " ".join(cli.argv())
        self.assertNotIn("Cedar", argv, "vault text must never reach argv")
        self.assertIn("--ephemeral", argv)
        self.assertIn("--sandbox read-only", argv)
        self.assertIn("--ignore-user-config", argv)
        self.assertIn("YOU:\nQuestion about Cedar observatory.", cli.prompt())
        self.assertIn("AIDA SYSTEM POLICY", cli.prompt())

    def test_a_tool_attempt_is_reported_and_ignored_not_replayed_as_work(self):
        events = [{"type": "thread.started", "thread_id": "t"}, {"type": "turn.started"},
                  {"type": "item.completed", "item": {"type": "command_execution", "command": "ls"}},
                  *turn_events()[1:]]
        cli = FakeCli(self.fixture.name, events=events)
        reported = self.events(cli.provider())
        notices = [event["notice"] for event in reported if event["type"] == "notice"]
        self.assertEqual(len(notices), 1)
        self.assertIn("command execution", notices[0])
        self.assertIn("AIDA ignored it", notices[0])
        self.assertTrue(any(event["type"] == "delta" for event in reported))

    def test_a_failed_turn_never_leaks_the_child_stderr_path(self):
        cli = FakeCli(self.fixture.name, exit_code=3)
        with self.assertRaises(InferenceError) as raised:
            self.events(cli.provider())
        message = str(raised.exception)
        self.assertIn("exit 3", message)
        self.assertNotIn("/Users/fixture", message)

    def test_turn_failed_reason_is_reported_without_the_prompt(self):
        events = [{"type": "thread.started", "thread_id": "t"},
                  {"type": "turn.failed", "error": {"message": "plan quota reached"}}]
        cli = FakeCli(self.fixture.name, events=events)
        with self.assertRaises(InferenceError) as raised:
            self.events(cli.provider())
        self.assertIn("plan quota reached", str(raised.exception))
        self.assertNotIn("Cedar", str(raised.exception))

    def test_malformed_event_fails_closed(self):
        cli = FakeCli(self.fixture.name, events=['{"type": "thread.started", "thread_id": "t"',
                                                 *turn_events()[1:]])
        with self.assertRaisesRegex(InferenceError, "not valid JSON"):
            self.events(cli.provider())

    def test_no_answer_text_is_a_failure_rather_than_a_blank_reply(self):
        events = [{"type": "thread.started", "thread_id": "t"}, {"type": "turn.completed", "usage": {}}]
        cli = FakeCli(self.fixture.name, events=events)
        with self.assertRaisesRegex(InferenceError, "no answer text"):
            self.events(cli.provider())

    def test_images_and_tools_are_refused_before_anything_is_sent(self):
        cli = FakeCli(self.fixture.name)
        provider = cli.provider()
        with self.assertRaisesRegex(InferenceError, "image"):
            list(provider.stream([{"role": "user", "content": "x", "images": ["bytes"]}], 64, Generation()))
        with self.assertRaisesRegex(InferenceError, "does not execute AIDA tools"):
            list(provider.stream([{"role": "user", "content": "x"}], 64, Generation(), tools=[{"type": "function"}]))
        self.assertFalse((cli.bin_dir / "prompt.txt").exists(), "a refused turn must not reach the CLI")

    def test_cancelling_stops_the_child_and_reports_cancellation_not_failure(self):
        events = [{"type": "thread.started", "thread_id": "t"}, ["sleep", 5], *turn_events()[1:]]
        cli = FakeCli(self.fixture.name, events=events)
        job = Generation()
        seen = []

        def consume():
            try:
                for event in cli.provider().stream([{"role": "user", "content": "stop me"}], 64, job):
                    seen.append(event)
            except BaseException as error:  # noqa: BLE001 - reported below
                seen.append(error)

        worker = threading.Thread(target=consume)
        worker.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not (cli.bin_dir / "argv.json").exists():
            time.sleep(.01)
        job.cancel()
        worker.join(10)
        self.assertTrue(any(isinstance(row, InferenceCancelled) for row in seen),
                        f"expected cancellation, saw {seen}")

    def test_timeout_stops_the_child_and_says_which_budget_was_crossed(self):
        events = [{"type": "thread.started", "thread_id": "t"}, ["sleep", 40], *turn_events()[1:]]
        cli = FakeCli(self.fixture.name, events=events)
        provider = cli.provider()
        provider.config = CodexConfig(binary=provider.config.binary, timeout_seconds=15)
        started = time.monotonic()
        with self.assertRaisesRegex(InferenceError, "15s budget") as raised:
            self.events(provider)
        self.assertLess(time.monotonic() - started, 30, str(raised.exception))


class ResponderRoutingTests(unittest.TestCase):
    """The runtime must keep exactly one responder active and never substitute."""

    def setUp(self):
        from unittest.mock import patch

        from backend.local_inference import InferenceRuntime
        self.fixture = tempfile.TemporaryDirectory()
        # A Mac with no usable Ollama configuration: only the hosted responder exists.
        with patch("backend.local_inference.LocalModelConfig.from_environment",
                   side_effect=InferenceError("Ollama is not configured")):
            self.runtime = InferenceRuntime(None)
        self.cli = FakeCli(self.fixture.name)
        self.runtime.add_provider("codex", self.cli.provider())
        self.runtime._models_enabled = True

    def tearDown(self):
        self.fixture.cleanup()

    def test_unknown_kind_fails_closed_and_switching_is_explicit(self):
        with self.assertRaisesRegex(InferenceError, "not available on this machine"):
            self.runtime.use_provider("claude")
        self.assertEqual(self.runtime.use_provider("codex"), "codex")
        self.assertFalse(self.runtime.status()["local_only"])
        self.assertFalse(self.runtime.status()["remote_fallback"])

    def test_a_hosted_runtime_never_reports_a_local_model_or_load_state(self):
        self.runtime.use_provider("codex")
        status = self.runtime.status()
        self.assertNotIn("base_url", json.dumps(status, default=str), "a hosted turn must not claim a loopback origin")
        self.assertEqual(status["provider"], "codex")
        inventory = self.runtime.inventory()
        self.assertFalse(inventory["local_only"])
        self.assertTrue(inventory["loaded_inventory_available"] is False)

    def test_the_local_responder_cannot_be_selected_on_a_machine_without_it(self):
        self.assertEqual(self.runtime.provider_kinds(), ["codex"])
        self.runtime.use_provider("codex")
        with self.assertRaisesRegex(InferenceError, "not available on this machine"):
            self.runtime.use_provider("local")
        self.assertEqual(self.runtime.provider_kind, "codex", "a refused switch must not half-apply")
        job = self.runtime.acquire()
        try:
            budget, provider = self.runtime.selected_provider(None, job)
        finally:
            self.runtime.release(job)
        self.assertIs(provider, self.runtime.provider)
        self.assertTrue(budget.model)
        self.assertFalse(hasattr(budget, "base_url"))


class ResponderIsolationTests(unittest.TestCase):
    """M3: a Codex child of AIDA runs in an AIDA home or not at all.

    The responder used to inherit `CODEX_HOME` only when the parent happened to have one, so a
    bundle launched from Finder answered on the login sitting in `~/.codex` — the fallback the user
    ruled out. The fake binary writes down its own environment, so these read what the child
    actually saw instead of what AIDA believes it passed.
    """

    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory()
        self.addCleanup(self.fixture.cleanup)

    def events(self, provider: CodexProvider) -> list[dict]:
        return list(provider.stream([{"role": "user", "content": "Question about Cedar observatory."}],
                                    64, Generation()))

    def test_the_child_runs_in_an_aida_home_even_when_the_mac_has_one(self):
        cli = FakeCli(self.fixture.name)
        decoy = str(Path(self.fixture.name) / "someone-else" / ".codex")
        with patch.dict(os.environ, {"CODEX_HOME": decoy}):
            provider = cli.provider()
            self.events(provider)
        seen = cli.child_env()["CODEX_HOME"]
        self.assertEqual(seen, str(provider.home().path), "the child's home must be the one AIDA made")
        self.assertNotEqual(seen, decoy, "an inherited CODEX_HOME must not survive into the child")

    def test_an_unsigned_responder_refuses_before_any_child_exists(self):
        cli = FakeCli(self.fixture.name)
        provider = cli.provider(signed=False)
        with self.assertRaises(InferenceError) as caught:
            self.events(provider)
        self.assertIn(NO_RESPONDER_CREDENTIAL[:24], str(caught.exception))
        self.assertFalse((cli.bin_dir / "argv.json").exists(), "a refusal must not have spawned a child")

    def test_a_group_readable_credential_does_not_count_as_signed_in(self):
        # The row is only usable while its auth.json is private; a home that let another account read
        # the credential is refused rather than spent against.
        cli = FakeCli(self.fixture.name)
        provider = cli.provider()
        (provider.home().path / "auth.json").chmod(0o644)
        with self.assertRaises(InferenceError):
            self.events(provider)

    def test_the_home_is_aida_owned_and_carries_the_reach_pins(self):
        home = FakeCli(self.fixture.name).provider().home()
        self.assertEqual(home.directory_mode(), 0o700)
        text = home.config_path.read_text()
        self.assertIn("browser_use = false", text)
        self.assertIn("computer_use = false", text)

    def test_a_finished_turn_leaves_no_plaintext_trail(self):
        cli = FakeCli(self.fixture.name)
        provider = cli.provider()
        trail = provider.home().path / "logs_2.sqlite"
        trail.write_text("plaintext rows")
        self.events(provider)
        self.assertFalse(trail.exists())
        self.assertTrue((provider.home().path / "auth.json").exists(), "pruning must spare the credential")

    def test_the_responder_stays_bound_to_its_home_when_the_model_changes(self):
        cli = FakeCli(self.fixture.name)
        provider = cli.provider()
        derived = provider.select("sol-fake", Generation())
        self.assertEqual(derived.home().path, provider.home().path)
        self.assertEqual(derived.home().account_id, provider.home().account_id)

    def test_a_bound_plan_row_home_is_the_one_the_child_uses(self):
        cli = FakeCli(self.fixture.name)
        rows = CodexHomes(Path(self.fixture.name) / "rows")
        row = rows.ensure("plan-a", label="Plan A")
        credential = row.path / "auth.json"
        credential.write_text("{}")
        credential.chmod(0o600)
        provider = CodexProvider(cli.config, work_dir=cli.work, data_dir=Path(self.fixture.name),
                                 home_provider=lambda: row)
        self.events(provider)
        self.assertEqual(cli.child_env()["CODEX_HOME"], str(row.path))

    def test_a_row_bound_provider_reports_the_row_that_would_be_billed(self):
        cli = FakeCli(self.fixture.name)
        rows = CodexHomes(Path(self.fixture.name) / "rows")
        provider = CodexProvider(cli.config, work_dir=cli.work, data_dir=Path(self.fixture.name),
                                 home_provider=lambda: rows.ensure("plan-b"))
        report = provider.isolation()
        self.assertEqual(report["account_id"], "plan-b")
        self.assertFalse(report["signed_in"], "a fresh row has no credential, so it cannot answer")
        self.assertEqual(report["mode"], "absent")


if __name__ == "__main__":
    unittest.main()
