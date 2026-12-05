"""Agent runs that belong to the application instead of the request that started them.

A closed pane stops the reading, never the work. Each run keeps a numbered event log
that a client can replay from a cursor, approvals that park for minutes rather than
seconds, and a thread transcript that persists inside the encrypted vault. The tool
rules themselves live in agent_run.py; nothing here widens them.
"""
from __future__ import annotations

import os
import re
import secrets
import subprocess
import threading
import time
from dataclasses import dataclass, field, replace
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from .agent_run import AgentRun
from .local_inference import Generation, InferenceError, InferenceCancelled
from .memory import MAX_THREAD_MESSAGES, MAX_THREAD_TEXT
from .tools import ToolPermissions

# The same environment switch server.py reads, so a hosted turn and a hosted HTTP gate
# agree on what kind of process this is. A container is not a Mac and says so.
HOST_MODE = bool(os.environ.get("AIDA_PUBLIC_HOST", "").strip())

HISTORY_FILENAME = "tools-history.jsonl"
RUN_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")
# A run is a child process or a local model read, so fan-out is deliberately small.
MAX_CONCURRENT_RUNS = 3
MAX_TRACKED_RUNS = 24
MAX_LOG_EVENTS = 4000
MAX_LOG_WAIT_SECONDS = 20.0
# A request-bounded turn could only wait 90 seconds. A run that outlives the pane waits
# for the person, and an unattended edit stays parked until it is answered.
APPROVAL_PARK_SECONDS = 900
NATIVE_PARK_SECONDS = 240
# Attended means a person is at this Mac right now: the lid is open and the interface has
# polled recently. Either signal failing on its own is enough to run unattended.
ATTENDED_SECONDS = 180
# The wrapper re-publishes its share state whenever it changes; a stale mirror is dropped
# rather than left steering a tab the user already closed or unshared.
TARGET_SURFACES = ("browser", "computer")
TARGET_TTL_SECONDS = 60.0
LID_CACHE_SECONDS = 5.0
IOREG_PATH = "/usr/sbin/ioreg"
LID_PATTERN = re.compile(r'"AppleClamshellState"\s*=\s*(\w+)')
LID_OPEN = {"No": True, "Yes": False}
# Resolved once: a test or a stubbed transport replaces agent_service.subprocess wholesale.
SUBPROCESS_TIMEOUT = subprocess.TimeoutExpired
TERMINAL_STATES = ("completed", "failed", "stopped", "interrupted")


# Fields a person watching the run needs and a stored record does not.
TRANSCRIPT_ONLY_FIELDS = ("diff", "output")


def _without_transcript(row: dict[str, Any] | None) -> dict[str, Any] | None:
    """The same step row minus the file text it reviewed and the output a command printed.

    A poll loop and a saved thread both need to know *that* a step happened; only the run's own event
    stream needs what the step looked at, so the same row is served narrower everywhere else.
    """
    if not isinstance(row, dict) or not any(key in row for key in TRANSCRIPT_ONLY_FIELDS):
        return row
    return {key: value for key, value in row.items() if key not in TRANSCRIPT_ONLY_FIELDS}


class EventLog:
    """Append-only, numbered, tailable. A cursor is a sequence number, never an index."""

    def __init__(self, limit: int = MAX_LOG_EVENTS) -> None:
        self.limit = limit
        self._rows: list[dict[str, Any]] = []
        self._next = 0
        self._dropped = 0
        self._closed = False
        self._condition = threading.Condition()

    def append(self, event: dict[str, Any]) -> dict[str, Any]:
        with self._condition:
            self._next += 1
            row = {"seq": self._next, "at": round(time.time(), 3), **event}
            self._rows.append(row)
            overflow = len(self._rows) - self.limit
            if overflow > 0:
                del self._rows[:overflow]
                self._dropped += overflow
            self._condition.notify_all()
            return row

    def since(self, cursor: int) -> tuple[list[dict[str, Any]], int, bool, bool]:
        with self._condition:
            start = max(0, min(len(self._rows), cursor - self._dropped))
            return list(self._rows[start:]), self._next, self._closed, cursor < self._dropped

    def wait(self, cursor: int, timeout: float = MAX_LOG_WAIT_SECONDS) -> tuple[list[dict[str, Any]], int, bool, bool]:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            rows, next_seq, closed, gap = self.since(cursor)
            if rows or closed or time.monotonic() >= deadline:
                return rows, next_seq, closed, gap
            with self._condition:
                self._condition.wait(min(0.4, max(0.02, deadline - time.monotonic())))

    def close(self) -> None:
        with self._condition:
            self._closed = True
            self._condition.notify_all()


