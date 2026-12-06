"""The Codex harness measured against a child AIDA can see every byte of.

Two layers are proved here. Most cases drive a `CodexTurn` against a stand-in connection so a
specific reply, death or budget can be produced exactly; one case spawns a real fake `codex
app-server` process, so the framing, the handshake assertion, an approval arriving as a
server-to-client request and the answer travelling back are exercised over actual pipes.

Nothing in this file touches a credential, a real account or a paid plan: the fake binary is a
script, the homes are in a temp directory, and `~/.codex` is asserted absent from every spawn.
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from backend import codex_harness as harness_module
from backend.codex_app_server import AppServer, AppServerPool, ServerStartError
from backend.codex_harness import (MAX_DIGEST_BYTES, NO_ACCOUNT_NOTICE, REBUILD_NOTICE, CodexHarness,
                                   CodexTurn, build_digest)
from backend.codex_home import (CodexHomes, HomeError, load_rows, render_config, save_rows,
                                strict_check)
from backend.local_inference import InferenceCancelled, InferenceError
from backend.memory import MAX_THREAD_MESSAGES

ACCOUNT = "plan-a"
OTHER = "plan-b"

def meter(*, spent: bool, in_seconds: int = 7_230) -> dict:
    """Two shapes of the CLI's own meter answer, with field names measured from a real read.

    Built at call time, not at import: `unittest discover` loads every module before a suite that then
    runs for minutes, so a reset time fixed at import falls off its own minute boundary and the
    countdown copy disagrees with the assertion. 7_230 sits 30 s inside two hours.
    """
    at = int(time.time()) + in_seconds
    limits = {"primary": {"usedPercent": 100 if spent else 45, "windowDurationMins": 300, "resetsAt": at},
              "secondary": {"usedPercent": 88 if spent else 7, "windowDurationMins": 10080,
                            "resetsAt": at + 604_800},
              "credits": {"hasCredits": False, "unlimited": False, "balance": "0"},
              "spendControlReached": False, "rateLimitReachedType": "primary" if spent else None}
    if not spent:
        return {"rateLimits": limits}
    return {"rateLimits": {"limitId": "codex", **limits},
            "rateLimitResetCredits": {"availableCount": 1,
                                      "credits": [{"id": "rc-1", "status": "available", "title": "Full reset"}]}}


class FakeJob:
    """The generation seam a run owns: `check` is what a stop and a budget both ride on."""

    def __init__(self, *, fail_after: int | None = None) -> None:
        self.id = "run-fake-job-0001"
        self.checks = 0
        self.fail_after = fail_after

    def check(self) -> None:
        self.checks += 1
        if self.fail_after is not None and self.checks > self.fail_after:
            raise InferenceCancelled("The generation was cancelled")


class FakeHome:
    """The part of a `CodexHome` a turn reports: an id and a directory name."""

    def __init__(self, account_id: str) -> None:
        self.account_id = account_id
        self.path = Path(tempfile.mkdtemp(prefix="aida-fake-home-"))


class FakeConnection:
    """The part of `AppServer` a turn touches, with every request recorded."""

    def __init__(self, *, account_id: str = ACCOUNT, home: FakeHome | None = None) -> None:
        self.home = home or FakeHome(account_id)
        self.calls: list[tuple[str, dict]] = []
        self.alive = True
        self.death_notice = ""
        self.server_info = {"codex_home": str(self.home)}
        self.replies: dict[str, dict] = {}
        self.turn_id = "turn-1"

    def call(self, method: str, params: dict | None = None, *, timeout: float | None = None) -> dict:
        self.calls.append((method, dict(params or {})))
        if method in self.replies:
            return dict(self.replies[method])
        if method == "turn/start":
            return {"turnId": self.turn_id}
        if method == "thread/start":
            return {"thread": {"id": "codex-thread-1"}, "model": "gpt-5-codex"}
        return {}

    def methods(self) -> list[str]:
        return [row[0] for row in self.calls]


class FakePool:
    def __init__(self, connection: FakeConnection) -> None:
        self.connection = connection
        self.acquires = 0
        self.on_event = None
        self.dropped: list[str] = []

    def acquire(self, account_id, *, cwd, on_event, create: bool = False) -> FakeConnection:
        self.acquires += 1
        self.on_event = on_event
        return self.connection

    def peek(self, account_id) -> FakeConnection | None:
        return self.connection

    def reap_idle(self) -> list[str]:
        return []

    def drop(self, account_id) -> bool:
        self.dropped.append(str(account_id))
        return True

    def close_all(self) -> list[str]:
        return []

    def report(self) -> dict:
        return {"children": [], "live": 1, "capacity": 2, "spawns": self.acquires}


def make_harness(tmp: Path, *, connection: FakeConnection | None = None) -> tuple[CodexHarness, FakePool]:
    harness = CodexHarness(app_dir=tmp, binary=str(tmp / "no-such-codex"))
    pool = FakePool(connection or FakeConnection())
    harness.pool = pool
    return harness, pool


def make_turn(harness: CodexHarness, *, prompt: str = "fix the failing test",
              thread_id: str = "codex-thread-1", job: FakeJob | None = None,
              digest: str = "", rebuilt: bool = False, **kw) -> CodexTurn:
    return CodexTurn(harness, account_id=ACCOUNT, thread_id=thread_id, cwd=harness.app_dir,
                     prompt=prompt, job=job or FakeJob(), scope="workspace-1", digest=digest,
                     rebuilt=rebuilt, **kw)


def run_turn(turn: CodexTurn, feed, *, collect_events: bool = True) -> tuple[list, list]:
    """Drive a turn whose child traffic `feed` pushes, returning (yielded, emitted)."""
    emitted: list[dict] = []
    stream = turn.stream(None, [], 1024, emitted.append)
    feed(turn)
    yielded = list(stream)
    return yielded, emitted


class TurnCases(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-harness-"))
        self.harness, self.pool = make_harness(self.tmp)

    # -- the prompt ----------------------------------------------------------

    def test_prompt_is_sent_once_and_the_answer_streams_back(self) -> None:
        def feed(turn: CodexTurn) -> None:
            turn.receive("item/agentMessage/delta", {"threadId": turn.thread_id, "delta": "Working. "}, None)
            turn.receive("item/agentMessage/delta", {"threadId": turn.thread_id, "delta": "Done."}, None)
            turn.receive("turn/completed", {"threadId": turn.thread_id, "turnId": "turn-1",
                                            "status": "completed"}, None)

        yielded, emitted = run_turn(make_turn(self.harness), feed)
        connection: FakeConnection = self.pool.connection
        self.assertEqual(connection.methods().count("turn/start"), 1)
        text = "".join(row.get("text", "") for row in yielded if row.get("type") == "delta")
        self.assertIn("Working.", text)
        self.assertIn("Done.", text)
        done = [row for row in yielded if row.get("type") == "done"]
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["metrics"]["account_id"], ACCOUNT)
        self.assertEqual(done[0]["metrics"]["thread_id"], "codex-thread-1")
        # A plain answer publishes the thread it is bound to (which every thread-scoped rail control
        # needs after the turn is over) and nothing else: no step, goal, limit or signal line.
        self.assertEqual(emitted, [{"type": "thread", "thread_id": "codex-thread-1"}])
        self.assertFalse([row for row in emitted if row.get("type") != "thread"],
                         "a plain answer must not touch the run's state fold")

    def test_turn_start_carries_the_policy_the_run_asked_for(self) -> None:
        def feed(turn: CodexTurn) -> None:
            turn.receive("turn/completed", {"status": "completed"}, None)

        run_turn(make_turn(self.harness, model="gpt-5.1-codex", effort="medium",
                           approval_policy="never", sandbox="read-only"), feed)
        params = self.pool.connection.calls[0][1]
        self.assertEqual(params["approvalPolicy"], "never")
        # `turn/start` takes a SandboxPolicy, not the SandboxMode string `thread/start` takes. The
        # installed CLI refuses a bare "read-only" before it takes the turn, and this assertion was
        # once written to the invented shape, which is how that shipped.
        self.assertEqual(params["sandboxPolicy"], {"type": "readOnly"})
        self.assertEqual(params["model"], "gpt-5.1-codex")
        self.assertEqual(params["effort"], "medium")
        self.assertTrue(params["input"][0]["text"].startswith("fix the failing test")
                        or "fix the failing test" in params["input"][0]["text"])

    def test_an_unlisted_sandbox_mode_fails_closed_to_read_only(self) -> None:
        def feed(turn: CodexTurn) -> None:
            turn.receive("turn/completed", {"status": "completed"}, None)

        run_turn(make_turn(self.harness, sandbox="workspace-write"), feed)
        self.assertEqual(self.pool.connection.calls[0][1]["sandboxPolicy"], {"type": "workspaceWrite"})
        run_turn(make_turn(self.harness, sandbox="no-such-mode"), feed)
        self.assertEqual(self.pool.connection.calls[1][1]["sandboxPolicy"], {"type": "readOnly"},
                         "an unknown mode must not widen the child's reach")

    def test_a_rebuilt_thread_sends_a_digest_and_says_so(self) -> None:
        def feed(turn: CodexTurn) -> None:
            turn.receive("turn/completed", {"status": "completed"}, None)

        yielded, emitted = run_turn(make_turn(self.harness, digest="user: earlier ask\nassistant: earlier answer",
                                             rebuilt=True), feed)
        sent = self.pool.connection.calls[0][1]["input"][0]["text"]
        self.assertIn("<aida_prior_context>", sent)
        self.assertIn("earlier ask", sent)
        notices = [row for row in yielded if row.get("type") == "notice"] + \
                  [row for row in emitted if row.get("type") == "notice"]
        self.assertTrue(any(REBUILD_NOTICE in str(row.get("notice")) for row in notices))
        self.assertNotIn("thread/resume", self.pool.connection.methods())

    def test_an_empty_prompt_never_reaches_the_child(self) -> None:
        with self.assertRaises(InferenceError):
            make_turn(self.harness, prompt="   ")

    # -- approvals -----------------------------------------------------------

    def _command_card(self) -> tuple[CodexTurn, dict, list]:
        turn = make_turn(self.harness)
        cards: list[dict] = []
        replies: list = []

        def reply(result=None, error=None) -> None:
            replies.append({"result": result, "error": error})

        turn.receive("item/commandExecution/requestApproval",
                     {"threadId": turn.thread_id, "itemId": "item-9", "turnId": "turn-1",
                      "command": ["python", "-m", "pytest"], "reason": "run the tests"}, reply)
        cards.append(turn._pending[list(turn._pending)[0]].card(turn.thread_id, "turn-1"))
        return turn, cards[0], replies

    def test_command_approval_card_names_its_kind_and_command(self) -> None:
        turn = make_turn(self.harness)
        parked: list = []
        turn.receive("item/commandExecution/requestApproval",
                     {"threadId": turn.thread_id, "itemId": "item-9",
                      "command": ["python", "-m", "pytest"]}, lambda **kw: parked.append(kw))
        self.assertEqual(turn._translate("turn/started", {"turnId": "turn-1"}),
                         [{"type": "turn", "turn_id": "turn-1", "state": "started"}])
        card = None
        for item in turn.events.queue:
            if isinstance(item, dict) and "approval" in item:
                card = item["approval"].card(turn.thread_id, "turn-1")
        self.assertIsNotNone(card)
        self.assertEqual(card["kind"], "command")
        self.assertEqual(card["decisions"], ["accept", "acceptForSession", "decline", "cancel"])
        self.assertIn("pytest", card["detail"])
        self.assertEqual(card["run_id"] if "run_id" in card else card["approval_id"], card["approval_id"])

    def test_accept_for_session_is_replied_verbatim(self) -> None:
        turn, card, replies = self._command_card()
        self.assertTrue(turn.resolve(card["approval_id"], True, decision="acceptForSession"))
        self.assertEqual(replies, [{"result": {"decision": "acceptForSession"}, "error": None}])

    def test_a_denial_replies_decline_not_an_invention(self) -> None:
        turn, card, replies = self._command_card()
        self.assertTrue(turn.resolve(card["approval_id"], False))
        self.assertEqual(replies[0]["result"], {"decision": "decline"})

    def test_answering_twice_is_refused_and_replies_once(self) -> None:
        turn, card, replies = self._command_card()
        turn.resolve(card["approval_id"], True, decision="accept")
        self.assertFalse(turn.resolve(card["approval_id"], True, decision="accept"))
        self.assertEqual(len(replies), 1)

    def test_a_file_change_answer_is_a_bare_word(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        turn.receive("item/fileChange/requestApproval",
                     {"threadId": turn.thread_id, "itemId": "item-3", "startedAtMs": 1,
                      "grantRoot": str(self.tmp)}, lambda **kw: replies.append(kw))
        card_id = list(turn._pending)[0]
        turn.resolve(card_id, True)
        self.assertEqual(replies[0]["result"], "accept")

    def test_an_approval_for_another_thread_is_refused_without_answering(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        turn.receive("item/commandExecution/requestApproval",
                     {"threadId": "someone-elses-thread", "itemId": "item-9",
                      "command": ["rm", "-rf", "/"]}, lambda **kw: replies.append(kw))
        self.assertEqual(len(replies), 1, "the child is told no, rather than left holding a request")
        self.assertIsNone(replies[0].get("result"), "no decision of the operator's may be spoken for another thread")
        self.assertIn("another conversation", replies[0]["error"]["message"])
        self.assertEqual(turn._pending, {})

    def test_an_expired_approval_is_cancelled_not_left_running(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        turn.receive("item/commandExecution/requestApproval",
                     {"threadId": turn.thread_id, "itemId": "item-9", "command": ["make"]},
                     lambda **kw: replies.append(kw))
        item = turn._pending[list(turn._pending)[0]]
        item.deadline = time.monotonic() - 1
        self.assertEqual(turn._expire(), [item.id])
        self.assertEqual(replies[0]["result"], {"decision": "cancel"})

    def test_abandon_cancels_everything_still_parked(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        for index in range(3):
            turn.receive("item/commandExecution/requestApproval",
                         {"threadId": turn.thread_id, "itemId": f"item-{index}",
                          "command": ["make"]}, lambda **kw: replies.append(kw))
        turn.abandon()
        self.assertEqual(len(replies), 3)
        self.assertTrue(all(row["result"] == {"decision": "cancel"} for row in replies))

    def test_a_permissions_grant_is_never_invented(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        turn.receive("item/permissions/requestApproval",
                     {"threadId": turn.thread_id, "itemId": "item-5"}, lambda **kw: replies.append(kw))
        card_id = list(turn._pending)[0]
        self.assertFalse(turn.resolve(card_id, True))
        self.assertEqual(replies, [], "AIDA must not name a permission profile the child never offered")

    def test_a_question_answer_uses_the_answered_shape(self) -> None:
        turn = make_turn(self.harness)
        replies: list = []
        turn.receive("item/tool/requestUserInput",
                     {"threadId": turn.thread_id, "itemId": "item-7", "isBlocking": True,
                      "questions": [{"id": "q1", "question": "Which branch?", "header": "Branch",
                                     "options": [{"label": "main"}, {"label": "next"}]}]},
                     lambda **kw: replies.append(kw))
        card_id = list(turn._pending)[0]
        self.assertTrue(turn.answer_questions(card_id, {"q1": ["next"]}))
        self.assertEqual(replies, [], "the answer travels with the decision, never before it")
        self.assertTrue(turn.resolve(card_id, True))
        self.assertEqual(replies[0]["result"], {"answers": {"q1": {"answers": ["next"]}}})
        self.assertTrue(turn.answer_questions("never-parked", {"q1": ["x"]}) is False)

    def test_a_stop_verb_never_leaves_the_child_uninterrupted(self) -> None:
        turn = make_turn(self.harness, job=FakeJob(fail_after=2))
        emitted: list = []
        stream = turn.stream(None, [], 1024, emitted.append)
        with self.assertRaises(InferenceCancelled):
            list(stream)
        self.assertIn("turn/interrupt", self.pool.connection.methods())
        self.assertEqual(self.pool.connection.methods().count("turn/start"), 1,
                         "a cancelled turn must never be resent")

    def test_a_dead_connection_is_reported_and_never_replayed(self) -> None:
        connection: FakeConnection = self.pool.connection
        connection.replies["turn/start"] = {"turnId": "turn-1"}
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)

        def die() -> None:
            time.sleep(0.1)
            connection.alive = False
            connection.death_notice = "The Codex connection ended (exit 1): broken pipe"

        threading.Thread(target=die, daemon=True).start()
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        self.assertIn("connection ended", str(caught.exception))
        self.assertEqual(connection.methods().count("turn/start"), 1)

    def test_an_event_budget_stops_a_runaway_child(self) -> None:
        previous = harness_module.MAX_EVENTS_PER_TURN
        harness_module.MAX_EVENTS_PER_TURN = 3
        try:
            turn = make_turn(self.harness)

            def feed(target: CodexTurn) -> None:
                for index in range(40):
                    target.receive("item/agentMessage/delta", {"delta": f"tok{index} "}, None)

            stream = turn.stream(None, [], 1024, lambda event: None)
            feed(turn)
            with self.assertRaises(InferenceError) as caught:
                for _ in stream:
                    pass
            self.assertIn("event budget", str(caught.exception))
            self.assertIn("turn/interrupt", self.pool.connection.methods())
        finally:
            harness_module.MAX_EVENTS_PER_TURN = previous

    def test_a_time_budget_interrupts_rather_than_hangs(self) -> None:
        previous = harness_module.TURN_SECONDS
        harness_module.TURN_SECONDS = 0.2
        try:
            turn = make_turn(self.harness)
            turn.started = time.monotonic() - 5
            stream = turn.stream(None, [], 1024, lambda event: None)
            with self.assertRaises(InferenceError) as caught:
                list(stream)
            self.assertIn("time limit", str(caught.exception))
            self.assertIn("turn/interrupt", self.pool.connection.methods())
        finally:
            harness_module.TURN_SECONDS = previous

    # -- what the child reports, not only what it answers --------------------

    def test_steps_usage_goal_and_limits_all_reach_the_stream(self) -> None:
        turn = make_turn(self.harness)

        def feed(target: CodexTurn) -> None:
            target.receive("item/started", {"threadId": target.thread_id, "item": {
                "type": "commandExecution", "id": "item-1", "command": ["ls"], "cwd": "/tmp"}}, None)
            target.receive("item/commandExecution/outputDelta", {"itemId": "item-1", "delta": "a\nb\n"}, None)
            target.receive("item/completed", {"threadId": target.thread_id, "item": {
                "type": "commandExecution", "id": "item-1", "command": ["ls"], "exitCode": 0,
                "aggregatedOutput": "a\nb"}}, None)
            target.receive("item/fileChange/patchUpdated", {"itemId": "item-2",
                                                            "diff": "--- a\n+++ b\n+x"}, None)
            target.receive("thread/tokenUsage/updated", {"threadId": target.thread_id, "tokenUsage": {
                "total": {"inputTokens": 4000, "outputTokens": 200, "totalTokens": 4200}}}, None)
            target.receive("thread/goal/updated", {"threadId": target.thread_id, "goal": {
                "objective": "ship the harness", "tokenBudget": 9000, "status": "active"}}, None)
            target.receive("turn/completed", {"status": "completed"}, None)

        yielded, emitted = run_turn(turn, feed)
        kinds = [row.get("type") for row in yielded] + [row.get("type") for row in emitted]
        self.assertIn("tool", kinds)
        self.assertIn("usage", kinds)
        self.assertIn("goal", kinds)
        tool_rows = [row for row in [*yielded, *emitted] if row.get("type") == "tool"]
        self.assertTrue(any("ls" in json.dumps(row) for row in tool_rows))
        usage = [row for row in [*yielded, *emitted] if row.get("type") == "usage"]
        self.assertTrue(usage)

    def test_a_turn_the_cli_reports_failed_is_not_a_clean_answer(self) -> None:
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("turn/completed", {"status": "failed", "error": "model rejected the prompt"}, None)
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        self.assertIn("model rejected the prompt", str(caught.exception))
        self.assertNotIn("usage", str(caught.exception),
                         "a failure with no meter answer must not borrow one for an explanation")

    def test_a_spent_meter_turn_says_usage_instead_of_a_mystery_failure(self) -> None:
        # This is the sentence the plan owes him: a turn that never ran because usage is out must not
        # arrive as "the turn failed", because that reads like an AIDA bug he has to go and fix.
        self.pool.connection.replies["account/rateLimits/read"] = meter(spent=True)
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("turn/completed", {"status": "failed"}, None)
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        said = str(caught.exception)
        self.assertIn("out of usage", said)
        self.assertIn("5-hour limit is spent", said)
        self.assertIn("resets in 2h 0m", said)
        self.assertIn("1 reset credit", said)
        self.assertNotIn("Codex reported the turn failed", said)
        self.assertEqual(self.pool.connection.methods().count("turn/start"), 1,
                         "a plan that is out of usage is never retried")

    def test_a_meter_the_turn_already_saw_answers_without_a_second_call(self) -> None:
        spent = meter(spent=True)
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("account/rateLimits/updated", {"rateLimits": spent["rateLimits"]}, None)
        turn.receive("turn/completed", {"status": "failed"}, None)
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        self.assertIn("out of usage", str(caught.exception))
        self.assertNotIn("account/rateLimits/read", self.pool.connection.methods(),
                         "a meter the child already pushed must not be asked for again")

    def test_a_meter_with_room_does_not_become_the_explanation(self) -> None:
        self.pool.connection.replies["account/rateLimits/read"] = meter(spent=False)
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("turn/completed", {"status": "failed", "error": "the model refused the prompt"}, None)
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        self.assertEqual(str(caught.exception), "the model refused the prompt")

    def test_a_closed_connection_is_not_relaid_as_usage(self) -> None:
        # A dead child has its own cause; the meter is not consulted, even when it would have blamed usage.
        self.pool.connection.replies["account/rateLimits/read"] = meter(spent=True)
        turn = make_turn(self.harness)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn._fail("The Codex connection ended")
        with self.assertRaises(InferenceError) as caught:
            list(stream)
        self.assertEqual(str(caught.exception), "The Codex connection ended")
        self.assertNotIn("account/rateLimits/read", self.pool.connection.methods())

    def test_a_turn_the_cli_refuses_on_a_spent_meter_names_usage(self) -> None:
        connection = self.pool.connection
        connection.replies["account/rateLimits/read"] = meter(spent=True)

        def refuse(method: str, params: dict | None = None, *, timeout: float | None = None) -> dict:
            connection.calls.append((method, dict(params or {})))
            if method == "turn/start":
                raise harness_module.RpcError("usage limit reached, retry in 2h")
            return dict(connection.replies.get(method, {}))

        connection.call = refuse
        turn = make_turn(self.harness)
        with self.assertRaises(InferenceError) as caught:
            turn.stream(None, [], 1024, lambda event: None)
        self.assertIn("out of usage", str(caught.exception))
        self.assertIn("usage limit reached", str(caught.exception))

    def test_an_unknown_notification_is_recorded_not_swallowed(self) -> None:
        turn = make_turn(self.harness)
        turn.receive("brandNewThing/happened", {"threadId": turn.thread_id}, None)
        self.assertEqual(turn.snapshot()["unhandled"], ["brandNewThing/happened"])
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("turn/completed", {"status": "completed"}, None)
        done = list(stream)[-1]
        self.assertEqual(done["metrics"]["unhandled"], 1,
                         "a turn that saw a method AIDA does not know must say so in the ledger")
        self.harness.note_unrouted()
        self.assertIn("signals", self.harness.report())

    # -- routing and the live turn -------------------------------------------

    def test_child_events_route_only_to_the_bound_turn(self) -> None:
        mine = make_turn(self.harness, thread_id="thread-mine")
        theirs = make_turn(self.harness, thread_id="thread-theirs")
        self.harness.bind("thread-mine", mine)
        self.harness.bind("thread-theirs", theirs)
        self.harness.route("item/agentMessage/delta", {"threadId": "thread-mine", "delta": "only mine"}, None)
        self.assertEqual(list(mine.events.queue)[-1]["text"], "only mine")
        self.assertTrue(theirs.events.empty())
        self.harness.route("item/agentMessage/delta", {"threadId": "unbound-thread", "delta": "x"}, None)
        self.assertTrue(any("unbound-thread" in json.dumps(row) for row in self.harness.note_unrouted()))
        self.harness.unbind("thread-mine", mine)
        self.harness.unbind("thread-theirs", theirs)

    def test_steer_and_interrupt_only_touch_a_live_turn(self) -> None:
        cold = self.harness.steer(ACCOUNT, "thread-none", "go left instead")
        self.assertFalse(cold["ok"])
        self.assertIn("nothing is running", cold["notice"].lower())
        self.assertIn("steer", cold["notice"].lower())
        cold_stop = self.harness.interrupt(ACCOUNT, "thread-none")
        self.assertFalse(cold_stop["ok"])
        self.assertEqual(self.pool.connection.methods(), [],
                         "a steer for a thread that is not running must not reach a child")
        turn = make_turn(self.harness, thread_id="thread-live")
        turn.turn_id = "turn-live"
        turn.server = self.pool.connection  # what stream() sets once a child is taken
        self.harness.bind("thread-live", turn)
        self.harness._live["vault-1"] = ("thread-live", ACCOUNT, str(self.harness.app_dir), self.harness._epoch)
        answer = self.harness.steer(ACCOUNT, "vault-1", "go left instead")
        self.assertTrue(answer["ok"])
        self.assertIn("turn/steer", self.pool.connection.methods())
        params = self.pool.connection.calls[-1][1]
        self.assertEqual(params["expectedTurnId"], "turn-live")
        self.assertEqual(params["threadId"], "thread-live")
        self.harness.interrupt(ACCOUNT, "vault-1")
        self.assertIn("turn/interrupt", self.pool.connection.methods())
        # The child's own id is not a route key: it resolves nothing, so a caller cannot name a thread
        # it does not hold a conversation for. This is the mismatch the rail once shipped with, and the
        # steer then failed with "nothing is running" while a turn genuinely was.
        before = list(self.pool.connection.methods())
        wrong_space = self.harness.steer(ACCOUNT, "thread-live", "go left instead")
        self.assertFalse(wrong_space["ok"])
        self.assertEqual(before, self.pool.connection.methods(),
                         "a steer keyed by the child thread id must not reach a child")
        # A turn bound before the child answered has no id yet: the prompt is kept, never resent.
        turn.turn_id = ""
        too_early = self.harness.steer(ACCOUNT, "vault-1", "go left instead")
        self.assertFalse(too_early["ok"])
        self.assertIn("stays queued", too_early["notice"])
        # Stopping that same turn is AIDA's own act, not a message to the child: claiming "Codex was
        # told" would credit the child with a call it never received.
        methods_before_stop = list(self.pool.connection.methods())
        early_stop = self.harness.interrupt(ACCOUNT, "vault-1")
        self.assertTrue(early_stop["ok"])
        self.assertIn("had not reached Codex yet", early_stop["notice"])
        self.assertEqual(methods_before_stop, self.pool.connection.methods(),
                         "an interrupt for a turn the child never took must not reach a child")
        turn.turn_id = "turn-live"
        # Another row's home cannot be steered from this one.
        self.harness._live["vault-1"] = ("thread-live", "other-row", str(self.harness.app_dir), self.harness._epoch)
        other_row = self.harness.steer(ACCOUNT, "vault-1", "go left instead")
        self.assertFalse(other_row["ok"])
        self.assertIn("different Codex row", other_row["notice"])
        self.harness._live["vault-1"] = ("thread-live", ACCOUNT, str(self.harness.app_dir), self.harness._epoch)
        self.harness.unbind("thread-live", turn)


class Reconstruction(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-digest-"))

    def test_digest_keeps_words_and_reduces_steps(self) -> None:
        # A saved vault row stores its words under `text`, a live message under `content`; both
        # must survive, or a rebuild arrives with nothing to remember.
        thread = {"folder": "/Users/operator/code/app", "messages": [
            {"role": "user", "text": "Make the rail load faster."},
            {"role": "assistant", "content": "I will measure first.", "engine": "codex",
             "tools": [{"tool": "command_run", "status": "ok", "detail": "pytest -q"},
                       {"tool": "code_edit_propose", "status": "applied", "detail": "rail.tsx"}]},
            {"role": "user", "text": "Now the second part."}]}
        digest, dropped = build_digest(thread)
        self.assertIn("Make the rail load faster.", digest)
        self.assertIn("I will measure first.", digest)
        self.assertIn("work area: /Users/operator/code/app", digest)
        self.assertIn("command_run", digest)
        self.assertIn("rail.tsx", digest)
        self.assertNotIn("+++ b", digest)
        self.assertEqual(dropped, [])

    def test_a_budget_drops_oldest_and_says_how_many(self) -> None:
        thread = {"messages": [{"role": "user", "text": f"line {index} " * 40} for index in range(60)]}
        digest, _ = build_digest(thread, limit=1200)
        self.assertLessEqual(len(digest.encode()), 2000)
        self.assertIn("older line(s) dropped", digest)
        self.assertIn("line 59", digest)

    def test_use_thread_reuses_only_within_the_same_epoch(self) -> None:
        harness, _ = make_harness(self.tmp)
        first = harness.use_thread(ACCOUNT, cwd=self.tmp, vault_thread_id="vault-1", model="")
        self.assertTrue(first["thread_id"])
        second = harness.use_thread(ACCOUNT, cwd=self.tmp, vault_thread_id="vault-1", model="")
        self.assertFalse(second["rebuilt"])
        self.assertEqual(second["thread_id"], first["thread_id"])
        # A different child would not recognise the id, so the epoch invalidates the binding.
        harness._epoch = "rotated"
        third = harness.use_thread(ACCOUNT, cwd=self.tmp, vault_thread_id="vault-1", model="",
                                  thread={"messages": [{"role": "user", "text": "continue"}]})
        self.assertTrue(third["rebuilt"])
        self.assertIn("continue", third["digest"])

    def test_reconstruction_never_replays_a_command(self) -> None:
        """Rebuilding may name what happened; it must not re-issue it."""
        thread = {"messages": [
            {"role": "user", "text": "delete the build cache"},
            {"role": "assistant", "text": "Done.", "tools": [{"tool": "command_run", "status": "ok",
                                                              "detail": "rm -rf .build",
                                                              "diff": "--- a/x\n+++ b/x\n-keep\n+gone"}]}]}
        digest, _ = build_digest(thread)
        self.assertIn("delete the build cache", digest)
        self.assertNotIn("+++ b/x", digest, "a recorded diff must not travel back to the model")

        harness, pool = make_harness(Path(tempfile.mkdtemp(prefix="aida-replay-")))
        turn = make_turn(harness, digest=digest, rebuilt=True)
        stream = turn.stream(None, [], 1024, lambda event: None)
        turn.receive("turn/completed", {"status": "completed"}, None)
        list(stream)
        sent = pool.connection.methods()
        for forbidden in ("command/exec", "fs/writeFile", "fs/remove", "fs/copy",
                          "thread/shellCommand", "thread/resume"):
            self.assertNotIn(forbidden, sent, f"{forbidden} would be a replay, not a reminder")
        self.assertIn("rm -rf .build", pool.connection.calls[0][1]["input"][0]["text"],
                      "the words of the earlier turn carry over so the work can continue")

    def test_a_restart_continues_the_saved_thread_from_vault_text_alone(self) -> None:
        """Option B, end to end: turn one, the vault's own row shape, then a new process.

        The second harness shares nothing with the first — no live binding, no epoch, no child —
        because that is what a restart is. What arrives must be the earlier words as text, with the
        edit itself absent and no side-effecting method on the wire.
        """
        work = Path(tempfile.mkdtemp(prefix="aida-restart-"))
        first, first_pool = make_harness(work)
        opening = first.turn(account_id=ACCOUNT, vault_thread_id="vault-1", cwd=work,
                             prompt="Rename the rail loader so the boot path is obvious.",
                             job=FakeJob(), scope="workspace-1", thread=None)
        self.assertFalse(opening.rebuilt, "a fresh conversation has nothing to rebuild")
        stream = opening.stream(None, [], 1024, lambda event: None)
        opening.receive("turn/completed", {"status": "completed"}, None)
        list(stream)
        self.assertTrue(first_pool.connection.calls[0][1]["ephemeral"],
                        "Option B: Codex keeps no transcript of its own, so every thread is ephemeral")

        # Exactly what `ThreadStore.append` writes: the user row, then the assistant row whose tool
        # carried a diff and whose own text is empty because the turn finished by acting.
        saved = {"id": "vault-1", "folder": str(work), "messages": [
            {"role": "user", "text": "Rename the rail loader so the boot path is obvious."},
            {"role": "assistant", "text": "", "tools": [
                {"tool": "code_edit_propose", "status": "applied", "detail": "rail.tsx",
                 "diff": "--- a/rail.tsx\n+++ b/rail.tsx\n-loadRail\n+loadBoot"}]},
            {"role": "assistant", "text": "It is `loadBoot` now, and the caller is updated.",
             "tools": []}]}

        second, second_pool = make_harness(work)
        resumed = second.turn(account_id=ACCOUNT, vault_thread_id="vault-1", cwd=work,
                              prompt="Now do the same for the sidebar.", job=FakeJob(),
                              scope="workspace-1", thread=saved)
        self.assertTrue(resumed.rebuilt, "a restarted conversation must say it was rebuilt")
        notices: list[dict] = []
        stream = resumed.stream(None, [], 1024, notices.append)
        resumed.receive("turn/completed", {"status": "completed"}, None)
        list(stream)
        sent = second_pool.connection.calls
        text = next(params["input"][0]["text"] for method, params in sent if method == "turn/start")
        self.assertIn("Rename the rail loader", text, "the earlier ask must survive the restart")
        self.assertIn("It is `loadBoot` now", text, "so must the answer that explained the change")
        self.assertIn("rail.tsx", text, "the file it worked on is part of what carries over")
        self.assertNotIn("+++ b/rail.tsx", text, "the recorded edit itself never travels back")
        self.assertTrue(any(REBUILD_NOTICE in str(row.get("notice")) for row in notices),
                        "the interface is told what a rebuild cannot recover")
        for forbidden in ("command/exec", "fs/writeFile", "fs/remove", "fs/copy", "thread/shellCommand",
                          "thread/resume", "thread/inject_items", "thread/revert"):
            self.assertNotIn(forbidden, [method for method, _ in sent],
                             f"{forbidden} would repeat the earlier turn's side effect")
        # Reconstruction is free on the wire: the digest rides inside the one `turn/start`, so the vendor
        # is asked for nothing to "catch up" on and the second process costs exactly what the first did.
        self.assertEqual([method for method, _ in sent],
                         [method for method, _ in first_pool.connection.calls])
        self.assertEqual([method for method, _ in sent].count("turn/start"), 1)
        self.assertEqual(second_pool.acquires, first_pool.acquires,
                         "a rebuild must not need more of the child than a first turn does")

    def test_the_context_budget_holds_for_a_thread_at_aida_storage_limits(self) -> None:
        """The cap is measured against the largest row the vault can even hold, not a small sample."""
        thread = {"folder": "/tmp/whatever", "messages": [
            {"role": "user" if index % 2 == 0 else "assistant", "text": f"line {index} " * 2000}
            for index in range(MAX_THREAD_MESSAGES)]}
        digest, _ = build_digest(thread)
        self.assertLessEqual(len(digest.encode()), MAX_DIGEST_BYTES + 120,
                             "a rebuilt prompt is bounded by AIDA's own budget, whatever the thread holds")
        self.assertIn("older line(s) dropped", digest, "and it says how much it left out")
        self.assertIn("line 239", digest, "the newest turns are what survive")


class Isolation(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-isolation-"))

    def test_a_row_with_no_home_fails_closed_instead_of_using_mine(self) -> None:
        homes = CodexHomes(self.tmp)
        with self.assertRaises(HomeError) as caught:
            homes.require("never-created")
        message = str(caught.exception)
        self.assertIn("AIDA-owned home", message)
        self.assertIn("Sign it in from Models", message)
        self.assertNotIn(str(Path.home() / ".codex"), message)

    def test_a_turn_for_an_unknown_account_names_the_fix(self) -> None:
        # The real pool, and no codex binary: resolving a row with no directory must fail before
        # anything could be spawned, so no fallback to this Mac's own login exists on this path.
        harness = CodexHarness(app_dir=self.tmp, binary=str(self.tmp / "no-such-codex"))
        with self.assertRaises(InferenceError) as caught:
            harness.turn(account_id=ACCOUNT, vault_thread_id="v1", cwd=self.tmp, prompt="hi",
                         job=FakeJob(), scope="s")
        self.assertIn("AIDA-owned home", str(caught.exception))
        self.assertFalse((self.tmp / "codex-homes" / ACCOUNT).exists())

    def test_the_child_environment_pins_its_own_home(self) -> None:
        homes = CodexHomes(self.tmp)
        home = homes.ensure(ACCOUNT)
        env = home.env()
        self.assertEqual(Path(env["CODEX_HOME"]), home.path)
        self.assertNotIn(str(Path.home() / ".codex"), json.dumps(env))
        self.assertEqual(home.path.stat().st_mode & 0o777, 0o700)

    def test_signable_only_accepts_a_private_credential(self) -> None:
        roster = self.tmp / "codex-accounts.json"
        save_rows(roster, [{"account_id": ACCOUNT, "label": "A", "created_at": "", "workspace": str(self.tmp)}])
        harness, _ = make_harness(self.tmp)
        self.assertFalse(harness.signable()["ready"])
        home = harness.homes.ensure(ACCOUNT)
        auth = home.auth_path
        auth.write_text('{"tokens": {}}')
        os.chmod(auth, 0o600)
        self.assertEqual(harness.signable()["rows"], [ACCOUNT])
        os.chmod(auth, 0o644)
        self.assertFalse(harness.signable()["ready"], "a group-readable credential is not trusted")

    def test_no_account_notice_is_the_same_sentence_the_route_shows(self) -> None:
        self.assertIn("no Codex account of its own", NO_ACCOUNT_NOTICE)
        self.assertIn("will not run a turn", NO_ACCOUNT_NOTICE)

    def test_the_roster_never_holds_a_key(self) -> None:
        path = self.tmp / "codex-accounts.json"
        save_rows(path, [{"account_id": ACCOUNT, "label": "A", "token": "secret-ish"}])
        self.assertNotIn("secret-ish", path.read_text())
        self.assertEqual([row["account_id"] for row in load_rows(path)], [ACCOUNT])


FAKE_CLI = '''#!/usr/bin/env python3
"""A Codex app-server that is only a script: answers come from aida-script.json."""
import json, os, sys, threading, time
from pathlib import Path

home = Path(os.environ.get("CODEX_HOME", "."))
spec_path = home / "aida-script.json"
spec = json.loads(spec_path.read_text()) if spec_path.is_file() else {}
seen = home / "aida-seen.jsonl"
lock = threading.Lock()


def send(message):
    with lock:
        sys.stdout.write(json.dumps(message) + "\\n")
        sys.stdout.flush()


def note(row):
    with lock:
        with seen.open("a") as handle:
            handle.write(json.dumps(row) + "\\n")


def emit_after(name):
    # The real app-server keeps serving requests while a turn is in progress. A scripted delay longer
    # than the default 20 ms is a deliberately held turn (AIDA_FIXTURE_CODEX_HOLD=N), and the live
    # steer/queue passes need the fake to read what arrives during it; a short emission stays inline so
    # a unit test sees its notification before the next request instead of racing it.
    rows = spec.get("after", {}).get(name, [])
    if not rows:
        return

    def run():
        for row in rows:
            time.sleep(float(row.get("delay", 0.02)))
            if row.get("kind") == "request":
                send({"jsonrpc": "2.0", "id": row["id"], "method": row["method"], "params": row.get("params", {})})
            else:
                send({"jsonrpc": "2.0", "method": row["method"], "params": row.get("params", {})})
    if max(float(row.get("delay", 0.02)) for row in rows) > 0.25:
        threading.Thread(target=run, daemon=True).start()
    else:
        run()


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        message = json.loads(line)
    except ValueError:
        continue
    method = message.get("method")
    request_id = message.get("id")
    if method is None and request_id is not None:
        note({"answered": request_id, "result": message.get("result"), "error": message.get("error")})
        continue
    note({"method": method, "params": message.get("params") or {}, "id": request_id})
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": request_id,
              "result": dict({"codexHome": str(home), "userAgent": "fake-codex/0.1",
                              "platform": "macos"}, **spec.get("initialize", {}))})
        emit_after("initialize")
        continue
    if message.get("method") == "initialized":
        continue
    answer = spec.get("answers", {}).get(method)
    if answer is None:
        answer = {"unimplemented": method} if spec.get("strict") else {}
    if isinstance(answer, dict) and answer.get("__error__"):
        send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601,
              "message": answer["__error__"], "data": answer.get("data")}})
    else:
        send({"jsonrpc": "2.0", "id": request_id, "result": answer})
    emit_after(method)
'''


class RealPipes(unittest.TestCase):
    """One turn through an actual child process, so framing and approvals are not mocked."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-pipes-"))
        self.binary = self.tmp / "fake-codex"
        self.binary.write_text(FAKE_CLI)
        self.binary.chmod(0o755)
        self.homes = CodexHomes(self.tmp)
        self.home = self.homes.ensure(ACCOUNT)
        (self.tmp / "work").mkdir()

    def script(self, spec: dict) -> None:
        (self.home.path / "aida-script.json").write_text(json.dumps(spec))

    def seen(self) -> list[dict]:
        path = self.home.path / "aida-seen.jsonl"
        if not path.is_file():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def build(self) -> CodexHarness:
        harness = CodexHarness(app_dir=self.tmp, binary=str(self.binary))
        harness.homes = self.homes
        harness.pool = AppServerPool(binary=str(self.binary), homes=self.homes,
                                    stderr_dir=self.tmp / "logs")
        return harness

    def test_a_full_turn_with_an_approval_round_trip_over_stdio(self) -> None:
        self.script({
            "answers": {"thread/start": {"thread": {"id": "thr-real-1", "cwd": str(self.tmp / "work")},
                                         "model": "gpt-5-codex", "sandbox": "workspace-write"},
                        "turn/start": {"turnId": "turn-real-1"}},
            "after": {"turn/start": [
                {"method": "item/commandExecution/requestApproval", "kind": "request", "id": 900,
                 "params": {"threadId": "thr-real-1", "itemId": "item-cmd", "turnId": "turn-real-1",
                            "command": ["python", "-m", "pytest", "-q"]}},
                {"method": "item/agentMessage/delta", "params": {"threadId": "thr-real-1",
                                                                 "delta": "Tests pass."}},
                {"method": "thread/tokenUsage/updated", "params": {"threadId": "thr-real-1",
                                                                   "tokenUsage": {"total": {"totalTokens": 1234}}}},
                {"method": "turn/completed", "params": {"threadId": "thr-real-1",
                                                        "turnId": "turn-real-1", "status": "completed"}},
            ]},
        })
        harness = self.build()
        bound = harness.use_thread(ACCOUNT, cwd=self.tmp / "work", vault_thread_id="vault-real")
        self.assertEqual(bound["thread_id"], "thr-real-1")
        turn = CodexTurn(harness, account_id=ACCOUNT, thread_id=bound["thread_id"],
                         cwd=self.tmp / "work", prompt="run the tests", job=FakeJob(), scope="s1")
        emitted: list[dict] = []
        stream = turn.stream(None, [], 1024, emitted.append)
        # The approval arrives as a server-to-client request while the turn is being drained, so
        # the answer is taken one event at a time rather than with list().
        events = []
        decided = False
        for event in stream:
            events.append(event)
            if not decided and any(row.get("type") == "approval" for row in emitted):
                card = next(row for row in emitted if row.get("type") == "approval")
                self.assertEqual(card["kind"], "command")
                turn.resolve(card["approval_id"], True, decision="accept")
                decided = True
        self.assertTrue(decided, "the approval never reached the run")
        self.assertIn("Tests pass.", "".join(row.get("text", "") for row in events
                                             if row.get("type") == "delta"))
        answered = [row for row in self.seen() if "answered" in row]
        self.assertEqual(answered[0]["result"], {"decision": "accept"})
        done = [row for row in events if row.get("type") == "done"]
        self.assertEqual(done[0]["metrics"]["totalTokens"], 1234)
        self.assertEqual(len([row for row in self.seen()
                              if row.get("method") == "turn/start"]), 1)
        harness.close()

    def test_the_thread_id_is_published_at_bind_time_not_by_a_notification(self) -> None:
        # Every thread-scoped rail control (goal, attach, steer) needs this id after the turn is over.
        # AIDA binds the thread itself, so the id is emitted from that bind; the script below deliberately
        # never sends `thread/started`, which is the assumption that left a live conversation with no goal.
        self.script({
            "answers": {"thread/start": {"thread": {"id": "thr-bound-1"}}, "turn/start": {"turnId": "t-1"}},
            "after": {"turn/start": [{"method": "turn/completed",
                                      "params": {"threadId": "thr-bound-1", "turnId": "t-1",
                                                 "status": "completed"}}]},
        })
        harness = self.build()
        bound = harness.use_thread(ACCOUNT, cwd=self.tmp / "work", vault_thread_id="vault-bind")
        turn = CodexTurn(harness, account_id=ACCOUNT, thread_id=bound["thread_id"],
                         cwd=self.tmp / "work", prompt="hold the thread", job=FakeJob(), scope="s1")
        emitted: list[dict] = []
        list(turn.stream(None, [], 1024, emitted.append))
        self.assertEqual(emitted[0], {"type": "thread", "thread_id": "thr-bound-1"})
        self.assertNotIn("thread/started", [row.get("method") for row in self.seen()])
        harness.close()

    def test_a_child_naming_a_foreign_home_is_refused_before_any_turn(self) -> None:
        self.script({"initialize": {"codexHome": str(Path.home() / ".codex")},
                     "answers": {"thread/start": {"thread": {"id": "nope"}}}})
        harness = self.build()
        with self.assertRaises(ServerStartError) as caught:
            harness.use_thread(ACCOUNT, cwd=self.tmp / "work", vault_thread_id="vault-x")
        self.assertIn("not AIDA", str(caught.exception))
        self.assertEqual([row for row in self.seen() if row.get("method") == "turn/start"], [])
        self.assertEqual(harness.report()["pool"]["live"], 0)
        harness.close()

    def test_a_child_with_no_work_area_runs_in_its_row_home_not_AIDA_s_own_directory(self) -> None:
        # The live rail pass counted an `app-server` whose cwd was the directory AIDA runs from, because
        # _server_for defaulted cwd to app_dir. `thread/start` takes cwd as a project root, so a roster
        # or meter connection would otherwise be able to browse AIDA's own source tree.
        self.script({"answers": {"thread/start": {"thread": {"id": "thr-cwd"}}}})
        harness = self.build()
        child = harness._server_for(ACCOUNT)
        self.assertEqual(Path(child.cwd), self.home.path)
        self.assertNotEqual(Path(child.cwd), harness.app_dir)
        self.assertEqual(Path(child.cwd).parent, self.homes.root)
        harness.close()

    def test_the_live_binding_only_names_a_thread_the_child_still_holds(self) -> None:
        # `/api/agent/threads` answers `codex_thread` from this, so the rail can only be re-armed by a
        # binding the server verifies now. A reload inside one app session keeps its thread controls;
        # after a restart, or an epoch change that killed the child, it must report no live thread
        # rather than hand the interface an id nothing answers to.
        self.script({"answers": {"thread/start": {"thread": {"id": "thr-held-1"}},
                                 "turn/start": {"turnId": "t-1"}}})
        harness = self.build()
        self.assertEqual(harness.live_thread("vault-held"), "", "an unbound conversation has no thread")
        harness.use_thread(ACCOUNT, cwd=self.tmp / "work", vault_thread_id="vault-held")
        self.assertEqual(harness.live_thread("vault-held"), "thr-held-1")
        epoch = harness._epoch
        harness._epoch = "epoch-after-a-crash"
        self.assertEqual(harness.live_thread("vault-held"), "",
                         "a thread from a dead server epoch belongs to no live child")
        harness._epoch = epoch
        self.assertEqual(harness.live_thread("vault-held"), "thr-held-1")
        harness.pool.drop(ACCOUNT)
        self.assertEqual(harness.live_thread("vault-held"), "", "the child is gone, so the binding is too")
        self.assertEqual(harness.live_thread(""), "")
        harness.close()

    def test_an_absent_method_keeps_the_cli_s_own_words(self) -> None:
        self.script({"strict": True,
                     "answers": {"thread/list": {"__error__": "unknown method: thread/list"},
                                 "model/list": {"data": [{"slug": "gpt-5-codex"}]},
                                 "threadSection/list": {"__error__": "unknown method: threadSection/list"},
                                 "skills/list": {"__error__": "unknown method: skills/list"},
                                 "hooks/list": {"__error__": "unknown method: hooks/list"},
                                 "mcpServerStatus/list": {"__error__": "no servers"},
                                 "permissionProfile/list": {"__error__": "unknown method"},
                                 "experimentalFeature/list": {"__error__": "unknown method"},
                                 "account/read": {"email": "someone@example.test"},
                                 "account/rateLimits/read": {"__error__": "unknown method"},
                                 "account/usage/read": {"__error__": "unknown method"}},
                     })
        harness = self.build()
        census = harness.census(ACCOUNT)
        probed = [row["method"] for row in census["methods"]]
        self.assertIn("thread/list", probed + census["present"] + census["absent"])
        self.assertNotIn("thread/start", probed,
                         "a capability census must stay read-only: no turn, no spend")
        self.assertTrue(any(row["method"] == "thread/list" and not row["ok"] for row in census["methods"]))
        absent = {row["method"]: row.get("notice", "") for row in census["methods"] if not row["ok"]}
        self.assertIn("thread/list", absent)
        self.assertIn("unknown method", absent["thread/list"])
        models = harness.models(ACCOUNT)
        self.assertTrue(models.get("items") or models.get("models"))
        harness.close()

    def test_no_spawn_ever_sees_the_users_own_codex_home(self) -> None:
        self.script({"answers": {"thread/start": {"thread": {"id": "thr-iso"}}}})
        harness = self.build()
        harness.use_thread(ACCOUNT, cwd=self.tmp / "work", vault_thread_id="vault-iso")
        report = harness.report()
        for child in report["pool"]["children"]:
            self.assertEqual(Path(child["home"]), self.home.path)
            self.assertNotEqual(str(self.home.path), str(Path.home() / ".codex"))
        harness.close()


