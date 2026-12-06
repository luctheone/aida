"""Who paid for a turn: the ledger keeps the AIDA row id, and nothing that looks like an address."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.usage_ledger import UsageLedger  # noqa: E402


class LedgerAccountTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory()
        self.ledger = UsageLedger(Path(self.fixture.name) / "model-usage.jsonl")

    def tearDown(self):
        self.fixture.cleanup()

    def rows(self):
        lines = (Path(self.fixture.name) / "model-usage.jsonl").read_text().splitlines()
        return [json.loads(line) for line in lines if line.strip()]

    def record(self, metrics=None):
        # `server.log_usage` decides the spend kind at the moment of the request, so the ledger is
        # exercised the way production calls it.
        self.ledger.record(provider="codex", model="gpt-fake", outcome="completed", group="plan",
                           elapsed_seconds=1.5, metrics=metrics, prompt_chars=10, answer_chars=20)
        return self.rows()[-1]

    def test_a_plan_turn_records_the_row_that_was_billed(self):
        # Two plan rows are two subscriptions, so a shared `group: plan` is not enough to answer
        # "whose usage did this consume" after the fact.
        row = self.record({"input_tokens": 400, "account_id": "edern-codex", "thread_id": "thr-1"})
        self.assertEqual(row["account"], "edern-codex")
        self.assertEqual(row["group"], "plan")
        self.assertNotIn("thread_id", row, "a thread is not a spend fact")

    def test_a_responder_without_a_row_records_no_account(self):
        for metrics in (None, {}, {"account_id": ""}, {"account_id": None}, {"account_id": 7}):
            self.assertNotIn("account", self.record(metrics))

    def test_an_address_shaped_id_never_enters_the_ledger(self):
        # A row id is minted here, but an interface could hand over whatever it was shown; the same
        # guard that keeps a path out of a notice keeps a credential-shaped string out of a count.
        for value in ("someone@example.com", "/Users/someone/.codex", "plan 1", "x" * 200):
            self.assertNotIn("account", self.record({"account_id": value}))

    def test_the_ledger_still_carries_no_text_of_the_turn(self):
        row = self.record({"input_tokens": 400, "account_id": "plan-1"})
        self.assertFalse({"prompt", "answer", "messages"} & set(row))

    def test_a_turn_that_never_reached_its_model_is_still_attributed(self):
        # A refused turn reports no metrics, and a spent plan is precisely the row he needs attributed, so
        # the caller's own binding wins over the metrics rather than being a fallback for them.
        row = self.ledger.record(provider="codex", model="gpt-fake", outcome="failed", group="plan",
                                 metrics={}, account="plan-2",
                                 notice="Codex cannot answer: this plan is out of usage.")
        self.assertEqual(row["account"], "plan-2")
        self.assertEqual(row["outcome"], "failed")
        self.assertEqual(self.record({"account_id": "from-metrics"}).get("account"), "from-metrics",
                         "a caller that names no row still gets the metrics' answer")

    def test_a_notice_about_usage_survives_the_counts_only_rule(self):
        # The failure sentence is AIDA's own and holds no turn text, so it is exactly the notice worth
        # keeping — unlike a vendor's message, which could quote what was sent.
        row = self.ledger.record(provider="codex", model="gpt-fake", outcome="failed", group="plan",
                                 account="plan-2", notice="Codex cannot answer: this plan is out of usage. "
                                                          "Your 5-hour limit is spent (100% used).")
        self.assertIn("out of usage", row["notice"])
        self.assertFalse({"prompt", "answer", "messages"} & set(row))


if __name__ == "__main__":
    unittest.main()