@dataclass
class AgentTask:
    id: str
    session_id: str
    scope: str
    prompt: str
    job: Any
    log: EventLog
    model: str
    responder: str
    # Which AIDA-owned Codex row a harness run is bound to, so usage, approvals and the rail
    # all name the same account. Empty for a run that is not on the Codex engine.
    account_id: str = ""
    # Which loop is actually running this run: AIDA's own tool harness, or a Codex child
    # driving its model call and tools. The interface must show this, never infer it.
    engine: str = "aida"
    state: str = "queued"
    answer: str = ""
    tools: list[dict[str, Any]] = field(default_factory=list)
    notices: list[str] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)
    memory: dict[str, Any] = field(default_factory=dict)
    context_tokens: int = 0
    pending: dict[str, Any] | None = None
    reasons: list[str] = field(default_factory=list)
    tools_on: bool = False
    memory_on: bool = False
    sensitive_on: bool = False
    folder: str = ""
    error: str = ""
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    agent: Any = None
    worker: threading.Thread | None = None
    account: Callable[[str, "AgentTask"], None] | None = None

    @property
    def terminal(self) -> bool:
        return self.state in TERMINAL_STATES

    def snapshot(self, *, transcript: bool = True) -> dict[str, Any]:
        stage = "" if self.terminal else str(getattr(self.job, "stage", ""))
        return {"run_id": self.id, "session_id": self.session_id, "state": self.state,
                "model": self.model, "responder": self.responder, "engine": self.engine,
                "account_id": self.account_id, "prompt": self.prompt[:400],
                "started_at": self.started_at, "finished_at": self.finished_at,
                "elapsed_seconds": round((self.finished_at or time.time()) - self.started_at, 1),
                "seq": self.log.since(0)[1], "answer_chars": len(self.answer),
                # A re-attached client can miss deltas that the log trimmed, so the
                # finished text rides in the snapshot instead of only in the stream.
                "answer": self.answer[:MAX_THREAD_TEXT] if self.terminal else "",
                "stage": stage,
                "stage_seconds": (round(time.monotonic() - self.job.stage_since, 1) if stage else 0),
                # Step rows carry titles, summaries and an applied diff, so only the run's own event
                # view asks for them. A roster of runs needs the count, never the content.
                "tools": [row if transcript else _without_transcript(row) for row in self.tools[-24:]],
                "notices": self.notices[-6:],
                "pending_approval": self.pending if transcript else _without_transcript(self.pending),
                "reasons": self.reasons, "usage": self.usage,
                "waiting_native": (self.agent.native_summary() if self.agent is not None else None),
                **({"error": self.error} if self.error else {})}


def clamshell_open() -> bool | None:
    """The physical lid state, or None when this machine cannot say. Cached, never spawned twice."""
    now = time.monotonic()
    with _LID_GUARD:
        if now - _LID_STATE["at"] < LID_CACHE_SECONDS:
            return _LID_STATE["value"]
        value: bool | None = None
        if os.path.isfile(IOREG_PATH):
            try:
                finished = subprocess.run([IOREG_PATH, "-r", "-k", "AppleClamshellState", "-d", "1"],
                                          capture_output=True, timeout=2.0, text=True, check=False)
            except (OSError, SUBPROCESS_TIMEOUT):
                finished = None
            found = LID_PATTERN.search(finished.stdout or "") if finished is not None else None
            if found is not None:
                value = LID_OPEN.get(found.group(1))
        _LID_STATE["value"], _LID_STATE["at"] = value, now
        return value


_LID_GUARD = threading.Lock()
_LID_STATE: dict[str, Any] = {"value": None, "at": 0.0}


