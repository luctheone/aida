"""The responder roster, its gates and metered accounting, over a throwaway data directory.

No vendor is contacted and no real credential exists here: the fixture key lives in a
variable that these tests control, and the endpoints are loopback or unlisted hosts.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from backend.codex_harness import NO_ACCOUNT_NOTICE
from backend.codex_home import HomeError
from backend.endpoint_provider import EndpointConfig, EndpointRegistry, store_key
from backend.local_inference import InferenceError
from backend.model_settings import ModelPreference, is_provider
from backend.server import AidaServer
from backend.usage_ledger import UsageLedger, _row_group

FIXTURE_KEY = "fixture-key-never-real"


class ServerFixture:
    def __init__(self, directory: str) -> None:
        self.root = Path(directory)
        self.server = AidaServer(("127.0.0.1", 0), self.root / "vault.sqlite3", self.root / "static",
                                 self.root / "agent.token")
        (self.root / "static").mkdir(exist_ok=True)

    def close(self) -> None:
        self.server.server_close()


class PreferenceGateTests(unittest.TestCase):
    def test_a_metered_endpoint_is_a_storable_responder(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "models.json"
            preference = ModelPreference(path)
            preference.save(provider="endpoint:openrouter", model="anthropic/claude-4.5-sonnet")
            saved = json.loads(path.read_text())
            self.assertEqual(saved["version"], 5)
            self.assertEqual(saved["provider"], "endpoint:openrouter")
            reloaded = ModelPreference(path)
            self.assertEqual((reloaded.provider, reloaded.model), ("endpoint:openrouter", "anthropic/claude-4.5-sonnet"))

    def test_a_v4_preference_still_reads_and_an_invented_provider_does_not(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "models.json"
            path.write_text(json.dumps({"version": 4, "enabled": True, "provider": "codex", "model": "",
                                        "include_protected": False, "vector_recall": True}))
            path.chmod(0o600)
            loaded = ModelPreference(path)
            self.assertEqual((loaded.provider, loaded.vector_recall, loaded.include_protected),
                             ("codex", True, False))
            path.write_text(json.dumps({"version": 5, "enabled": True, "provider": "endpoint:../../keys",
                                        "model": "", "include_protected": True, "vector_recall": False}))
            self.assertTrue(ModelPreference(path).read_error)
            self.assertFalse(is_provider("endpoint:Bad ID"))
            self.assertTrue(is_provider("endpoint:gemini"))

    def test_saving_an_unknown_responder_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                ModelPreference(Path(directory) / "models.json").save(provider="replit")


class RosterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.fixture = ServerFixture(self.directory.name)
        self.server = self.fixture.server
        self.addCleanup(self.fixture.close)
        self.addCleanup(self.directory.cleanup)

    def add_endpoint(self, endpoint_id: str = "openrouter", **overrides) -> None:
        registry = EndpointRegistry(self.server.app_dir)
        payload = {"id": endpoint_id, "label": "OpenRouter", "provider": "openrouter",
                   "base_url": "https://openrouter.ai/api/v1", "key_env": "OPENROUTER_API_KEY",
                   "model_filter": "anthropic/,openai/", "data_policy": "paid",
                   "detail": "One key, many vendors."}
        payload.update(overrides)
        registry.put(EndpointConfig(**payload))
        self.server.endpoints = EndpointRegistry(self.server.app_dir)
        self.server._register_endpoints()

    def test_the_roster_keeps_the_three_kinds_of_responder_apart(self) -> None:
        rows = {row["id"]: row for row in self.server.responders()}
        self.assertEqual(rows["codex"]["billing"], "plan")
        self.assertEqual(rows["local"]["billing"], "none")
        self.assertTrue(rows["local"]["requires_local_models"])
        self.assertFalse(rows["codex"]["requires_local_models"])
        self.assertNotIn("endpoint:openrouter", rows)
        self.add_endpoint()
        rows = {row["id"]: row for row in self.server.responders()}
        metered = rows["endpoint:openrouter"]
        self.assertEqual(metered["billing"], "metered")
        self.assertEqual(metered["data_policy"], "paid")
        self.assertEqual(metered["host"], "openrouter.ai")
        self.assertFalse(metered["ready"])
        self.assertIn(metered["state"], {"needs-key", "untested", "unreachable"})

    def test_a_metered_responder_answers_without_local_models(self) -> None:
        self.add_endpoint()
        self.server.models_preference.save(provider="endpoint:openrouter")
        self.assertFalse(self.server.models_enabled)
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(InferenceError) as missing:
                self.server.require_answering()
        self.assertIn("no API key", str(missing.exception))
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": FIXTURE_KEY}):
            self.server.require_answering()
            self.assertEqual(self.server.require_responder(), "endpoint:openrouter")
        # The local gate stays untouched by a hosted answer: loading still needs it.
        with self.assertRaises(InferenceError):
            self.server.require_models()

    def test_the_roster_reports_a_stored_key_without_repeating_it(self) -> None:
        self.add_endpoint(key_env="AIDA_ABSENT_ENV")
        key_length = store_key(self.server.app_dir, "openrouter", FIXTURE_KEY)
        self.server.endpoints.put(self.server.endpoint_config(
            self.server.endpoints.get("openrouter").as_record(), self.server.endpoints.get("openrouter")))
        self.server._register_endpoints()
        row = next(item for item in self.server.responders() if item["id"] == "endpoint:openrouter")
        self.assertTrue(row["key_configured"])
        self.assertEqual(row["state"], "untested")
        self.assertNotIn(FIXTURE_KEY, json.dumps(row))
        self.assertEqual((self.server.app_dir / "keys" / "openrouter.key").stat().st_size, key_length + 1)
        self.assertEqual(stat.S_IMODE((self.server.app_dir / "keys" / "openrouter.key").stat().st_mode), 0o600)

    def test_a_switched_off_endpoint_is_never_ready(self) -> None:
        self.add_endpoint(enabled=False)
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": FIXTURE_KEY}):
            row = next(item for item in self.server.responders() if item["id"] == "endpoint:openrouter")
            self.assertEqual(row["state"], "off")
            self.server.models_preference.save(provider="endpoint:openrouter")
            with self.assertRaises(InferenceError) as caught:
                self.server.require_answering()
        self.assertIn("switched off", str(caught.exception))

    def test_the_gemini_preset_says_what_a_free_key_does_to_prompts(self) -> None:
        presets = {row["id"]: row for row in self.server.endpoint_presets()}
        self.assertIn("gemini", presets)
        self.assertEqual(presets["gemini"]["data_policy"], "free-may-train")
        self.assertIn("improve its products", presets["gemini"]["warning"])
        self.assertEqual(presets["openrouter"]["data_policy"], "paid")

    def test_the_chosen_responders_policy_travels_with_the_status(self) -> None:
        self.add_endpoint(endpoint_id="gemini", label="Google Gemini", provider="google",
                          base_url="https://generativelanguage.googleapis.com/v1beta/openai",
                          key_env="GEMINI_API_KEY", model_filter="gemini-", data_policy="free-may-train",
                          warning="A free-tier key may train Google products.")
        self.server.models_preference.save(provider="endpoint:gemini")
        status = self.server.responder_status()
        self.assertEqual(status["policy"]["data_policy"], "free-may-train")
        self.assertIn("train", status["policy"]["warning"])
        self.assertEqual(len([row for row in status["responders"] if row["group"] == "metered"]), 1)

    def test_removing_an_endpoint_forgets_it_and_returns_to_local(self) -> None:
        self.add_endpoint()
        self.server.models_preference.save(provider="endpoint:openrouter")
        self.assertTrue(self.server.inference.remove_provider("endpoint:openrouter"))
        self.server.endpoints.remove("openrouter")
        self.server._register_endpoints()
        self.assertNotIn("endpoint:openrouter", self.server.inference.provider_kinds())
        self.assertEqual(self.server.inference.provider_kind, "local")
        # A saved responder that no longer exists must fail loudly, never silently switch.
        self.server.models_preference.provider = "endpoint:openrouter"
        with self.assertRaises(InferenceError):
            self.server.require_answering()


    def test_the_plan_row_names_the_home_the_probe_found(self) -> None:
        # Isolation is the whole promise of the plan row, so Models has to be able to show which directory
        # answers. `responders()` runs under the vault guard and may not stat a home of its own: the claim
        # arrives only through the probe's states, and an unprobed row stays blank rather than pointing at
        # a directory nobody checked.
        with patch.object(type(self.server), "codex_home_claim",
                          side_effect=AssertionError("the guarded roster may not touch a filesystem")):
            self.server.responders()
        bare = next(row for row in self.server.responders(states=None) if row["id"] == "codex")
        self.assertEqual((bare["home"], bare["home_mode"]), ("", ""), "no probe, no claim")
        probed = next(row for row in self.server.responders(states={
            "codex": {"ready": True, "home": "/tmp/aida/codex-rows/plan-a", "home_mode": "isolated"}})
            if row["id"] == "codex")
        self.assertEqual((probed["home"], probed["home_mode"]), ("/tmp/aida/codex-rows/plan-a", "isolated"))

    def test_a_home_that_cannot_be_read_contributes_no_claim(self) -> None:
        class Row:
            def isolation(self):
                return {"home": "/tmp/aida/codex-rows/" + "x" * 300, "mode": "isolated", "account_id": "plan-a"}

        claim = self.server.codex_home_claim(Row())
        self.assertEqual(len(claim["home"]), 240, "a path is bounded like every other roster field")
        self.assertEqual((claim["home_mode"], claim["home_row"]), ("isolated", "plan-a"))

        class Missing:
            def isolation(self):
                raise InferenceError("no Codex home has been created for this row")

        self.assertEqual(self.server.codex_home_claim(Missing()), {},
                         "an unreadable home must read as unprobed, never as a claim about the answer")

        # This is the state the operator's own Mac is in until a row is signed in: `responder_home()` refuses,
        # so a status probe has to answer with a blank field instead of a 500 on the roster route.
        class Unsigned:
            def status(self):
                return {"ready": False, "notice": NO_ACCOUNT_NOTICE}

            def isolation(self):
                raise HomeError(NO_ACCOUNT_NOTICE)

        self.assertEqual(self.server.codex_home_claim(Unsigned()), {})
        with patch.object(self.server.inference, "provider_for",
                          lambda kind: Unsigned() if kind == "codex" else None):
            row = next(item for item in self.server.probe_responders()["responders"] if item["id"] == "codex")
        self.assertEqual(row["home"], "")

    def test_the_probe_carries_the_claim_the_provider_reported(self) -> None:
        class Row:
            def status(self):
                return {"ready": True, "cli_version": "codex-cli 0.0-fake", "signed_in": True}

            def isolation(self):
                return {"home": "/tmp/aida/codex-rows/plan-a", "mode": "absent", "account_id": "plan-a"}

        with patch.object(self.server.inference, "provider_for",
                          lambda kind: Row() if kind == "codex" else None):
            row = next(item for item in self.server.probe_responders()["responders"] if item["id"] == "codex")
        self.assertEqual(row["home"], "/tmp/aida/codex-rows/plan-a")
        self.assertEqual(row["home_mode"], "absent")
        self.assertEqual(row["state"], "ready")

    def test_the_gemini_plan_row_names_a_credential_aida_never_reads(self) -> None:
        # The roster is guarded and may touch no filesystem, so every field about the CLI arrives through
        # the probe. `home` stays empty on purpose: AIDA neither owns nor reads the Google sign-in.
        row = next(item for item in self.server.responders(states={
            "gemini": {"ready": True, "probed": True, "installed": True, "notice": "",
                       "models_reported": 2, "home_mode": "cli-managed"}}) if item["id"] == "gemini")
        self.assertEqual((row["group"], row["billing"], row["engine"]), ("plan", "plan", "agy"))
        self.assertEqual(row["state"], "ready")
        self.assertTrue(row["configured"], "an installed CLI is a row the sheet can pick")
        self.assertFalse(row["requires_local_models"], "a plan row answers while local models stay unloaded")
        self.assertFalse(row["supports_tools"], "headless mode cannot answer an approval prompt")
        self.assertEqual((row["home"], row["home_mode"]), ("", "cli-managed"))
        self.assertIn("Antigravity", row["warning"])
        self.assertNotIn("ChatGPT", row["summary"])
        # /api/agent/run reads this row (unguarded, no probe) to refuse a tools run before a thread exists.
        self.assertFalse(self.server.responder_info("gemini").get("supports_tools", True))
        json.dumps(row)

    def test_an_explicit_google_check_bypasses_the_pre_login_failure_cache(self) -> None:
        provider = self.server.agy
        with patch.object(provider, "status", return_value={"ready": False}) as status:
            self.server.probe_responders()
        status.assert_called_once_with(refresh=True)

    def test_an_absent_cli_reads_as_not_installed_rather_than_as_another_responder(self) -> None:
        row = next(item for item in self.server.responders(states={
            "gemini": {"ready": False, "probed": True, "installed": False,
                       "notice": "The Antigravity CLI is not on this Mac, so nothing was sent.",
                       "home_mode": "cli-managed"}}) if item["id"] == "gemini")
        self.assertEqual(row["state"], "missing")
        self.assertFalse(row["configured"], "the sheet must not offer a row that cannot answer")
        self.assertIn("not on this Mac", row["notice"])

    def test_a_saved_gemini_responder_answers_with_local_models_off(self) -> None:
        self.server.models_preference.save(provider="gemini")
        self.assertFalse(self.server.models_enabled)
        with patch.dict(os.environ, {}, clear=True):
            self.server.require_answering()
        # No fallback in either direction: the saved row is the row that runs, even with no CLI here.
        self.assertEqual(self.server.require_responder(), "gemini")
        with self.assertRaises(InferenceError):
            self.server.require_models()

    def test_a_home_claim_never_creates_the_directory_it_reports(self) -> None:
        # The roster is re-read on every status poll, so the claim must be read-only. On a vault with no
        # signed-in row this is the exact call the real provider makes, and it has to leave the data folder
        # as it found it rather than lay down a home for an account nobody chose.
        provider = self.server.inference.provider_for("codex")
        self.assertIsNotNone(provider, "the fixture registers the Codex responder at startup")

        def tree() -> list[str]:
            return sorted(str(path.relative_to(self.server.app_dir))
                          for path in self.server.app_dir.rglob("*"))

        before = tree()
        self.assertEqual(self.server.codex_home_claim(provider), {},
                         "no signable row means no claim, and no fallback to this Mac's own login")
        self.assertEqual(tree(), before, "reading the roster must not create a Codex home")


class LedgerTests(unittest.TestCase):
    def test_metered_spend_is_counted_apart_from_plan_draw(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            ledger = UsageLedger(Path(directory) / "model-usage.jsonl")
            ledger.record(provider="endpoint:openrouter", model="anthropic/claude-4.5-sonnet",
                          outcome="completed", elapsed_seconds=2.5,
                          metrics={"prompt_tokens": 1200, "completion_tokens": 80,
                                   "cached_input_tokens": 400, "cost": 0.0031})
            ledger.record(provider="codex", model="gpt-5.1-codex", outcome="completed",
                          elapsed_seconds=9.0, metrics={"prompt_tokens": 3000, "completion_tokens": 300})
            rows = ledger.rows()
            self.assertEqual(rows[0]["cost_credits"], 0.0031)
            self.assertEqual(rows[1]["cost_credits"], 0.0)
            summary = ledger.summary()
            self.assertEqual(summary["metered"]["requests"], 1)
            self.assertEqual(summary["metered"]["total_cost_credits"], 0.0031)
            groups = {item["group"]: item for item in summary["by_group"]}
            self.assertEqual(groups["metered"]["cost_credits"], 0.0031)
            self.assertEqual(groups["plan"]["cost_credits"], 0.0)
            self.assertEqual(groups["plan"]["requests"], 1)
            self.assertEqual(groups["metered"]["models"], ["anthropic/claude-4.5-sonnet"])

    def test_a_gemini_turn_lands_in_the_plan_bucket(self) -> None:
        # Two subscriptions are not one allowance: the ledger keeps each plan's draw count separate from
        # per-token spend, and a Gemini turn must never appear as metered cost.
        with tempfile.TemporaryDirectory() as directory:
            ledger = UsageLedger(Path(directory) / "model-usage.jsonl")
            ledger.record(provider="gemini", model="gemini-4-neon-xhigh", outcome="completed",
                          elapsed_seconds=4.0, metrics={"input_tokens": 30384, "output_tokens": 4,
                                                        "cached_input_tokens": 8113})
            row = ledger.rows()[0]
            self.assertEqual(_row_group(row), "plan")
            self.assertEqual(row["cost_credits"], 0.0)
            self.assertEqual(row["uncached_input_tokens"], 30384 - 8113)
            groups = {item["group"]: item for item in ledger.summary()["by_group"]}
            self.assertEqual(groups["plan"]["requests"], 1)
            self.assertEqual(groups["plan"]["cost_credits"], 0.0)


if __name__ == "__main__":
    unittest.main()
