"""The Gemini plan responder, driven by a fake Antigravity CLI.

Every event shape below is copied from the headless contract Google documents at
antigravity.google/docs/cli/headless, because an assertion written to an invented wire shape is how a
responder ships broken. No real plan is touched and no real CLI is required.
"""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from backend.agy_provider import (AgyConfig, AntigravityProvider, MISSING_BINARY, find_binary,
                                  parse_models)
from backend.codex_provider import MAX_INPUT_TOKENS
from backend.local_inference import Generation, InferenceError

# The exact `agy models` layout is Google's and is not reproduced on this Mac, so the parser only
# claims what it can: a plausible lowercase slug per line, its label, and no duplicates. A row it
# invents fails loudly at --model, which the docs promise never falls back silently.
MODELS_OUT = """Available models:
gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)
-----------------------------
gemini-4-carbon-medium          Gemini 4 Carbon (Medium)

gemini-4-neon-xhigh             Duplicate line
"""


def fake_cli(path: Path, events: list[dict], *, exit_code: int = 0, stderr_text: str = "") -> Path:
    """An executable that behaves like `agy` for one scripted turn."""
    conversation_id = "9ec58bfd-4d67-4f5e-83a5-9d907e9c6b1f"
    events = [{**row, "conversation_id": conversation_id} if row.get("event") == "init" else row
              for row in events]
    if not any(row.get("event") == "init" for row in events):
        events = [{"event": "init", "conversation_id": conversation_id, "init": {}}, *events]
    lines = "\n".join(f"print(json.dumps({row!r}), flush=True)" for row in events)
    path.write_text("#!" + sys.executable + "\nimport json, os, sys\n"
                    "if sys.argv[1:3] == ['conversations', 'clean']:\n"
                    "    sys.exit(0)\n"
                    f"sys.stderr.write({stderr_text!r})\n"
                    "if sys.argv[1:2] == ['models'] or '--models' in sys.argv:\n"
                    f"    print({MODELS_OUT!r})\n    sys.exit(0)\n"
                    + lines + f"\nsys.exit({exit_code})\n")
    path.chmod(0o755)
    return path


class AgyProviderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-agy-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.data = self.tmp / "data"
        self.data.mkdir(mode=0o700)
        self.work = self.tmp / "turn"
        self.work.mkdir(mode=0o700)

    def provider(self, events, **kwargs):
        binary = fake_cli(self.tmp / "agy", events, **kwargs)
        return AntigravityProvider(AgyConfig(binary=str(binary), **kwargs.pop("config", {})),
                                   work_dir=self.work, data_dir=self.data)

    def drain(self, provider, messages=None, **kwargs):
        job = Generation()
        rows = list(provider.stream(messages or [{"role": "user", "content": "hi"}], 400, job, **kwargs))
        return [row["text"] for row in rows if row.get("type") == "delta"], rows

    def test_a_turn_streams_the_documented_events_and_reports_the_clis_own_usage(self):
        provider = self.provider([
            {"event": "init", "conversation_id": "9ec5", "init": {"cwd": "/tmp", "tools": ["run_command"],
                                                                 "permission_mode": "request-review"}},
            {"event": "step_update", "step_update": {"conversation_id": "9ec5", "step_index": 2,
                                                     "state": "ACTIVE", "step_type": "agent_response",
                                                     "text_delta": "Hel"}},
            {"event": "step_update", "step_update": {"conversation_id": "9ec5", "step_index": 2,
                                                     "state": "ACTIVE", "step_type": "agent_response",
                                                     "text_delta": "lo"}},
            {"event": "result", "result": {"conversation_id": "9ec5", "status": "SUCCESS",
                                           "response": "Hello", "num_turns": 1, "duration_seconds": 1.2,
                                           "usage": {"input_tokens": 30384, "output_tokens": 4,
                                                     "thinking_tokens": 0, "cache_read_tokens": 8113,
                                                     "total_tokens": 30388}}}])
        deltas, rows = self.drain(provider)
        self.assertEqual("".join(deltas), "Hello")
        done = rows[-1]
        self.assertEqual(done["type"], "done")
        # The CLI's names are AIDA's names: thinking is reasoning, cache_read is cached input.
        self.assertEqual(done["metrics"]["input_tokens"], 30384)
        self.assertEqual(done["metrics"]["cached_input_tokens"], 8113)
        self.assertEqual(done["metrics"]["reasoning_output_tokens"], 0)
        self.assertFalse(done["saved_to_memory"])

    def test_a_completed_step_that_repeats_the_turn_does_not_double_the_answer(self):
        provider = self.provider([
            {"event": "step_update", "step_update": {"step_index": 3, "state": "ACTIVE",
                                                     "step_type": "agent_response", "text_delta": "Git rebase"}},
            {"event": "step_update", "step_update": {"step_index": 3, "state": "DONE",
                                                     "step_type": "agent_response",
                                                     "text_delta": "Git rebase rewrites history"}},
            {"event": "result", "result": {"status": "SUCCESS", "response": "Git rebase rewrites history",
                                           "usage": {"input_tokens": 1, "output_tokens": 2}}}])
        deltas, _ = self.drain(provider)
        self.assertEqual("".join(deltas), "Git rebase rewrites history")

    def test_the_prompt_travels_with_the_flags_the_cli_documents(self):
        recorder = self.tmp / "argv.json"
        binary = self.tmp / "agy"
        binary.write_text("#!" + sys.executable + "\nimport json, sys\n"
                          f"json.dump(sys.argv[1:], open({str(recorder)!r}, 'w'))\n"
                          "print(json.dumps({'event':'result','result':{'status':'SUCCESS',"
                          "'response':'ok','usage':{}}}))\n")
        binary.chmod(0o755)
        provider = AntigravityProvider(AgyConfig(binary=str(binary)), work_dir=self.work,
                                       data_dir=self.data)
        self.drain(provider, [{"role": "system", "content": "policy"}, {"role": "user", "content": "hello there"}])
        argv = json.loads(recorder.read_text())
        self.assertEqual(argv[0], "-p")
        self.assertIn("YOU:\nhello there", argv[1])
        self.assertEqual(argv[argv.index("--output-format") + 1], "stream-json")
        # A chat responder may not be allowed to edit this Mac. `plan` is the only accepted value that
        # cannot apply a change: `agy --help` on the installed 1.5.24 names exactly accept-edits, auto,
        # plan, and `--mode default` draws "warning: unrecognized --mode value" from the CLI itself.
        self.assertEqual(argv[argv.index("--mode") + 1], "plan")
        self.assertNotIn("default", argv)
        self.assertNotIn("--input-format", argv)
        settings = json.loads(argv[argv.index("--settings") + 1])
        self.assertEqual(settings["toolPermission"], "strict")
        self.assertEqual(settings["historySize"], 0)
        self.assertIn("--disable-slash-commands", argv)
        # The CLI's own default print timeout is 0 = wait forever; an unauthenticated CLI would sit
        # there, so a turn always carries a bound.
        self.assertTrue(argv[argv.index("--print-timeout") + 1].rstrip("s").isdigit())
        self.assertNotEqual(argv[argv.index("--print-timeout") + 1], "0s")
        self.assertTrue(all("--conversation" != row and "--continue" != row for row in argv))
        self.assertNotIn("--dangerously-skip-permissions", argv)

    def test_a_signed_out_cli_is_named_as_signed_out_not_missing(self):
        # Measured on 1.5.24: `agy models` answers "Please sign in to view available models. Launch the
        # CLI without arguments to sign in." and `-p` answers "Authentication required…" then waits.
        binary = self.tmp / "agy"
        binary.write_text("#!" + sys.executable + "\n"
                          "print('Please sign in to view available models.')\n")
        binary.chmod(0o755)
        provider = AntigravityProvider(AgyConfig(binary=str(binary)), work_dir=self.work,
                                       data_dir=self.data)
        probe = provider.status(refresh=True)
        self.assertFalse(probe["ready"])
        self.assertTrue(probe["needs_signin"], "a login AIDA cannot perform must not read as a broken install")
        self.assertIn("agy", probe["notice"])
        self.assertNotIn("not on this Mac", probe["notice"])

    def test_a_turn_refuses_a_signed_out_cli_without_spawning_the_60s_wait(self):
        recorder = self.tmp / "spawned.json"
        binary = self.tmp / "agy"
        binary.write_text("#!" + sys.executable + "\nimport json, sys\n"
                          f"json.dump(sys.argv[1:], open({str(recorder)!r}, 'w'))\n"
                          "print('Authentication required. Please visit the URL to log in:')\n"
                          "sys.exit(1)\n")
        binary.chmod(0o755)
        provider = AntigravityProvider(AgyConfig(binary=str(binary)), work_dir=self.work,
                                       data_dir=self.data)
        self.assertTrue(provider.status(refresh=True)["needs_signin"])
        recorder.unlink()
        with self.assertRaises(InferenceError) as caught:
            list(provider.stream([{"role": "user", "content": "hello"}], 256, Generation()))
        self.assertIn("signed out", str(caught.exception))
        self.assertFalse(recorder.exists(), "a refusal must not start a child that waits for a paste")

    def test_identical_active_chunks_are_text_not_duplicate_snapshots(self):
        provider = self.provider([
            {"event": "step_update", "step_update": {"step_index": 2, "state": "ACTIVE",
                "step_type": "agent_response", "text_delta": "ha"}},
            {"event": "step_update", "step_update": {"step_index": 2, "state": "ACTIVE",
                "step_type": "agent_response", "text_delta": "ha"}},
            {"event": "result", "result": {"status": "SUCCESS", "response": "haha", "usage": {}}}])
        self.assertEqual("".join(self.drain(provider)[0]), "haha")

    def test_history_cleanup_can_only_name_the_new_childs_full_conversation_id(self):
        from unittest.mock import patch
        provider = self.provider([{"event": "result", "result": {
            "status": "SUCCESS", "response": "done", "usage": {}}}])
        with patch.object(provider, "_run", return_value=(0, "", "")) as clean:
            self.drain(provider)
        self.assertEqual(clean.call_args.args[0], ["conversations", "clean", "--yes",
                         "9ec58bfd-4d67-4f5e-83a5-9d907e9c6b1f"])
        with patch.object(provider, "_run") as clean:
            for value in ("", "prefix", "--older-than", "../../another-user"):
                self.assertEqual(provider._conversation_id(value), "")
                self.assertIn("could not be cleared", provider._clear_own_history(""))
            clean.assert_not_called()
        with patch.object(provider, "_run", return_value=(1, "", "busy")):
            _, events = self.drain(provider)
        self.assertTrue(any("could not clear" in e.get("notice", "") for e in events))

    def test_a_non_success_status_reports_the_clis_own_reason(self):
        provider = self.provider([
            {"event": "result", "result": {"status": "ERROR", "response": "",
                                           "error": "not authenticated; run agy interactively once",
                                           "usage": {}}}])
        with self.assertRaises(InferenceError) as caught:
            self.drain(provider)
        self.assertIn("not authenticated", str(caught.exception))
        self.assertIn("ERROR", str(caught.exception))

    def test_a_missing_cli_refuses_before_any_prompt_text_exists(self):
        provider = AntigravityProvider(AgyConfig(binary=str(self.tmp / "nope")), work_dir=self.work,
                                       data_dir=self.data)
        self.assertFalse(provider.installed())
        self.assertEqual(provider.status()["notice"], MISSING_BINARY)
        with self.assertRaises(InferenceError) as caught:
            self.drain(provider, [{"role": "user", "content": "a protected sentence"}])
        self.assertIn("nothing was sent", str(caught.exception))
        self.assertFalse(list(self.data.glob("agy-error-*")))

    def test_tools_and_images_are_refused_rather_than_soft_denied_silently(self):
        provider = self.provider([{"event": "result", "result": {"status": "SUCCESS", "response": "x",
                                                                 "usage": {}}}])
        with self.assertRaises(InferenceError):
            self.drain(provider, tools=[{"type": "function"}])
        self.assertEqual(provider.agent_capabilities(Generation()), set())
        with self.assertRaises(InferenceError):
            self.drain(provider, [{"role": "user", "content": "look", "images": ["data:"]}])

    def test_a_notice_about_a_denied_tool_reaches_the_transcript(self):
        provider = self.provider([{"event": "result", "result": {"status": "SUCCESS", "response": "done",
                                                                 "usage": {}}}],
                                 stderr_text="note: run_command needs approval; allow it with "
                                             "permissions.allow\n")
        _, rows = self.drain(provider)
        notices = [row["notice"] for row in rows if row.get("type") == "notice"]
        self.assertTrue(any("run_command" in row for row in notices), rows)

    def test_only_the_clis_own_slugs_can_be_selected(self):
        provider = self.provider([{"event": "result", "result": {"status": "SUCCESS", "response": "x",
                                                                 "usage": {}}}])
        names = [row["name"] for row in provider.catalog()]
        self.assertEqual(names, ["gemini-4-neon-xhigh", "gemini-4-carbon-medium"])
        self.assertEqual(parse_models("  \n\n"), [])
        chosen = provider.select("gemini-4-carbon-medium")
        self.assertEqual(chosen.resolved_model(), "gemini-4-carbon-medium")
        self.assertEqual(provider.resolved_model(), "",
                         "the registered row still answers on the CLI's own default")
        self.assertEqual(chosen.local_config().model, "gemini-4-carbon-medium")
        for rejected in ("gpt-5", "", "Gemini 4 Neon (XHigh)"):
            with self.assertRaises(InferenceError):
                provider.select(rejected)

    def test_the_budget_is_aidas_own_ceiling_never_a_claim_about_googles_window(self):
        provider = self.provider([{"event": "result", "result": {"status": "SUCCESS", "response": "x",
                                                                 "usage": {}}}])
        budget = provider.local_config()
        self.assertTrue(budget.remote, "this turn leaves the Mac")
        self.assertEqual(budget.model, "cli-default", "no verified slug means no invented model name")
        self.assertLessEqual(budget.context_tokens, MAX_INPUT_TOKENS)
        self.assertLessEqual(budget.max_output_tokens, 1024)
        self.assertGreaterEqual(budget.timeout_seconds, 1)

    def test_a_binary_that_cannot_be_run_names_itself_instead_of_leaking_an_errno(self):
        blocked = self.tmp / "agy"
        blocked.write_text("#!/bin/sh\necho x\n")
        blocked.chmod(0o644)
        provider = AntigravityProvider(AgyConfig(binary=str(blocked)), work_dir=self.work,
                                       data_dir=self.data)
        self.assertTrue(provider.installed(), "the file is here; only running it fails")
        with self.assertRaises(InferenceError) as caught:
            self.drain(provider)
        self.assertIn("could not start the Antigravity CLI", str(caught.exception))

    def test_no_aida_home_is_claimed_for_a_login_aida_never_reads(self):
        provider = self.provider([{"event": "result", "result": {"status": "SUCCESS", "response": "x",
                                                                 "usage": {}}}])
        claim = provider.isolation()
        self.assertEqual(claim["home"], "")
        self.assertEqual(claim["mode"], "cli-managed")

    def test_a_probe_that_lists_no_model_leaves_the_row_unready(self):
        binary = self.tmp / "agy"
        binary.write_text("#!" + sys.executable + "\nimport sys\n"
                          "sys.exit(1) if 'models' in sys.argv else None\n")
        binary.chmod(0o755)
        provider = AntigravityProvider(AgyConfig(binary=str(binary)), work_dir=self.work,
                                       data_dir=self.data)
        state = provider.status()
        self.assertFalse(state["ready"])
        self.assertTrue(state["probed"])

    def test_find_binary_never_invents_a_path(self):
        # Whatever this Mac has, a name without a leading slash is not accepted as a CLI.
        self.tmp.mkdir(exist_ok=True)
        original = dict()
        for key in ("AIDA_AGY_BIN",):
            original[key] = __import__("os").environ.get(key)
        try:
            __import__("os").environ["AIDA_AGY_BIN"] = "agy"
            self.assertTrue(find_binary() == "" or find_binary().startswith("/"))
        finally:
            for key, value in original.items():
                if value is None:
                    __import__("os").environ.pop(key, None)
                else:
                    __import__("os").environ[key] = value