SCREEN_STATES = {"awake", "locked", "asleep"}
SCREEN_TTL_SECONDS = 120.0
SCREEN_UNATTENDED = {
    "locked": "This Mac's screen is locked, so this run answers but cannot take over the display, browser or shell.",
    "asleep": "This Mac slept, so nothing ran while the screen was off.",
}
SCREEN_LABELS = {"awake": "Screen unlocked", "locked": "Screen locked", "asleep": "Asleep"}

_screen_guard = threading.Lock()
_screen_state: dict[str, Any] = {"value": None, "at": 0.0}


def report_screen(state: str | None) -> str | None:
    """Record what the desktop wrapper observed about this Mac's screen.

    Only the wrapper sees lock and sleep events, so a browser-only run never
    reports and the state stays unknown instead of being guessed.
    """
    value = state if state in SCREEN_STATES else None
    with _screen_guard:
        _screen_state["value"], _screen_state["at"] = value, time.monotonic()
    return value


def screen_state() -> str | None:
    """The last screen state the wrapper reported, or None when that is too old to repeat."""
    with _screen_guard:
        value, at = _screen_state["value"], _screen_state["at"]
    if value is None:
        return None
    if time.monotonic() - at > SCREEN_TTL_SECONDS:
        return None
    return value


def attendance(host: Any) -> tuple[bool, str]:
    """Whether a person is at this Mac right now, and the plain reason for the answer.

    A screen the wrapper says is awake outranks the lid: working with the lid shut on an
    external display is a normal way to use this machine, and the display there is not off.
    Only when no wrapper has reported does the physical lid stand in for a display.
    """
    observed = screen_state()
    if HOST_MODE:
        # A container is not a Mac: nothing is behind a lid or a display, so only the
        # interface clock can say whether someone is typing.
        if time.monotonic() - getattr(host, "last_activity", 0.0) > ATTENDED_SECONDS:
            return False, "Nothing has been opened in this workspace for a while, so this run is treated as unattended."
        return True, "This session is open in a browser."
    if observed in SCREEN_UNATTENDED:
        return False, SCREEN_UNATTENDED[observed]
    if observed != "awake" and clamshell_open() is False:
        return False, "The lid is closed and no display has reported, so this run has no screen, browser or command access."
    if time.monotonic() - getattr(host, "last_activity", 0.0) > ATTENDED_SECONDS:
        return False, "Nothing has been opened on this Mac for a while, so this run is treated as unattended."
    return True, "You are at this Mac."