class StandingConnection(unittest.TestCase):
    """M1: one child per AIDA account, reused, replaced when it dies, gone when closed.

    A `codex exec` per message would pass every transcript test while paying a cold handshake each
    time and dropping any approval that arrived in between, so these assertions count spawns, pids
    and live processes rather than answer text.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-pool-"))
        self.binary = self.tmp / "fake-codex"
        self.binary.write_text(FAKE_CLI)
        self.binary.chmod(0o755)
        self.homes = CodexHomes(self.tmp)
        self.homes.ensure(ACCOUNT)
        self.homes.ensure(OTHER)
        (self.tmp / "work").mkdir()
        self.methods: list[str] = []
        self.pool = self.build()
        self.addCleanup(self.pool.close_all)

    def build(self, **kwargs) -> AppServerPool:
        return AppServerPool(binary=str(self.binary), homes=self.homes,
                             stderr_dir=self.tmp / "logs", **kwargs)

    def acquire(self, account: str = ACCOUNT, pool: AppServerPool | None = None):
        target = pool or self.pool
        return target.acquire(account, cwd=self.tmp / "work",
                              on_event=lambda method, params, reply: self.methods.append(method))

    def seen(self, account: str = ACCOUNT) -> list[dict]:
        path = self.homes.require(account).path / "aida-seen.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.is_file() else []

    def alive(self, pid: int | None) -> bool:
        try:
            os.kill(pid, 0)
        except (ProcessLookupError, TypeError, OSError):
            return False
        return True

    def test_two_threads_on_one_account_share_a_single_child(self) -> None:
        first = self.acquire()
        second = self.acquire()
        self.assertIs(first, second, "a second acquire must not pay a second handshake")
        self.assertEqual(self.pool.report()["spawns"], 1)
        self.assertEqual(len([row for row in self.seen() if row.get("method") == "initialize"]),
                         1, "the child must be handshaked once, not once per thread")
        # A different account is a different child: an approval or a cwd belongs to one home only.
        other = self.acquire(OTHER)
        self.assertNotEqual(other.pid, first.pid)
        self.assertEqual(self.pool.report()["spawns"], 2)

    def test_the_reused_child_still_answers_for_a_second_thread(self) -> None:
        child = self.acquire()
        started = child.call("thread/start", {"cwd": str(self.tmp / "work")})
        again = child.call("thread/start", {"cwd": str(self.tmp / "work")})
        self.assertEqual(started, {})
        self.assertEqual(again, {})
        self.assertEqual(self.pool.report()["spawns"], 1)
        self.assertEqual(len([row for row in self.seen() if row.get("method") == "thread/start"]), 2)
        self.assertTrue(child.alive)

    def test_a_child_that_dies_is_replaced_not_reused(self) -> None:
        child = self.acquire()
        pid = child.pid
        child._process.kill()
        child._process.wait(timeout=10)
        self.assertFalse(child.alive)
        self.assertIsNone(self.pool.peek(ACCOUNT), "a dead child must not be handed to a run")
        replacement = self.acquire()
        self.assertIsNot(replacement, child)
        self.assertNotEqual(replacement.pid, pid)
        self.assertEqual(self.pool.report()["spawns"], 2)
        self.assertTrue(replacement.alive)

    def test_idle_teardown_and_close_leave_no_orphan_process(self) -> None:
        pool = self.build(idle_seconds=0)
        try:
            pid = self.acquire(pool=pool).pid
            self.assertTrue(self.alive(pid))
            self.assertEqual(pool.reap_idle(), [ACCOUNT])
            self.assertEqual(pool.report()["live"], 0)
            self.assertFalse(self.alive(pid), "the idle child was dropped but never terminated")
            last = self.acquire(pool=pool).pid
        finally:
            accounts = pool.close_all()
        self.assertEqual(accounts, [ACCOUNT])
        self.assertEqual(pool.report()["live"], 0)
        self.assertFalse(self.alive(last))

    def test_the_capacity_refusal_names_the_open_account_and_spawns_nothing(self) -> None:
        pool = self.build(max_children=1)
        try:
            held = self.acquire(pool=pool).pid
            with self.assertRaises(ServerStartError) as caught:
                self.acquire(OTHER, pool=pool)
            self.assertIn(ACCOUNT, str(caught.exception))
            self.assertEqual(pool.report()["spawns"], 1)
            self.assertTrue(self.alive(held), "a refusal must not disturb the connection it kept")
            self.assertEqual(self.seen(OTHER), [], "the refused account must never have been started")
        finally:
            pool.close_all()


class PermissionPins(unittest.TestCase):
    """M2: the child is denied reach AIDA has not approved, and the installed CLI is the one that says so.

    `codex features list` reports `browser_use`, `computer_use` and `in_app_browser` as
    `stable`/`true`, so an unpinned child could act on a browser no AIDA approval ever gated. The
    pins are only worth what the binary agrees to honour, and `-c` overrides accept an unknown key
    silently — so the assertions here ride `app-server --strict-config`, which names the field.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-pins-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.config = render_config()

    def test_reach_the_harness_never_approved_is_written_off(self) -> None:
        for name in ("browser_use", "browser_use_external", "browser_use_full_cdp_access",
                     "computer_use", "in_app_browser", "skill_mcp_dependency_install",
                     "skill_search", "remote_plugin", "api_key_model_discovery", "apps", "plugins"):
            self.assertIn(f"\n{name} = false", self.config, f"{name} must be pinned off")

    def test_the_vendor_keys_are_written_even_though_their_effect_was_not_measured(self) -> None:
        # Measured on the installed CLI, 3 December: four matched 30-second holds gave 115/124 rows
        # unpinned and 125/116 pinned, with the workspace path appearing 8x in both. So these lines
        # say what AIDA asks for and the binary accepts — they do not buy a reduction, and the
        # enforceable control is `PlaintextTrail` below. Do not relabel this as a privacy guarantee.
        self.assertIn("[analytics]\nenabled = false", self.config)
        self.assertIn("[otel]\nlog_user_prompt = false", self.config)
        self.assertIn("log_agent_responses = false", self.config)

    def test_the_controls_the_interface_drives_are_pinned_on(self) -> None:
        for name in ("goals", "steer", "instant_interrupt", "code_mode_interrupt",
                     "write_stdin_approval", "guardian_approval"):
            self.assertIn(f"\n{name} = true", self.config, f"{name} must stay pinned on")

    def test_the_features_table_is_written_exactly_once(self) -> None:
        # Measured: a second `[features]` table is refused as "duplicate key", which would fail
        # every launch, so an append-style edit to the pins has to be caught here.
        self.assertEqual(self.config.count("[features]"), 1)

    def real_binary(self) -> str:
        binary = harness_module._default_binary()
        if not Path(binary).is_file():
            self.skipTest(f"no Codex CLI at {binary}; set AIDA_CODEX_BIN to run this against the installed binary")
        return binary

    def test_the_installed_cli_accepts_every_pin(self) -> None:
        home = CodexHomes(self.tmp).ensure(ACCOUNT)
        self.assertEqual(strict_check(self.real_binary(), home), "",
                         "the installed CLI must recognise every field AIDA writes")

    def test_a_pin_the_cli_does_not_know_stops_the_launch(self) -> None:
        binary = self.real_binary()
        homes = CodexHomes(self.tmp)
        home = homes.ensure(ACCOUNT)
        (self.tmp / "work").mkdir(exist_ok=True)
        home.config_path.write_text(self.config.replace("browser_use = false", "browser_use_zz = false"))
        child = AppServer(binary=binary, home=home, cwd=self.tmp / "work",
                          on_event=lambda method, params, reply: None, stderr_dir=self.tmp / "logs")
        self.addCleanup(child.stop)
        with self.assertRaises(ServerStartError) as caught:
            child.start(timeout=30)
        self.assertIn("unknown configuration field", str(caught.exception),
                      "the refusal must be the CLI's own words about the field, not a generic failure")
        self.assertIsNone(child.pid, "a refused config must not leave a child running")

    def test_a_wrong_type_on_a_real_key_stops_the_launch(self) -> None:
        binary = self.real_binary()
        home = CodexHomes(self.tmp).ensure(ACCOUNT)
        (self.tmp / "work").mkdir(exist_ok=True)
        home.config_path.write_text(self.config.replace("steer = true", 'steer = "yes"'))
        child = AppServer(binary=binary, home=home, cwd=self.tmp / "work",
                          on_event=lambda method, params, reply: None, stderr_dir=self.tmp / "logs")
        self.addCleanup(child.stop)
        with self.assertRaises(ServerStartError) as caught:
            child.start(timeout=30)
        self.assertIn("invalid type", str(caught.exception))

    def test_the_gate_is_not_inventing_refusals(self) -> None:
        # The negative control: a binary that knows nothing about Codex config must still be
        # accepted, so the two refusals above are evidence about the config and not about a gate
        # that rejects everything.
        binary = self.tmp / "fake-codex"
        binary.write_text(FAKE_CLI)
        binary.chmod(0o755)
        homes = CodexHomes(self.tmp)
        homes.ensure(ACCOUNT)
        (self.tmp / "work").mkdir(exist_ok=True)
        pool = AppServerPool(binary=str(binary), homes=homes, stderr_dir=self.tmp / "logs")
        self.addCleanup(pool.close_all)
        child = pool.acquire(ACCOUNT, cwd=self.tmp / "work",
                             on_event=lambda method, params, reply: None)
        self.assertTrue(child.alive, "a fake CLI must still launch under the strict preflight")


