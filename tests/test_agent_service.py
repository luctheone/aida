"""Durable agent runs: replayable events, parked approvals, encrypted threads, unattended scope."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

from backend import agent_service
from backend.agent_service import AgentService, EventLog, attendance, clamshell_open
from backend.codex_provider import CodexConfig, CodexProvider
from backend.local_inference import Generation, InferenceError
from backend.memory import Vault
from backend.tools import ToolPermissions

PASSPHRASE = "local test vault passphrase 12"
FINAL_TURN = [{"type": "delta", "text": "Reading is done."}, {"type": "done", "metrics": {"output_tokens": 4}}]


def tool_call(name: str, arguments: dict, call_id: str = "call-1") -> dict:
    return {"type": "tool_calls", "calls": [
        {"type": "function", "id": call_id, "function": {"name": name, "arguments": arguments}}]}


class FakeProvider:
    kind = "endpoint:fake"

    def __init__(self, turns: list[list[dict]], *, capabilities: set[str] | None = None) -> None:
        self.turns = [list(turn) for turn in turns]
        self.capabilities = {"tools"} if capabilities is None else capabilities
        self.config = SimpleNamespace(model="fake-model", context_tokens=8192)
        self._guard = threading.Lock()

    def agent_capabilities(self, job: Generation) -> set[str]:
        return set(self.capabilities)

    def stream(self, messages, output_tokens, job, *, tools=()):
        assert isinstance(tools, list)
        job.stage = "generating"
        with self._guard:
            turn = self.turns.pop(0) if self.turns else FINAL_TURN
        for event in turn:
            yield event


class FakeHost:
    """The pieces AgentService actually touches on the server object."""

    def __init__(self, vault: Vault | None) -> None:
        self.app_dir = Path(tempfile.mkdtemp(prefix="aida-agent-test-"))
        self.guard = threading.RLock()
        self.active_vault = vault
        self.last_activity = time.monotonic()


def permissions(**flags: bool) -> ToolPermissions:
    values = {"tools_enabled": True, "browser_use": True, "command_run": True}
    values.update(flags)
    return ToolPermissions(**values, read_roots=[], edit_roots=[], selected_folder=None)


def wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.03)
    return False


class ServiceTestCase(unittest.TestCase):
    def setUp(self) -> None:
        # These tests prove run behaviour, not the state of whoever's Mac is running the suite:
        # a closed lid here would silently withdraw every tool surface and rewrite the outcomes.
        lid = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", lid)
        screen = dict(agent_service._screen_state)
        self.addCleanup(lambda: agent_service._screen_state.update(screen))
        agent_service._screen_state.update({"value": None, "at": 0.0})
        self.vault = Vault(Path(tempfile.mkdtemp(prefix="aida-agent-vault-")) / "vault.sqlite3")
        self.vault.create(PASSPHRASE)
        self.host = FakeHost(self.vault)
        self.service = AgentService(self.host)

    def start(self, provider: FakeProvider, *, prompt: str = "open the page",
              perms: ToolPermissions | None = None, targets: dict[str, str] | None = None,
              thread_id: str | None = None, request_id: str | None = None, **extra) -> tuple[dict, str]:
        scope = "test-generation"
        chosen = {"browser": "tab-1"} if targets is None else targets
        thread = thread_id or self.service.threads.create(
            title="Test thread", scope=scope, responder=provider.kind, model="fake-model")["id"]
        if chosen:
            # The wrapper's live mirror is what makes a shared surface real to a run.
            self.service.targets.publish(chosen)
        task = self.service.start(
            session_id=thread, prompt=prompt, messages=[{"role": "user", "content": prompt}],
            provider=provider, config=provider.config,
            permissions=perms or permissions(), targets=chosen,
            scope=scope, output_tokens=256, request_id=request_id, **extra)
        return task.snapshot(), thread

    def finish(self, run_id: str, timeout: float = 6.0) -> dict:
        task = self.service.get(run_id)
        assert wait_for(lambda: task.job.finished.is_set(), timeout), "the run never released its job"
        return task.snapshot()


class EventLogTests(unittest.TestCase):
    def test_events_are_numbered_and_replayable_from_a_cursor(self) -> None:
        log = EventLog()
        first = log.append({"type": "delta", "text": "a"})
        second = log.append({"type": "delta", "text": "b"})
        self.assertEqual((first["seq"], second["seq"]), (1, 2))
        rows, next_seq, closed, gap = log.since(1)
        self.assertEqual([row["seq"] for row in rows], [2])
        self.assertEqual((next_seq, closed, gap), (2, False, False))

    def test_a_trimmed_log_reports_a_gap_instead_of_lying_about_replay(self) -> None:
        log = EventLog(limit=3)
        for index in range(6):
            log.append({"type": "delta", "text": str(index)})
        rows, next_seq, _, gap = log.since(0)
        self.assertEqual([row["seq"] for row in rows], [4, 5, 6])
        self.assertEqual(next_seq, 6)
        self.assertTrue(gap)
        self.assertFalse(log.since(4)[3])

    def test_a_waiter_wakes_when_the_log_closes(self) -> None:
        log = EventLog()
        log.append({"type": "delta", "text": "a"})
        threading.Timer(0.1, log.close).start()
        started = time.monotonic()
        rows, _, closed, _ = log.wait(1, timeout=4.0)
        self.assertTrue(closed)
        self.assertEqual(rows, [])
        self.assertLess(time.monotonic() - started, 2.0)

    def test_a_waiter_wakes_when_a_new_event_arrives(self) -> None:
        log = EventLog()
        threading.Timer(0.1, lambda: log.append({"type": "delta", "text": "later"})).start()
        rows, next_seq, _, _ = log.wait(0, timeout=4.0)
        self.assertEqual([row["text"] for row in rows], ["later"])
        self.assertEqual(next_seq, 1)


class RunTests(ServiceTestCase):
    def test_a_run_finishes_with_no_client_attached_and_saves_its_thread(self) -> None:
        meta, thread = self.start(FakeProvider([FINAL_TURN]))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "completed")
        self.assertTrue(self.service.get(meta["run_id"]).job.finished.is_set())
        body = "".join(event["text"] for event in self.service.events(
            meta["run_id"], 0, timeout=0)["events"] if event["type"] == "delta")
        self.assertEqual(body, "Reading is done.")
        saved = self.service.threads.get(thread)
        self.assertEqual([row["role"] for row in saved["messages"]], ["user", "assistant"])
        self.assertEqual(saved["messages"][1]["text"], "Reading is done.")
        self.assertEqual(saved["messages"][1]["state"], "completed")
        self.assertEqual(saved["runs"], [meta["run_id"]])
        self.assertNotIn(thread, [row["id"] for row in self.vault.search("Reading")["results"]])
        self.assertEqual(self.vault.state()["nodes"], [])

    def test_the_log_opens_with_meta_and_closes_with_end(self) -> None:
        meta, _ = self.start(FakeProvider([FINAL_TURN]))
        self.finish(meta["run_id"])
        payload = self.service.events(meta["run_id"], 0, timeout=0)
        types = [event["type"] for event in payload["events"]]
        self.assertEqual(types[0], "meta")
        self.assertEqual(types[-1], "end")
        self.assertTrue(payload["closed"])
        self.assertFalse(payload["gap"])
        self.assertEqual(payload["cursor"], len(types))

    def test_a_late_client_replays_only_what_it_missed(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})], FINAL_TURN]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        first = self.service.events(run_id, 0, timeout=0)
        cursor = first["cursor"]
        self.assertIn("approval", [event["type"] for event in first["events"]])
        approval_id = self.service.get(run_id).snapshot()["pending_approval"]["approval_id"]
        self.service.decide(run_id, approval_id, False)
        self.finish(run_id)
        second = self.service.events(run_id, cursor, timeout=0)
        self.assertTrue(all(event["seq"] > cursor for event in second["events"]))
        self.assertIn("approval_resolved", [event["type"] for event in second["events"]])
        self.assertNotIn("meta", [event["type"] for event in second["events"]])

    def test_a_wait_blocks_at_the_tail_until_the_run_settles(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})], FINAL_TURN]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        caught_up = self.service.events(run_id, 0, timeout=0)
        self.assertFalse(caught_up["closed"])
        started = time.monotonic()
        parked = self.service.events(run_id, caught_up["cursor"], timeout=0.4)
        self.assertGreaterEqual(time.monotonic() - started, 0.35)
        self.assertEqual(parked["events"], [])
        self.assertFalse(parked["closed"])
        self.service.decide(run_id, self.service.get(run_id).snapshot()["pending_approval"]["approval_id"], False)
        self.finish(run_id)
        tailed = self.service.events(run_id, parked["cursor"], timeout=4.0)
        self.assertTrue(tailed["closed"])
        self.assertEqual(tailed["run"]["state"], "completed")
        self.assertIn("approval_resolved", [event["type"] for event in tailed["events"]])

    def test_an_unknown_run_says_so_instead_of_hanging(self) -> None:
        payload = self.service.events("no-such-run", 0, timeout=0.2)
        self.assertTrue(payload["unknown"])
        self.assertEqual(payload["events"], [])

    def test_a_responder_without_tools_fails_the_run_instead_of_chatting(self) -> None:
        meta, _ = self.start(FakeProvider([FINAL_TURN], capabilities=set()))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "failed")
        self.assertIn("carries AIDA tools", snapshot["error"])

    def test_the_real_codex_provider_refuses_tools_without_leaking_an_exception_name(self) -> None:
        """The shipped plan responder has no tool declarations; the run must say so in plain words."""
        scratch = Path(tempfile.mkdtemp(prefix="aida-codex-cap-"))
        provider = CodexProvider(CodexConfig(binary=str(scratch / "absent-codex")),
                                 work_dir=scratch, data_dir=scratch)
        provider.kind = "codex"  # only the thread row needs a name; the service picks the responder itself
        meta, _ = self.start(provider)
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "failed")
        self.assertIn("Choose a responder that carries AIDA tools", snapshot["error"])
        self.assertNotIn("AttributeError", snapshot["error"])

    def test_a_provider_failure_is_recorded_and_the_thread_keeps_it(self) -> None:
        class Broken(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                raise InferenceError("The responder stopped answering")
                yield  # pragma: no cover

        meta, thread = self.start(Broken([FINAL_TURN]), prompt="why")
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "failed")
        self.assertIn("stopped answering", snapshot["error"])
        saved = self.service.threads.get(thread)
        self.assertIn("stopped answering", saved["messages"][1]["error"])
        self.assertTrue(self.service.get(meta["run_id"]).job.finished.is_set())

    def test_a_hosted_run_starts_while_local_models_are_off(self) -> None:
        # The service never touches the runtime's single local-model slot, so this holds even
        # with a host whose inference would refuse: absence of the attribute proves the seam.
        host = SimpleNamespace(app_dir=self.host.app_dir, guard=self.host.guard,
                               active_vault=self.vault, last_activity=time.monotonic())
        service = AgentService(host)
        thread = service.threads.create(title="Hosted", scope="g", responder="codex", model="gpt")["id"]
        service.targets.publish({"browser": "tab-1"})
        task = service.start(session_id=thread, prompt="hi", messages=[{"role": "user", "content": "hi"}],
                             provider=FakeProvider([FINAL_TURN]), config=FakeProvider([FINAL_TURN]).config,
                             permissions=permissions(), targets={"browser": "tab-1"}, scope="g", output_tokens=256)
        assert wait_for(lambda: service.get(task.id).terminal), "the run never settled"
        self.assertEqual(task.snapshot()["state"], "completed")
        self.assertEqual(task.snapshot()["reasons"], ["You are at this Mac."])

    def test_the_same_request_id_never_starts_twice(self) -> None:
        blocked = threading.Event()

        class Slow(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                blocked.wait(4.0)
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, thread = self.start(Slow([FINAL_TURN]), request_id="retry-run-1")
        again = self.service.start(session_id=thread, prompt="same", messages=[{"role": "user", "content": "same"}],
                                   provider=Slow([FINAL_TURN]), config=Slow([FINAL_TURN]).config,
                                   permissions=permissions(), targets={}, scope="test-generation",
                                   output_tokens=256, request_id="retry-run-1")
        self.assertEqual(again.id, meta["run_id"])
        self.assertEqual(len(self.service.list()), 1)
        blocked.set()
        self.assertEqual(self.finish(meta["run_id"])["state"], "completed")

    def test_a_bad_request_id_is_refused(self) -> None:
        with self.assertRaises(InferenceError):
            self.service.start(session_id="t", prompt="x", messages=[], provider=FakeProvider([FINAL_TURN]),
                               config=SimpleNamespace(model="m", context_tokens=8192),
                               permissions=permissions(), targets={}, scope="s", output_tokens=64,
                               request_id="no")

    def test_the_accounting_hook_fires_once_with_the_final_state(self) -> None:
        seen = []
        meta, _ = self.start(FakeProvider([FINAL_TURN]), account=lambda state, run: seen.append(
            (state, run.responder, run.model, len(run.answer), bool(run.usage))))
        self.finish(meta["run_id"])
        self.assertEqual(seen, [("completed", "endpoint:fake", "fake-model", 16, True)])
        self.finish(meta["run_id"])
        self.assertEqual(len(seen), 1, "a second read must not bill the turn again")

    def test_a_failed_run_is_accounted_as_failed_with_its_error(self) -> None:
        seen = []
        meta, _ = self.start(FakeProvider([[{"type": "error", "error": "the responder went away"}]]),
                             account=lambda state, run: seen.append((state, run.error)))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "failed")
        self.assertEqual(seen, [("failed", snapshot["error"])])

    def test_a_finished_run_carries_its_answer_in_the_snapshot(self) -> None:
        # A client that re-attaches after the log trimmed its deltas still gets the text.
        meta, _ = self.start(FakeProvider([FINAL_TURN]))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["answer"], "Reading is done.")
        self.assertEqual(snapshot["answer_chars"], len(snapshot["answer"]))

    def test_status_reports_the_live_run_and_the_shared_surfaces(self) -> None:
        hold = threading.Event()

        class Slow(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                job.stage = "running a tool"
                hold.wait(4.0)
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, thread = self.start(Slow([FINAL_TURN]))
        self.assertTrue(wait_for(lambda: any(row["stage"] == "running a tool"
                                             for row in self.service.status()["stages"])))
        status = self.service.status()
        self.assertEqual(status["stages"][0]["stage"], "running a tool")
        self.assertEqual(status["stages"][0]["run_id"], meta["run_id"])
        # The chat list marks which conversation is working from this id alone; without it the rail
        # could only count runs and would have to guess where each one belongs.
        self.assertEqual(status["stages"][0]["session_id"], thread)
        self.assertEqual(status["shared"], {"browser": "tab-1"})
        self.assertTrue(status["attended"])
        hold.set()
        self.finish(meta["run_id"])
        self.assertEqual(self.service.status()["active"], 0)

    def test_only_a_bounded_number_of_runs_may_be_live(self) -> None:
        original = agent_service.MAX_CONCURRENT_RUNS
        agent_service.MAX_CONCURRENT_RUNS = 2
        self.addCleanup(setattr, agent_service, "MAX_CONCURRENT_RUNS", original)
        blocked = threading.Event()

        class Slow(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                blocked.wait(4.0)
                yield from super().stream(messages, output_tokens, job, tools=tools)

        ids = [self.start(Slow([FINAL_TURN]))[0]["run_id"] for _ in range(2)]
        with self.assertRaises(InferenceError):
            self.start(Slow([FINAL_TURN]))
        blocked.set()
        for run_id in ids:
            self.finish(run_id)

    def test_the_snapshot_reports_the_phase_the_provider_actually_reached(self) -> None:
        hold = threading.Event()

        class Slow(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                job.stage = "waiting for the responder"
                hold.wait(4.0)
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, _ = self.start(Slow([FINAL_TURN]))
        self.assertTrue(wait_for(lambda: self.service.get(meta["run_id"]).snapshot()["stage"]
                                  == "waiting for the responder"))
        snapshot = self.service.get(meta["run_id"]).snapshot()
        self.assertEqual(snapshot["stage"], "waiting for the responder")
        self.assertGreaterEqual(snapshot["stage_seconds"], 0)
        hold.set()
        self.assertEqual(self.finish(meta["run_id"])["stage"], "")

    def test_tracked_runs_stay_bounded(self) -> None:
        original = agent_service.MAX_TRACKED_RUNS
        agent_service.MAX_TRACKED_RUNS = 2
        self.addCleanup(setattr, agent_service, "MAX_TRACKED_RUNS", original)
        ids = []
        for _ in range(5):
            meta, _ = self.start(FakeProvider([FINAL_TURN]))
            ids.append(meta["run_id"])
            self.finish(meta["run_id"])
        self.assertLessEqual(len(self.service.list()), 2)
        self.assertIn(ids[-1], [row["run_id"] for row in self.service.list()])

    def test_a_turn_that_stops_without_an_answer_fails_rather_than_passing_as_done(self) -> None:
        meta, thread = self.start(FakeProvider([[{"type": "delta", "text": "half a thought"}]]))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "failed")
        self.assertIn("without a final answer", snapshot["error"])
        # What the responder actually said stays readable, but the run is never marked complete.
        self.assertEqual(snapshot["answer_chars"], len("half a thought"))
        saved = self.service.threads.get(thread)
        self.assertEqual(saved["messages"][1]["state"], "failed")
        self.assertEqual(saved["messages"][1]["text"], "half a thought")
        self.assertIn("without a final answer", saved["messages"][1]["error"])

    def test_a_run_is_listable_while_it_runs(self) -> None:
        hold = threading.Event()

        class Slow(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                hold.wait(4.0)
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, _ = self.start(Slow([FINAL_TURN]), prompt="keep going")
        rows = self.service.list()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["run_id"], meta["run_id"])
        self.assertEqual(rows[0]["prompt"], "keep going")
        self.assertEqual(rows[0]["state"], "running")
        self.assertEqual(rows[0]["answer_chars"], 0)
        hold.set()
        self.assertEqual(self.finish(meta["run_id"])["state"], "completed")

    def test_the_live_stream_closes_with_the_state_not_after_the_vault_save(self) -> None:
        # The durable save takes the host guard, so holding it here parks a finished run inside its
        # cleanup. Its log must already be closed by then: an interface told "completed" cannot be
        # left waiting on a stream that a slow vault write is holding open.
        with self.host.guard:
            meta, thread = self.start(FakeProvider([FINAL_TURN]), prompt="say it")
            run_id = meta["run_id"]
            task = self.service.get(run_id)
            assert wait_for(lambda: task.state in agent_service.TERMINAL_STATES), "the run never finished"
            self.assertFalse(task.job.finished.is_set(), "nothing is parked, so this proves nothing")
            body = self.service.events(run_id, cursor=0, timeout=0.1)
            self.assertEqual(body["state"], "completed")
            self.assertTrue(body["closed"], "the log stayed open while the save was parked")
            self.assertEqual(body["events"][-1]["type"], "end")
        self.assertEqual(self.finish(run_id)["state"], "completed")
        saved = self.service.threads.get(thread)
        self.assertEqual([row["role"] for row in saved["messages"]], ["user", "assistant"])
        self.assertEqual(saved["messages"][1]["text"], "Reading is done.")


    def test_a_parked_save_holds_the_next_read_of_that_thread(self):
        # The pair to the test above: closing the log early is right, but only if a follow-up that
        # arrives in that window is made to wait. Holding the host guard here is a slow vault write.
        with self.host.guard:
            meta, thread = self.start(FakeProvider([FINAL_TURN]), prompt="say it")
            task = self.service.get(meta["run_id"])
            assert wait_for(lambda: task.state in agent_service.TERMINAL_STATES), "the run never finished"
            self.assertEqual(self.service.threads.get(thread)["messages"], [],
                             "the save is not actually parked, so this proves nothing")
            self.assertFalse(self.service.await_save(thread, timeout=0.2),
                             "a queued save did not hold the follow-up that needs it")
        assert wait_for(lambda: len(self.service.threads.get(thread)["messages"]) == 2)
        self.assertTrue(self.service.await_save(thread, timeout=2.0),
                        "the barrier never cleared once the save went through")

    def test_a_thread_with_no_save_queued_is_read_immediately(self):
        # A first run in a fresh thread must not pay for a wait that cannot exist.
        self.assertTrue(self.service.await_save("thread-that-was-never-saved", timeout=0.05))

    def test_a_teardown_drains_a_parked_save_before_the_vault_goes_away(self):
        """Quitting a moment after an answer must keep that answer.

        `revoke_sessions()` calls this drain, because the durable save runs on the worker's `finally` —
        after the stream already reported its terminal state. Without it, a vault locked during that window
        drops exactly the turn on screen and says so only in a notice inside an object that is dying too.
        """
        self.assertTrue(self.service.await_all_saves(timeout=0.05),
                        "a service with nothing queued must not wait")
        with self.host.guard:
            meta, thread = self.start(FakeProvider([FINAL_TURN]), prompt="say it")
            task = self.service.get(meta["run_id"])
            assert wait_for(lambda: task.state in agent_service.TERMINAL_STATES), "the run never finished"
            self.assertEqual(self.service.threads.get(thread)["messages"], [],
                             "the save is not actually parked, so this proves nothing")
            self.assertFalse(self.service.await_all_saves(timeout=0.2),
                             "the drain reported an empty queue it had not drained")
        self.assertTrue(self.service.await_all_saves(timeout=2.0),
                        "the barrier never cleared once the save went through")
        self.assertEqual([row["role"] for row in self.service.threads.get(thread)["messages"]],
                         ["user", "assistant"], "the drained write is the transcript, not an empty thread")

    def test_a_terminal_state_never_outruns_the_transcript_it_owes(self):
        """The queue must hold a turn before anyone is told that turn is finished.

        Full-suite run, 4 December: the ledger write sits between the `end` event and the save being
        counted. On a contended Mac that gap is long enough for a client to see "completed", tear down,
        drain a queue that did not yet know about the turn, and lock the vault over it — the reopened
        thread then read two rows where four were earned. The ledger is not the transcript, so it must
        not be allowed to gate the transcript's registration.
        """
        release = threading.Event()
        started = threading.Event()

        def ledger(state, task):
            started.set()
            release.wait(5.0)

        meta, thread = self.start(FakeProvider([FINAL_TURN]), prompt="say it", account=ledger)
        task = self.service.get(meta["run_id"])
        assert wait_for(lambda: task.state in agent_service.TERMINAL_STATES), "the run never finished"
        assert wait_for(started.is_set, 2.0), "the ledger never ran, so this proves nothing"
        self.assertEqual(self.service.threads.get(thread)["messages"], [],
                         "the save had already landed, so the window was not tested")
        self.assertFalse(self.service.await_all_saves(timeout=0.0),
                         "the drain saw an empty queue while a terminal turn was still unwritten")
        release.set()
        self.assertTrue(self.service.await_all_saves(timeout=2.0), "the owed save never settled")
        self.assertEqual([row["role"] for row in self.service.threads.get(thread)["messages"]],
                         ["user", "assistant"], "the turn that was owed is not the transcript")


class ApprovalTests(ServiceTestCase):
    def test_an_approval_waits_for_a_client_and_records_a_refusal(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})],
            [{"type": "delta", "text": "Not opened."}, {"type": "done"}]]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        pending = self.service.get(run_id).snapshot()["pending_approval"]
        self.assertEqual(pending["tool"], "browser_navigate")
        self.assertEqual(pending["detail"], "https://example.com")
        self.assertIn("approval_id", pending)
        self.assertTrue(self.service.decide(run_id, pending["approval_id"], False))
        snapshot = self.finish(run_id)
        self.assertEqual(snapshot["state"], "completed")
        self.assertIsNone(snapshot["pending_approval"])
        self.assertIn("denied", [row["status"] for row in snapshot["tools"]])

    def test_an_approved_action_hands_the_desktop_operation_to_the_native_client(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})],
            FINAL_TURN]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        pending = self.service.get(run_id).snapshot()["pending_approval"]
        self.assertTrue(self.service.decide(run_id, pending["approval_id"], True))
        self.assertTrue(wait_for(lambda: self.service.get(run_id).snapshot()["waiting_native"]))
        claimed = self.service.take_native(run_id)
        self.assertEqual(claimed["tool"], "browser_navigate")
        self.assertIsNone(self.service.take_native(run_id), "one grant cannot be claimed twice")
        self.assertTrue(self.service.finish_native(
            run_id, claimed["operation_id"], {"ok": True, "title": "Example", "controls": []}))
        self.assertEqual(self.finish(run_id)["state"], "completed")

    def test_an_approval_answer_is_single_use(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})],
            [{"type": "delta", "text": "ok"}, {"type": "done"}]]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        approval_id = self.service.get(run_id).snapshot()["pending_approval"]["approval_id"]
        self.assertTrue(self.service.decide(run_id, approval_id, True))
        self.assertFalse(self.service.decide(run_id, approval_id, False))
        self.assertFalse(self.service.decide(run_id, "not-an-approval", True))

    def test_a_cancelled_run_stops_waiting_for_an_approval(self) -> None:
        meta, _ = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})],
            FINAL_TURN]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        self.assertTrue(self.service.stop(run_id))
        snapshot = self.finish(run_id)
        self.assertEqual(snapshot["state"], "stopped")
        self.assertIsNone(snapshot["pending_approval"])
        self.assertTrue(self.service.events(run_id, 0, timeout=0)["closed"])

    def test_stop_all_cancels_everything_and_reports_the_count(self) -> None:
        ids = []
        for _ in range(3):
            meta, _ = self.start(FakeProvider([
                [tool_call("browser_navigate", {"url": "https://example.com"})], FINAL_TURN]))
            ids.append(meta["run_id"])
        self.assertTrue(wait_for(lambda: all(
            self.service.get(run_id).state == "waiting_approval" for run_id in ids)))
        self.assertEqual(self.service.stop_all(), 3)
        for run_id in ids:
            self.assertEqual(self.finish(run_id)["state"], "stopped")
        self.assertEqual(self.service.active(), [])

    def test_stopping_a_finished_run_does_nothing(self) -> None:
        meta, _ = self.start(FakeProvider([FINAL_TURN]))
        self.finish(meta["run_id"])
        self.assertFalse(self.service.stop(meta["run_id"]))
        self.assertFalse(self.service.stop("no-such-run"))


class ScopeTests(ServiceTestCase):
    def test_an_unattended_run_keeps_file_tools_and_drops_the_rest(self) -> None:
        perms = ToolPermissions(tools_enabled=True, file_read=True, file_list=True, file_search=True,
                               code_edit_propose=True, command_run=True, browser_use=True, computer_use=True,
                               read_roots=["/tmp"], edit_roots=["/tmp"], selected_folder="/tmp")
        effective, allowed, reasons = self.service.permission_scope(perms, {"browser": "tab-1"}, False)
        self.assertTrue(effective.file_read and effective.file_list and effective.file_search)
        self.assertTrue(effective.code_edit_propose)
        self.assertFalse(effective.command_run)
        self.assertEqual(allowed, {})
        self.assertEqual(len(reasons), 2)

    def test_an_attended_run_keeps_the_saved_scope(self) -> None:
        self.service.targets.publish({"browser": "tab-1"})
        perms = ToolPermissions(tools_enabled=True, command_run=True, browser_use=True, read_roots=[],
                                edit_roots=[], selected_folder=None)
        effective, allowed, reasons = self.service.permission_scope(perms, {"browser": "tab-1"}, True)
        self.assertTrue(effective.command_run)
        self.assertEqual(allowed, {"browser": "tab-1"})
        self.assertEqual(reasons, [])

    def test_a_target_the_wrapper_has_not_shared_is_dropped(self) -> None:
        cases = [({}, "browser", "tab-1"), ({"browser": "tab-9"}, "browser", "tab-1"),
                 ({"computer": "win-1"}, "browser", "tab-1"), ({"browser": "tab-1"}, "computer", "tab-1")]
        for published, surface, target_id in cases:
            self.service.targets.clear()
            self.service.targets.publish(published)
            allowed, reasons = self.service.permission_scope(permissions(), {surface: target_id}, True)[1:]
            self.assertEqual(allowed, {}, (published, surface))
            self.assertIn(f"No {surface} is shared on this Mac right now.", reasons)

    def test_a_shared_window_counts_for_the_computer_surface_only(self) -> None:
        self.service.targets.publish({"computer": "win-1"})
        allowed, reasons = self.service.permission_scope(permissions(), {"computer": "win-1"}, True)[1:]
        self.assertEqual(allowed, {"computer": "win-1"})
        self.assertEqual(reasons, [])

    def test_the_shared_mirror_expires_instead_of_steering_a_closed_tab(self) -> None:
        original = agent_service.TARGET_TTL_SECONDS
        agent_service.TARGET_TTL_SECONDS = 0.2
        self.addCleanup(setattr, agent_service, "TARGET_TTL_SECONDS", original)
        self.service.targets.publish({"browser": "tab-1"})
        self.assertEqual(self.service.targets.current(), {"browser": "tab-1"})
        time.sleep(0.3)
        self.assertEqual(self.service.targets.current(), {})

    def test_the_shared_mirror_refuses_invented_surfaces_and_shapes(self) -> None:
        for bad in (None, "tab-1", {"screen": "s-1"}, {"browser": ""}, {"browser": "x" * 129},
                    {"browser": 12}):
            with self.assertRaises(InferenceError, msg=str(bad)):
                self.service.targets.publish(bad)
        self.service.targets.publish({"browser": "tab-1"})
        self.service.targets.publish({"computer": None})
        self.assertEqual(self.service.targets.current(), {})

    def test_the_run_uses_the_scope_that_attendance_gives_it(self) -> None:
        original = agent_service.attendance
        agent_service.attendance = lambda host: (False, "The lid is closed, so this run has no screen, browser or command access.")
        self.addCleanup(setattr, agent_service, "attendance", original)
        folder = self.host.app_dir
        perms = ToolPermissions(tools_enabled=True, file_read=True, command_run=True, browser_use=True,
                               read_roots=[str(folder)], edit_roots=[str(folder)], selected_folder=str(folder))
        meta, _ = self.start(FakeProvider([[{"type": "delta", "text": "files only"}, {"type": "done"}]]),
                             perms=perms, targets={"browser": "tab-1"})
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "completed")
        self.assertTrue(any("lid is closed" in note for note in snapshot["reasons"]))
        self.assertIn("Commands need you at this Mac.", snapshot["reasons"])
        self.assertIn("Shared browser and window tools need a display.", snapshot["reasons"])

    def test_a_run_whose_surfaces_presence_took_is_narrowed_not_refused(self) -> None:
        original = agent_service.attendance
        agent_service.attendance = lambda host: (False, "The lid is closed, so this run has no screen, browser or command access.")
        self.addCleanup(setattr, agent_service, "attendance", original)
        meta, _ = self.start(FakeProvider([FINAL_TURN]))
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "completed", json.dumps(snapshot, default=str)[:400])
        self.assertEqual(snapshot["answer"], "Reading is done.")
        self.assertIn("Nothing is steerable right now, so this run answers without tools.", snapshot["reasons"])

    def test_a_plain_answer_still_arrives_while_away(self) -> None:
        # The rule is that the agent does not act unattended, not that AIDA goes silent.
        original = agent_service.attendance
        agent_service.attendance = lambda host: (False, "The lid is closed, so this run has no screen, browser or command access.")
        self.addCleanup(setattr, agent_service, "attendance", original)
        meta, _ = self.start(FakeProvider([FINAL_TURN]), use_tools=False)
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "completed")
        self.assertEqual(snapshot["answer"], "Reading is done.")

    def test_status_carries_the_observed_screen_and_lid(self) -> None:
        lid = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", lid)
        original = dict(agent_service._screen_state)
        self.addCleanup(lambda: agent_service._screen_state.update(original))
        self.assertIsNone(self.service.status()["screen"], "a wrapper that never reported stays unknown")
        agent_service.report_screen("locked")
        status = self.service.status()
        self.assertEqual((status["screen"], status["lid"]), ("locked", True))
        self.assertFalse(status["attended"])
        self.assertIn("screen is locked", status["reason"])
        agent_service.report_screen("awake")
        self.assertTrue(self.service.status()["attended"])

    def test_an_unanswered_approval_leaves_the_file_alone(self) -> None:
        original = agent_service.APPROVAL_PARK_SECONDS
        agent_service.APPROVAL_PARK_SECONDS = 0.4
        self.addCleanup(setattr, agent_service, "APPROVAL_PARK_SECONDS", original)
        history = self.host.app_dir / "notes.txt"
        history.write_text("keep\n", encoding="utf-8")
        perms = ToolPermissions(tools_enabled=True, code_edit_propose=True,
                                read_roots=[str(self.host.app_dir)], edit_roots=[str(self.host.app_dir)],
                                selected_folder=str(self.host.app_dir))
        meta, _ = self.start(FakeProvider([
            [tool_call("code_edit_propose", {"path": "notes.txt", "old_text": "keep", "new_text": "changed"})],
            [{"type": "delta", "text": "unapproved"}, {"type": "done"}]]), perms=perms, targets={})
        snapshot = self.finish(meta["run_id"])
        self.assertEqual(snapshot["state"], "completed")
        self.assertIn("denied", [row["status"] for row in snapshot["tools"]])
        self.assertEqual(history.read_text(encoding="utf-8"), "keep\n")

    def test_an_applied_edit_shows_its_diff_in_the_stream_and_nowhere_else(self) -> None:
        notes = self.host.app_dir / "notes.txt"
        notes.write_text("keep\n", encoding="utf-8")
        perms = ToolPermissions(tools_enabled=True, code_edit_propose=True,
                                read_roots=[str(self.host.app_dir)], edit_roots=[str(self.host.app_dir)],
                                selected_folder=str(self.host.app_dir))
        # The responder is only told the write landed. File content it already wrote would be paid
        # for twice, and a diff in the saved row would turn reviewed text into durable memory.
        sent: list[str] = []

        class Recording(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                sent.extend(row["content"] for row in messages if row.get("role") == "tool")
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, thread = self.start(Recording([
            [tool_call("code_edit_propose", {"path": "notes.txt", "old_text": "keep", "new_text": "changed"})],
            [{"type": "delta", "text": "edited"}, {"type": "done"}]]), perms=perms, targets={})
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        approval = self.service.get(run_id).snapshot()["pending_approval"]
        self.assertIn("-keep", approval["diff"], "the card must show the change before it is allowed")
        self.assertTrue(self.service.decide(run_id, approval["approval_id"], True))
        self.assertEqual(self.finish(run_id)["state"], "completed")
        self.assertEqual(notes.read_text(encoding="utf-8"), "changed\n")
        applied = [row for row in self.service.events(run_id, 0, timeout=0)["events"]
                   if row["type"] == "tool" and row.get("status") == "done"]
        self.assertEqual(len(applied), 1)
        self.assertIn("+changed", applied[0]["diff"])
        self.assertIn("notes.txt", applied[0]["diff"])
        saved = self.service.threads.get(thread)["messages"][1]["tools"]
        self.assertEqual([row["status"] for row in saved], ["done"])
        self.assertEqual(saved[0]["title"], "Apply code edit")
        self.assertNotIn("diff", saved[0])
        # The desktop polls the runs roster on a timer. It still lists the step, without the text.
        row = self.service.list()[0]
        self.assertEqual((row["run_id"], row["state"]), (run_id, "completed"))
        self.assertEqual([step["tool"] for step in row["tools"]], ["code_edit_propose"])
        self.assertNotIn("diff", row["tools"][0])
        self.assertTrue(sent, "the edit result must reach the responder")
        self.assertIn('"applied": true', sent[0])
        for payload in sent:
            self.assertNotIn("_diff", payload)
            self.assertNotIn("+changed", payload)


    def test_a_command_shows_its_output_in_the_stream_and_nowhere_else(self) -> None:
        if sys.platform != "darwin" or not os.access("/usr/bin/sandbox-exec", os.X_OK):
            self.skipTest("command_run needs the macOS sandbox")
        perms = ToolPermissions(tools_enabled=True, command_run=True,
                                read_roots=[str(self.host.app_dir)], edit_roots=[str(self.host.app_dir)],
                                selected_folder=str(self.host.app_dir))
        sent: list[str] = []

        class Recording(FakeProvider):
            def stream(self, messages, output_tokens, job, *, tools=()):
                sent.extend(row["content"] for row in messages if row.get("role") == "tool")
                yield from super().stream(messages, output_tokens, job, tools=tools)

        meta, thread = self.start(Recording([
            [tool_call("command_run", {"argv": ["python3", "-c", "print('build-log-line')"]})],
            [{"type": "delta", "text": "ran"}, {"type": "done"}]]), perms=perms, targets={})
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        approval = self.service.get(run_id).snapshot()["pending_approval"]
        self.assertIn("python3", approval["detail"], "the card must show the exact argv before it is allowed")
        self.assertNotIn("diff", approval)
        self.assertTrue(self.service.decide(run_id, approval["approval_id"], True))
        self.assertEqual(self.finish(run_id)["state"], "completed")
        shown = [row for row in self.service.events(run_id, 0, timeout=0)["events"]
                 if row["type"] == "tool" and row.get("status") == "done"]
        self.assertEqual(len(shown), 1)
        self.assertEqual(shown[0]["summary"], "exit 0")
        self.assertIn("$ python3 -c print('build-log-line')", shown[0]["output"])
        self.assertIn("build-log-line", shown[0]["output"])
        # A diff is a side effect of an edit, but printed text is the answer a command was run for, so
        # the responder keeps it. Only the human-facing transcript block is kept out of the record.
        self.assertTrue(any("build-log-line" in payload and '"exit_code": 0' in payload for payload in sent),
                        "the command output must reach the responder that asked for it")
        saved = self.service.threads.get(thread)["messages"][1]["tools"]
        self.assertEqual([row["status"] for row in saved], ["done"])
        self.assertEqual(saved[0]["title"], "Run command")
        self.assertNotIn("output", saved[0])
        self.assertEqual(saved[0]["summary"], "exit 0")
        row = self.service.list()[0]
        self.assertNotIn("output", row["tools"][0])
        self.assertIn("exit 0", row["tools"][0]["summary"])


class AttendanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.original_lid = dict(agent_service._LID_STATE)
        self.original_screen = dict(agent_service._screen_state)
        agent_service._LID_STATE.update({"value": None, "at": 0.0})
        agent_service._screen_state.update({"value": None, "at": 0.0})

    def tearDown(self) -> None:
        agent_service._LID_STATE.update(self.original_lid)
        agent_service._screen_state.update(self.original_screen)

    def test_a_locked_screen_is_unattended_even_with_a_live_interface(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        agent_service.report_screen("locked")
        attended, reason = attendance(SimpleNamespace(last_activity=time.monotonic()))
        self.assertFalse(attended)
        self.assertIn("screen is locked", reason)

    def test_sleeping_is_unattended_and_names_the_screen(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        agent_service.report_screen("asleep")
        attended, reason = attendance(SimpleNamespace(last_activity=time.monotonic()))
        self.assertFalse(attended)
        self.assertIn("slept", reason)

    def test_an_unlocked_screen_and_a_live_interface_are_attended(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        agent_service.report_screen("awake")
        self.assertEqual(attendance(SimpleNamespace(last_activity=time.monotonic())),
                         (True, "You are at this Mac."))

    def test_a_live_display_report_outranks_a_closed_lid(self) -> None:
        # Clamshell mode with an external monitor is a person at this Mac, not an empty room.
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: False
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        agent_service.report_screen("awake")
        self.assertEqual(attendance(SimpleNamespace(last_activity=time.monotonic())), (True, "You are at this Mac."))

    def test_a_closed_lid_with_no_display_report_is_unattended(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: False
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        attended, reason = attendance(SimpleNamespace(last_activity=time.monotonic()))
        self.assertFalse(attended)
        self.assertIn("no display has reported", reason)

    def test_an_unreported_screen_never_becomes_a_claim(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: None
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        self.assertIsNone(agent_service.screen_state())
        self.assertIsNone(agent_service.report_screen(None))
        self.assertIsNone(agent_service.report_screen("disconnected"))

    def test_a_screen_report_older_than_the_ttl_is_dropped(self) -> None:
        agent_service.report_screen("locked")
        self.assertEqual(agent_service.screen_state(), "locked")
        agent_service._screen_state["at"] = time.monotonic() - (agent_service.SCREEN_TTL_SECONDS + 1)
        self.assertIsNone(agent_service.screen_state())

    def test_a_closed_lid_means_unattended(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: False
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        host = SimpleNamespace(last_activity=time.monotonic())
        attended, reason = attendance(host)
        self.assertFalse(attended)
        self.assertIn("lid is closed", reason)

    def test_a_stale_interface_means_unattended_even_with_the_lid_open(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        host = SimpleNamespace(last_activity=time.monotonic() - (agent_service.ATTENDED_SECONDS + 5))
        attended, reason = attendance(host)
        self.assertFalse(attended)
        self.assertIn("unattended", reason)

    def test_an_open_lid_and_a_live_interface_are_attended(self) -> None:
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        self.assertEqual(attendance(SimpleNamespace(last_activity=time.monotonic())),
                         (True, "You are at this Mac."))

    def test_ioreg_answers_are_parsed_and_cached(self) -> None:
        calls = []
        states = iter(["No", "Yes", "Maybe"])

        def fake_run(argv, **kwargs):
            calls.append((argv, kwargs))
            return SimpleNamespace(stdout='    "AppleClamshellState" = %s\n' % next(states))

        original = (agent_service.subprocess, agent_service.IOREG_PATH)
        probe = Path(tempfile.mkdtemp(prefix="aida-lid-")) / "ioreg"
        probe.write_text("", encoding="utf-8")
        agent_service.subprocess = SimpleNamespace(run=fake_run)
        agent_service.IOREG_PATH = str(probe)
        self.addCleanup(setattr, agent_service, "subprocess", original[0])
        self.addCleanup(setattr, agent_service, "IOREG_PATH", original[1])
        for value, expected in (("No", True), ("Yes", False), ("Maybe", None)):
            agent_service._LID_STATE.update({"value": None, "at": 0.0})
            self.assertEqual(clamshell_open(), expected, value)
        argv, kwargs = calls[0]
        self.assertEqual(argv, [str(probe), "-r", "-k", "AppleClamshellState", "-d", "1"])
        self.assertEqual((kwargs["timeout"], kwargs["check"], kwargs["text"]), (2.0, False, True))
        self.assertEqual(len(calls), 3)
        clamshell_open()
        self.assertEqual(len(calls), 3, "the lid state is cached, not re-polled per event")

    def test_a_failing_ioreg_never_invents_an_open_lid(self) -> None:
        original = (agent_service.subprocess, agent_service.IOREG_PATH)
        probe = Path(tempfile.mkdtemp(prefix="aida-lid-")) / "ioreg"
        probe.write_text("", encoding="utf-8")

        def broken(argv, **kwargs):
            raise OSError("ioreg cannot run")

        agent_service.subprocess = SimpleNamespace(run=broken)
        agent_service.IOREG_PATH = str(probe)
        self.addCleanup(setattr, agent_service, "subprocess", original[0])
        self.addCleanup(setattr, agent_service, "IOREG_PATH", original[1])
        agent_service._LID_STATE.update({"value": None, "at": 0.0})
        self.assertIsNone(clamshell_open())

    def test_a_machine_that_cannot_says_none_rather_than_making_it_up(self) -> None:
        original_path = agent_service.IOREG_PATH
        agent_service.IOREG_PATH = "/nonexistent/ioreg"
        self.addCleanup(setattr, agent_service, "IOREG_PATH", original_path)
        agent_service._LID_STATE.update({"value": None, "at": 0.0})
        self.assertIsNone(clamshell_open())


class ThreadTests(ServiceTestCase):
    def test_a_second_turn_appends_to_the_same_thread(self) -> None:
        meta, thread = self.start(FakeProvider([FINAL_TURN]), prompt="first")
        self.finish(meta["run_id"])
        again = self.service.start(
            session_id=thread, prompt="second",
            messages=[{"role": "user", "content": "first"}, {"role": "assistant", "content": "Reading is done."},
                      {"role": "user", "content": "second"}],
            provider=FakeProvider([FINAL_TURN]), config=FakeProvider([FINAL_TURN]).config,
            permissions=permissions(), targets={"browser": "tab-1"}, scope="test-generation", output_tokens=256)
        self.finish(again.id)
        saved = self.service.threads.get(thread)
        self.assertEqual([row["role"] for row in saved["messages"]], ["user", "assistant", "user", "assistant"])
        self.assertEqual(len(saved["runs"]), 2)
        self.assertEqual(len(self.service.threads.list()), 1)

    def test_threads_survive_a_new_service_over_the_same_vault(self) -> None:
        meta, thread = self.start(FakeProvider([FINAL_TURN]))
        self.finish(meta["run_id"])
        revived = AgentService(FakeHost(self.vault))
        self.assertEqual([row["id"] for row in revived.threads.list()], [thread])
        self.assertEqual(revived.threads.get(thread)["messages"][1]["text"], "Reading is done.")

    def test_a_codex_row_keeps_the_engine_and_home_that_answered(self) -> None:
        # Without these two fields a reopened thread reports "engine not reported", its rail closes and
        # the account card forgets which home the meter belongs to. A run that named no engine must not
        # grow a claim it cannot support.
        meta, thread = self.start(FakeProvider([FINAL_TURN]))
        self.finish(meta["run_id"])
        plain = self.service.threads.get(thread)["messages"][-1]
        self.assertEqual(plain["engine"], "aida", "the row carries the run's own claim, not an inferred one")
        self.assertNotIn("account_id", plain, "a local run belongs to no Codex home")
        self.service.threads.append(self.service.threads.get(thread), responder="codex",
                                    model="gpt-5-codex", user_text="next", answer="Done.", tools=[],
                                    notices=[], run_id="r-2", state="completed",
                                    engine="codex", account_id="plan-a")
        saved = self.service.threads.get(thread)["messages"][-1]
        self.assertEqual((saved["engine"], saved["account_id"]), ("codex", "plan-a"))
        revived = AgentService(FakeHost(self.vault)).threads.get(thread)["messages"][-1]
        self.assertEqual(revived["account_id"], "plan-a",
                         "the row binding has to survive a new service over the same vault")

    def test_a_vault_that_is_not_available_raises_rather_than_losing_the_thread(self) -> None:
        locked = FakeHost(None)
        service = AgentService(locked)
        with self.assertRaises(InferenceError):
            service.threads.create(title="x", scope="s", responder="r", model="m")
        self.vault.lock()
        with self.assertRaises(InferenceError):
            self.service.threads.list()

    def test_a_lost_thread_still_reports_its_answer(self) -> None:
        meta, thread = self.start(FakeProvider([
            [tool_call("browser_navigate", {"url": "https://example.com"})], FINAL_TURN]))
        run_id = meta["run_id"]
        self.assertTrue(wait_for(lambda: self.service.get(run_id).state == "waiting_approval"))
        self.vault.forget(thread, "thread")
        approval_id = self.service.get(run_id).snapshot()["pending_approval"]["approval_id"]
        self.service.decide(run_id, approval_id, False)
        snapshot = self.finish(run_id)
        self.assertEqual(snapshot["state"], "completed")
        self.assertIn("could not be saved", " ".join(snapshot["notices"]))


if __name__ == "__main__":
    unittest.main()