class ThreadStore:
    """Agent threads persist as encrypted vault records, never as plaintext history."""

    def __init__(self, host: Any) -> None:
        self.host = host

    @contextmanager
    def _aligned(self) -> Iterator[None]:
        """Vault writes from a run's worker take the same lock an HTTP request would."""
        guard = getattr(self.host, "guard", None)
        if guard is None:
            yield
            return
        with guard:
            yield

    def _vault(self) -> Any:
        vault = getattr(self.host, "active_vault", None)
        if vault is None or not getattr(vault, "unlocked", False):
            raise InferenceError("The vault is not available, so this thread cannot be read or saved")
        return vault

    def list(self) -> list[dict[str, Any]]:
        with self._aligned():
            return sorted(self._vault().threads(), key=lambda row: row.get("updated_at", ""), reverse=True)

    def get(self, thread_id: str) -> dict[str, Any] | None:
        with self._aligned():
            return self._vault().get("thread", thread_id)

    def create(self, *, title: str, scope: str, responder: str, model: str, folder: str = "") -> dict[str, Any]:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with self._aligned():
            return self._vault().put_thread({
                "id": secrets.token_hex(12), "title": title[:120] or "New agent thread",
                "workspace_generation": scope, "responder": responder, "model": model,
                "folder": folder[:400],
                "messages": [], "runs": [], "created_at": stamp, "updated_at": stamp})

    def append(self, thread: dict[str, Any], *, responder: str, model: str, user_text: str, answer: str,
               tools: list[dict[str, Any]], notices: list[str], run_id: str, state: str,
               error: str = "", usage: dict[str, Any] | None = None, reasons: list[str] | None = None,
               recall: str = "", context_tokens: int = 0, folder: str = "",
               tools_on: bool = False, memory_on: bool = False, sensitive_on: bool = False,
               engine: str = "", account_id: str = "") -> dict[str, Any]:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        # A live tool event may carry the diff of an approved edit so the transcript can show the
        # change itself. The durable row keeps the fact of the step, never the file content in it.
        durable_tools = [_without_transcript(row) for row in tools[-40:]]
        rows = [*(thread.get("messages") or []),
                {"id": secrets.token_hex(8), "role": "user", "text": user_text[:MAX_THREAD_TEXT], "at": stamp},
                {"id": secrets.token_hex(8), "role": "assistant", "text": answer[:MAX_THREAD_TEXT], "at": stamp,
                 "state": state, "run_id": run_id, "responder": responder, "model": model,
                 "tools": durable_tools, "notices": notices[-6:],
                 # The switches this run actually answered with: a reopened thread reads them
                 # back, because the event log it carried is not durable.
                 "tools_on": tools_on, "memory_on": memory_on, "sensitive_on": sensitive_on,
                 **({"usage": usage} if usage else {}),
                 **({"reasons": reasons[-4:]} if reasons else {}),
                 **({"recall": recall} if recall else {}),
                 **({"context_tokens": context_tokens} if context_tokens else {}),
                 # The engine and the Codex row are the run's own claims, saved so a reopened thread
                 # still says who answered it and which home it belongs to. Without them the Codex rail
                 # disappears on reload while its child is still alive.
                 **({"engine": engine} if engine else {}),
                 **({"account_id": account_id} if account_id else {}),
                 **({"error": error[:300]} if error else {})}]
        with self._aligned():
            return self._vault().put_thread({
                **thread, "folder": folder[:400] or thread.get("folder") or "",
                "messages": rows[-MAX_THREAD_MESSAGES:], "responder": responder, "model": model,
                "runs": [*(thread.get("runs") or []), run_id][-40:], "updated_at": stamp})


class SharedTargets:
    """What the native wrapper reports as shared on this Mac right now.

    The wrapper owns the real browser tab and window handles. This is a fresh mirror of
    its state, never a grant of its own and never written to disk, so a run started by
    the paired bridge without a renderer can still be told honestly which surfaces exist.
    """

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._live: dict[str, tuple[str, float]] = {}

    def publish(self, values: dict[str, Any] | None) -> dict[str, str]:
        if not isinstance(values, dict) or set(values) - set(TARGET_SURFACES):
            raise InferenceError("Only a shared browser tab or window can be reported")
        now = time.monotonic()
        live: dict[str, tuple[str, float]] = {}
        for surface in TARGET_SURFACES:
            target_id = values.get(surface)
            if target_id is None:
                continue
            if not isinstance(target_id, str) or not target_id or len(target_id) > 128:
                raise InferenceError(f"The shared {surface} target id is invalid")
            live[surface] = (target_id, now + TARGET_TTL_SECONDS)
        with self._guard:
            self._live = live
            return {surface: row[0] for surface, row in live.items() if row[1] > now}

    def current(self) -> dict[str, str]:
        with self._guard:
            now = time.monotonic()
            return {surface: row[0] for surface, row in self._live.items() if row[1] > now}

    def clear(self) -> None:
        with self._guard:
            self._live = {}