class PlaintextTrail(unittest.TestCase):
    """M2's disk half: AIDA removes the CLI's plaintext trail rather than trusting a vendor key.

    Measured on the installed 0.171.0: `logs_2.sqlite` is created inside the AIDA home at mode 0644
    and its `logs` rows name the workspace path even with `[analytics] enabled = false` and
    `[otel] log_user_prompt = false` pinned. Option B says the encrypted vault is the only durable
    conversation store, so the removal is AIDA's own job. What the measurements did support is the
    transcript claim: `sessions/` was never created, so no rollout jsonl exists to retain.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="aida-trail-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.homes = CodexHomes(self.tmp)
        (self.tmp / "work").mkdir(exist_ok=True)

    def fake_child(self) -> AppServer:
        binary = self.tmp / "fake-codex"
        binary.write_text(FAKE_CLI)
        binary.chmod(0o755)
        return AppServer(binary=str(binary), home=self.homes.ensure(ACCOUNT), cwd=self.tmp / "work",
                         on_event=lambda method, params, reply: None, stderr_dir=self.tmp / "logs")

    def test_only_the_diagnostic_files_go_and_nothing_else(self) -> None:
        home = self.homes.ensure(ACCOUNT)
        (home.path / "logs_2.sqlite").write_text("plaintext rows")
        (home.path / "logs_2.sqlite-wal").write_text("half-written rows")
        (home.path / "logs_2.sqlite-shm").write_text("index")
        (home.path / "state_5.sqlite").write_text("cli state")
        (home.path / "installation_id").write_text("uuid")
        credential = home.path / "auth.json"
        credential.write_text("{}")
        credential.chmod(0o600)
        self.assertEqual(home.prune_diagnostics(),
                         ["logs_2.sqlite", "logs_2.sqlite-shm", "logs_2.sqlite-wal"])
        self.assertEqual(sorted(row.name for row in home.path.iterdir()),
                         ["auth.json", "config.toml", "installation_id", "state_5.sqlite"])
        self.assertTrue(home.has_credential(), "pruning must never touch the sign-in file")

    def test_a_stop_prunes_the_home_it_owns(self) -> None:
        child = self.fake_child()
        home = child.home
        (home.path / "logs_2.sqlite").write_text("from the child")
        self.assertEqual(child.start(timeout=30), child.server_info)
        # The start sweep is the honest version of "no leftovers from a crashed child", so the
        # re-seeded file is what the teardown has to remove.
        (home.path / "logs_2.sqlite").write_text("from the child")
        child.stop()
        self.assertEqual(list(home.path.glob("logs_2.sqlite*")), [])
        self.assertTrue(home.config_path.is_file(), "the home stays usable for the next turn")

    def test_the_report_names_what_was_removed(self) -> None:
        child = self.fake_child()
        home = child.home
        (home.path / "logs_2.sqlite").write_text("left by an earlier crash")
        self.addCleanup(child.stop)
        self.assertEqual(child.report().get("diagnostics_pruned"), None)
        child.start(timeout=30)
        # Absence-before is the control for the claim above; a sweep that never ran and one that
        # found nothing must not read the same.
        self.assertEqual(child.report()["diagnostics_pruned"], ["logs_2.sqlite"])
        self.assertFalse((home.path / "logs_2.sqlite").exists())

    def test_the_installed_cli_writes_a_trail_that_a_teardown_removes(self) -> None:
        binary = harness_module._default_binary()
        if not Path(binary).is_file():
            self.skipTest(f"no Codex CLI at {binary}; set AIDA_CODEX_BIN to measure the real home")
        home = self.homes.ensure(ACCOUNT)
        child = AppServer(binary=binary, home=home, cwd=self.tmp / "work",
                          on_event=lambda method, params, reply: None, stderr_dir=self.tmp / "logs")
        self.addCleanup(child.stop)
        child.start(timeout=90)
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and not list(home.path.glob("logs_2.sqlite*")):
            time.sleep(0.5)
        if not list(home.path.glob("logs_2.sqlite*")):
            self.skipTest("this CLI build wrote no logs_2 in the hold, so there is nothing to prune")
        child.stop()
        self.assertEqual(list(home.path.glob("logs_2.sqlite*")), [],
                         "a stopped home must not keep a plaintext trail")
        self.assertFalse((home.path / "sessions").exists(),
                         "no rollout directory should ever appear under Option B")


if __name__ == "__main__":
    unittest.main()