class RuntimeSeamTests(unittest.TestCase):
    """The runtime drives every hosted turn through `local_config()` and `select(model, job)`.

    A plan row missing either breaks inside the run with an AttributeError — which is exactly how the Codex
    row once told the user "the agent run stopped unexpectedly" — so this is proved against the real runtime.
    """

    def setUp(self):
        from unittest.mock import patch

        from backend.local_inference import InferenceRuntime

        self.tmp = Path(tempfile.mkdtemp(prefix="aida-agy-seam-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        data, work = self.tmp / "data", self.tmp / "turn"
        data.mkdir(mode=0o700)
        work.mkdir(mode=0o700)
        self.provider = AntigravityProvider(AgyConfig(binary=str(fake_cli(self.tmp / "agy", []))),
                                            work_dir=work, data_dir=data)
        with patch("backend.local_inference.LocalModelConfig.from_environment",
                   side_effect=InferenceError("Ollama is not configured")):
            self.runtime = InferenceRuntime(None)
        self.runtime.add_provider("gemini", self.provider)
        self.runtime._models_enabled = True
        self.runtime.use_provider("gemini")
        self.job = self.runtime.acquire()
        self.addCleanup(self.runtime.release, self.job)

    def test_the_runtime_selects_only_a_slug_the_cli_reported(self):
        budget, active = self.runtime.selected_provider(None, self.job)
        self.assertIs(active, self.provider)
        self.assertEqual(budget.model, "cli-default")
        self.assertFalse(hasattr(budget, "base_url"), "a hosted turn claims no loopback origin")
        self.assertEqual(self.runtime.provider_kind, "gemini", "no substitution to local weights")
        budget, chosen = self.runtime.selected_provider("gemini-4-carbon-medium", self.job)
        self.assertEqual((budget.model, chosen.resolved_model()),
                         ("gemini-4-carbon-medium", "gemini-4-carbon-medium"))
        self.assertIsNot(chosen, self.provider, "a turn's choice must not become the row's default")
        with self.assertRaises(InferenceError):
            self.runtime.selected_provider("gpt-5", self.job)


if __name__ == "__main__":
    unittest.main()