class AgentService:
    """Runs, approvals, native handoffs and threads for Agent mode."""

    def __init__(self, host: Any) -> None:
        self.host = host
        self.threads = ThreadStore(host)
        self.targets = SharedTargets()
        self._guard = threading.RLock()
        self._tasks: dict[str, AgentTask] = {}
        # Threads with a save still queued behind the host guard, so a follow-up asked the instant a
        # stream closes can wait for the turn it is continuing instead of reading an old transcript.
        self._saving: dict[str, dict[str, Any]] = {}
        self._owner = secrets.token_hex(8)

    # -- runs --------------------------------------------------------------

    def start(self, *, prompt: str, messages: list[dict[str, Any]], provider: Any,
              config: Any, permissions: ToolPermissions, targets: dict[str, str], scope: str,
              output_tokens: int, session_id: str | None = None, request_id: str | None = None,
              evidence: dict[str, Any] | None = None, use_tools: bool = True,
              use_memory: bool = False, include_sensitive: bool = False,
              account: Callable[[str, AgentTask], None] | None = None,
              job: Generation | None = None, agent: Any = None, account_id: str = "") -> AgentTask:
        """Begin a run, or hand back the one this request id already started.

        `agent` lets the caller supply the turn object. The Codex harness does: the CLI owns
        that run's model call and tool loop, so AIDA's `AgentRun` would be the wrong machine.
        """
        if request_id is not None and (not isinstance(request_id, str) or RUN_ID.fullmatch(request_id) is None):
            raise InferenceError("An agent request_id must be 8-64 letters, digits, hyphens or underscores")
        # A route may already hold a generation it used to select a provider; the run
        # inherits it so cancellation, stages and deadlines stay one object.
        owned = job if job is not None else Generation(request_id)
        with self._guard:
            existing = self._tasks.get(owned.id)
            if existing is not None:
                if job is not None:
                    owned.cancel()
                return existing
            live = sum(1 for task in self._tasks.values() if not task.terminal)
            if live >= MAX_CONCURRENT_RUNS:
                owned.cancel()
                raise InferenceError(f"{live} agent runs are already going. Stop one before starting another")
        attended, reason = attendance(self.host)
        effective, allowed, reasons = self.permission_scope(permissions, targets, attended)
        if not attended and targets and not allowed:
            # Everything this run could act on was a surface presence just withdrew. The honest
            # consequence is a narrowed run that still replies, not a refusal that pretends the
            # user picked the wrong folder.
            use_tools = False
            reasons = [*reasons, "Nothing is steerable right now, so this run answers without tools."]
        # A run owns its own generation rather than the single local-model slot: a hosted
        # responder must work with Local models off, and two runs may read at once.
        job = owned
        task = AgentTask(id=job.id, session_id=session_id or job.id, scope=scope, prompt=prompt, job=job,
                         log=EventLog(), model=str(getattr(config, "model", "")),
                         responder=str(getattr(provider, "kind", "local")),
                         reasons=[reason, *reasons], account=account,
                         # The coding folder is what the sidebar groups a chat under, the way a
                         # project groups chats. A run without tools has no folder.
                         folder=str(getattr(effective, "selected_folder", "") or ""),
                         # What the run read and how much it cost rides with the transcript.
                         memory=dict(evidence or {}),
                         context_tokens=int(getattr(config, "context_tokens", 0) or 0))
        if agent is None:
            agent = AgentRun(job, scope, (task.id, self._owner), effective, allowed,
                             history_path=Path(self.host.app_dir) / HISTORY_FILENAME,
                             authorize=job.check, apply=self._apply, use_tools=use_tools,
                             approval_timeout=APPROVAL_PARK_SECONDS, native_timeout=NATIVE_PARK_SECONDS)
        elif hasattr(agent, "attach_native"):
            agent.attach_native(AgentRun(job, scope, (task.id, self._owner), effective, allowed,
                                        history_path=Path(self.host.app_dir) / HISTORY_FILENAME,
                                        authorize=job.check, apply=self._apply, use_tools=use_tools,
                                        approval_timeout=APPROVAL_PARK_SECONDS, native_timeout=NATIVE_PARK_SECONDS))
        task.agent = agent
        task.engine = str(getattr(agent, "engine", "aida") or "aida")
        task.account_id = account_id or str(getattr(agent, "account_id", "") or "")
        task.tools_on = bool(use_tools)
        task.memory_on = bool(use_memory)
        task.sensitive_on = bool(include_sensitive)
        task.log.append({"type": "meta", "request_id": task.id, "run_id": task.id, "session_id": task.session_id,
                         "provider": task.responder, "model": task.model, "agent": True, "attended": attended,
                         # The engine is the run's own claim, so the interface never infers it.
                         "engine": task.engine, "account_id": task.account_id,
                         # Named apart from the snapshot's `tools`, which is the list of tool rows.
                         # Memory/protected ride along so a reopened thread restores the same switches.
                         "agent_tools": use_tools, "agent_memory": bool(use_memory),
                         "agent_sensitive": bool(include_sensitive),
                         "reasons": task.reasons, "memory": evidence or {}, "saved_to_memory": False,
                         "context_tokens": getattr(config, "context_tokens", 0)})
        with self._guard:
            self._prune()
            self._tasks[task.id] = task
        task.worker = threading.Thread(target=self._worker, args=(task, provider, messages, output_tokens),
                                       name=f"aida-agent-{task.id[:8]}", daemon=True)
        task.worker.start()
        return task

    def _apply(self, action: Callable[[], dict[str, Any]]) -> dict[str, Any]:
        with self.host.guard:
            vault = self.host.active_vault
            if vault is None or not vault.unlocked:
                raise InferenceError("The vault stopped before this operation was applied")
            return action()

    def _worker(self, task: AgentTask, provider: Any, messages: list[dict[str, Any]], output_tokens: int) -> None:
        agent = task.agent

        def emit(event: dict[str, Any]) -> None:
            kind = event.get("type")
            if kind == "approval":
                task.pending = event
                task.state = "waiting_approval"
            elif kind == "approval_resolved":
                if task.pending and task.pending.get("approval_id") == event.get("approval_id"):
                    task.pending = None
                if task.state == "waiting_approval":
                    task.state = "running"
            elif kind == "tool":
                self._record_tool(task, event)
            task.log.append(event)

        try:
            task.state = "running"
            for event in agent.stream(provider, messages, output_tokens, emit):
                kind = event.get("type")
                if kind == "delta":
                    task.answer += str(event.get("text", ""))
                elif kind == "notice":
                    task.notices.append(str(event.get("notice", ""))[:300])
                elif kind == "done":
                    task.usage = event.get("metrics") or {}
                task.log.append(event)
            task.state = "completed"
        except InferenceCancelled:
            task.state = "stopped"
        except InferenceError as exc:
            task.state = "failed"
            task.error = str(exc)[:300]
            task.log.append({"type": "error", "error": task.error, "request_id": task.id})
        except Exception as exc:
            task.state = "failed"
            task.error = f"{type(exc).__name__}: the agent run stopped unexpectedly"[:300]
            task.log.append({"type": "error", "error": task.error, "request_id": task.id})
        finally:
            task.finished_at = time.time()
            if task.state == "waiting_approval":
                task.state = "interrupted"
            # Nothing can answer an approval for a run that has ended, so the interface
            # must stop offering the buttons. The event log still shows what was asked.
            task.pending = None
            # The transcript is registered as owed *before* the log closes. A client told "completed"
            # can ask its follow-up or quit the app in that same instant, and a teardown that drains a
            # queue not yet told about this turn locks the vault over the turn it just read.
            self._reserve_save(task)
            # The log closes with the state, before the ledger and the thread save. A durable save that
            # raises cannot leave the log open forever. A follow-up asked inside that window is held by
            # `await_save` instead, so it still reads this turn.
            task.log.append({"type": "end", "state": task.state, "request_id": task.id})
            task.log.close()
            try:
                if task.account is not None:
                    task.account(task.state, task)
            except OSError:
                # Counts are a ledger note, not a fact about the reply. A ledger
                # that cannot be written must not fail the run it describes.
                pass
            finally:
                self._persist(task)
            task.job.finished.set()

    def _reserve_save(self, task: AgentTask) -> None:
        """Count this run's transcript as owed, before anything can observe the run as finished."""
        with self._guard:
            holder = self._saving.get(task.session_id)
            if holder is None:
                holder = {"pending": 0, "event": threading.Event()}
                self._saving[task.session_id] = holder
            holder["pending"] += 1
            holder["event"].clear()

    def _record_tool(self, task: AgentTask, event: dict[str, Any]) -> None:
        last = task.tools[-1] if task.tools else None
        if last is not None and last.get("tool") == event.get("tool") and last.get("status") == "running":
            task.tools[-1] = event
        else:
            task.tools.append(event)

    def await_save(self, session_id: str, *, timeout: float = 5.0) -> bool:
        """Block until this thread's queued transcript save has run, or the budget is spent.

        The event log closes before the durable save on purpose (a slow vault write must not hold a
        stream open), which leaves a window where a finished answer is visible but not yet stored. A
        client that asks its follow-up in that window would resume from a transcript missing the turn
        it is replying to, so the run route waits here instead.
        """
        with self._guard:
            holder = self._saving.get(str(session_id or ""))
            event = holder["event"] if holder else None
        if event is None:
            return True
        return event.wait(timeout)

    def await_all_saves(self, *, timeout: float = 5.0) -> bool:
        """Block until every queued transcript has reached the vault, or the budget is spent.

        The vault is locked *after* this returns, so a run that finished a moment earlier still gets to
        store its answer. Without the drain, quitting the app while an answer lands would drop exactly the
        turn the operator just read: the save runs on the worker's `finally`, after the stream has already
        reported its terminal state. The budget is bounded on purpose — a teardown cannot be held
        hostage by a vault that has stopped answering.
        """
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            with self._guard:
                events = [holder["event"] for holder in self._saving.values() if holder["pending"] > 0]
            if not events:
                return True
            left = deadline - time.monotonic()
            if left <= 0 or not events[0].wait(left):
                return False

    def _persist(self, task: AgentTask) -> None:
        """The transcript is durable; the raw event log is not, and never claims otherwise.

        `_reserve_save` already counted this turn as owed, so this only settles that debt. A holder with
        no reservation means a caller that never goes through the run worker, and is counted here so the
        drain still sees it.
        """
        with self._guard:
            holder = self._saving.get(task.session_id)
            if holder is None:
                holder = {"pending": 1, "event": threading.Event()}
                self._saving[task.session_id] = holder
            else:
                holder["event"].clear()
        try:
            with self.host.guard:
                thread = self.threads.get(task.session_id)
                if thread is None:
                    task.notices.append("The reply is complete, but this thread could not be saved.")
                    return
                self.threads.append(thread, responder=task.responder, model=task.model, user_text=task.prompt,
                                    answer=task.answer, tools=task.tools, notices=task.notices,
                                    run_id=task.id, state=task.state, error=task.error,
                                    usage=task.usage, reasons=task.reasons,
                                    recall=str(task.memory.get("recall") or ""),
                                    context_tokens=task.context_tokens,
                                    tools_on=task.tools_on, memory_on=task.memory_on,
                                    sensitive_on=task.sensitive_on, folder=task.folder,
                                    engine=task.engine, account_id=task.account_id)
        except (InferenceError, OSError, ValueError):
            task.notices.append("The reply is complete, but this thread could not be saved.")
        finally:
            with self._guard:
                holder["pending"] -= 1
                if holder["pending"] <= 0:
                    self._saving.pop(task.session_id, None)
                    holder["event"].set()

    def _prune(self) -> None:
        """One finished run per slot is kept for reading; a live run is never dropped."""
        overflow = len(self._tasks) - MAX_TRACKED_RUNS + 1
        if overflow <= 0:
            return
        finished = [task.id for task in sorted(self._tasks.values(), key=lambda item: item.started_at)
                    if task.terminal]
        for task_id in finished[:overflow]:
            del self._tasks[task_id]

    def get(self, run_id: str) -> AgentTask | None:
        with self._guard:
            return self._tasks.get(run_id)

    def active(self) -> list[AgentTask]:
        with self._guard:
            return [task for task in self._tasks.values() if not task.terminal]

    def list(self) -> list[dict[str, Any]]:
        with self._guard:
            # The desktop polls this roster, so it reports each run without re-serving reviewed file text.
            return [task.snapshot(transcript=False)
                    for task in sorted(self._tasks.values(), key=lambda item: item.started_at)]

    def status(self) -> dict[str, Any]:
        """One compact truthful line for the orb and the header; never invented telemetry."""
        with self._guard:
            live = sorted((task for task in self._tasks.values() if not task.terminal), key=lambda item: item.started_at)
        attended, reason = attendance(self.host)
        return {"active": len(live),
                "waiting_approval": sum(1 for task in live if task.state == "waiting_approval"),
                "waiting_native": sum(1 for task in live
                                      if task.agent is not None and task.agent.native_summary() is not None),
                # `session_id` is the thread the run belongs to, so the chat list can mark which
                # conversation is working without reading every run's roster.
                "stages": [{"run_id": task.id, "session_id": task.session_id, "state": task.state,
                            "stage": str(task.job.stage),
                            "responder": task.responder, "model": task.model} for task in live],
                "attended": attended, "reason": reason, "shared": self.targets.current(),
                # The two physical signals behind `attended`, kept separate so an interface can
                # say "not reported" instead of implying it measured something it did not.
                # A container has no lid and no display to read, so it claims neither.
                "screen": None if HOST_MODE else screen_state(),
                "lid": None if HOST_MODE else clamshell_open()}

    def stop(self, run_id: str) -> bool:
        task = self.get(run_id)
        if task is None or task.terminal:
            return False
        task.job.cancel()
        return True

    def stop_all(self) -> int:
        rows = self.active()
        for task in rows:
            task.job.cancel()
        return len(rows)

    # -- approvals and shared surfaces --------------------------------------

    def decide(self, run_id: str, approval_id: str, approved: bool, *, decision: str = "",
               answers: dict[str, Any] | None = None) -> bool:
        """Answer one parked approval. `decision` names the exact offer (the Codex harness has
        more than accept/decline); `answers` replies to a question the child asked."""
        task = self.get(run_id)
        if task is None or task.agent is None:
            return False
        if answers is not None:
            answer = getattr(task.agent, "answer_questions", None)
            if not callable(answer):
                raise InferenceError("This responder does not ask questions, so there is nothing to answer")
            return bool(answer(approval_id, answers))
        extras = {"decision": decision} if decision else {}
        try:
            return bool(task.agent.resolve(approval_id, bool(approved), **extras))
        except TypeError:
            # AIDA's own AgentRun answers in two arguments; a third is a caller error,
            # never something to swallow into a silent "no".
            if extras:
                raise InferenceError("This approval takes a plain yes or no") from None
            return False

    def take_native(self, run_id: str) -> dict[str, Any] | None:
        task = self.get(run_id)
        return task.agent.take_native() if task is not None and task.agent is not None else None

    def finish_native(self, run_id: str, operation_id: str, result: dict[str, Any]) -> bool:
        task = self.get(run_id)
        if task is None or task.agent is None:
            return False
        return task.agent.finish_native(run_id, operation_id, result)

    # -- reading ------------------------------------------------------------

    def events(self, run_id: str, cursor: int = 0,
               timeout: float = MAX_LOG_WAIT_SECONDS) -> dict[str, Any]:
        task = self.get(run_id)
        if task is None:
            return {"events": [], "cursor": cursor, "closed": True, "unknown": True, "state": "unknown"}
        rows, next_seq, closed, gap = task.log.wait(cursor, timeout)
        return {"events": rows, "cursor": next_seq, "closed": closed, "gap": gap,
                "state": task.state, "run": task.snapshot()}

    def permission_scope(self, permissions: ToolPermissions, targets: dict[str, str],
                         attended: bool) -> tuple[ToolPermissions, dict[str, str], list[str]]:
        """What a run may touch right now, with the reasons an interface can show."""
        reasons: list[str] = []
        effective, allowed = permissions, dict(targets)
        if not attended:
            if effective.command_run:
                effective = replace(effective, command_run=False)
                reasons.append("Commands need you at this Mac.")
            if allowed:
                allowed = {}
                reasons.append("Shared browser and window tools need a display.")
        elif allowed:
            allowed = self._granted_targets(allowed, reasons)
        return effective, allowed, reasons

    def _granted_targets(self, targets: dict[str, str], reasons: list[str]) -> dict[str, str]:
        """A run only steers a surface the wrapper says is shared on this Mac right now."""
        live = self.targets.current()
        allowed: dict[str, str] = {}
        for surface, target_id in targets.items():
            if live.get(surface) == target_id:
                allowed[surface] = target_id
            else:
                reasons.append(f"No {surface} is shared on this Mac right now.")
        return allowed
