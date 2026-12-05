"""One standing `codex app-server` child per AIDA-owned Codex home.

The child is long-lived on purpose: a thread's live state, a parked approval and the model
catalog all belong to the process, so a turn must not pay a fresh CLI startup, and a pane
closing must not take an approval with it. Death is detected once, reported, and never
replayed — an ambiguous failure that auto-restarted a turn would be a second billed turn and,
worse, a second side effect.

Isolation is asserted rather than assumed: after the handshake the child is asked which home
it is running on, and a mismatch stops the launch. That is what makes "no fallback to my own
login" a tested property instead of a comment.
"""
from __future__ import annotations

import json
import os
import secrets
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .codex_home import CodexHome, CodexHomes, HomeError, strict_check
from .codex_rpc import JsonRpcPeer, RpcClosed, RpcError

APP_SERVER_ARGS = ["app-server"]
INITIALIZE = {"clientInfo": {"name": "aida", "title": "AIDA", "version": "1.0"},
              "capabilities": {"experimentalApi": True}}
START_SECONDS = 30.0
STOP_SECONDS = 5.0
READER_JOIN_SECONDS = 2.0
HANDSHAKE_SECONDS = 18.0
MAX_CHILDREN = 2
IDLE_SECONDS = 900.0
STDERR_TAIL_BYTES = 4096
MAX_NOTIFICATION_LINE = 8 * 1024 * 1024

Event = Callable[[str, dict[str, Any], Any], None]


class ServerStartError(HomeError):
    """The child could not be brought to a usable state, with the CLI's own reason."""


def _same_path(left: str, right: Path) -> bool:
    try:
        return os.path.realpath(left) == os.path.realpath(str(right))
    except (OSError, ValueError):
        return False


class AppServer:
    """A live app-server connection plus the home and stderr trail it belongs to."""

    def __init__(self, *, binary: str, home: CodexHome, cwd: Path, on_event: Event,
                 argv_prefix: list[str] | None = None, stderr_dir: Path | None = None,
                 account_label: str = "") -> None:
        self.binary = binary
        self.home = home
        self.cwd = Path(cwd)
        self.account_label = account_label
        self.argv_prefix = list(argv_prefix or [])
        self.stderr_dir = stderr_dir
        self._on_event = on_event
        self._guard = threading.RLock()
        self._process: subprocess.Popen | None = None
        self._peer: JsonRpcPeer | None = None
        self._stderr_path: Path | None = None
        self._dead: str = ""
        self._pruned: list[str] = []
        self._stopped = False
        self._exit: int | None = None
        self.pid: int | None = None
        self.started_at = 0.0
        self.last_used = time.monotonic()
        self.server_info: dict[str, Any] = {}
        self.turns_since_start = 0
        self._login_results: dict[str, dict[str, Any]] = {}

    # -- lifecycle ---------------------------------------------------------

    def start(self, *, timeout: float = START_SECONDS) -> dict[str, Any]:
        with self._guard:
            if self._peer is not None and not self._peer.closed:
                self.last_used = time.monotonic()
                return dict(self.server_info)
            if self._dead:
                raise ServerStartError(self._dead)
        if not Path(self.binary).is_file():
            raise ServerStartError(f"No Codex CLI at {self.binary}; set AIDA_CODEX_BIN if it lives elsewhere")
        refusal = strict_check(self.binary, self.home)
        if refusal:
            # Fail closed before spawning: an unrecognised permission pin would otherwise run a
            # turn with the CLI's own browser, computer-use or skill-install defaults still on.
            raise ServerStartError(f"Codex will not accept AIDA's configuration: {refusal}")
        argv = [*self.argv_prefix, self.binary, *APP_SERVER_ARGS]
        environment = self.home.env()
        # A child that died without a clean teardown left its plaintext trail in this home. Nothing of
        # ours is alive at this point (the guard above returned for a live peer), so removing it cannot
        # cut a running writer's feet out.
        stale = self.home.prune_diagnostics()
        with self._guard:
            self._pruned = stale
        log = self._open_stderr_log()
        try:
            process = subprocess.Popen(argv, cwd=str(self.cwd), env=environment,
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=log, text=True, encoding="utf-8", errors="replace",
                                       bufsize=1, start_new_session=True, close_fds=True)
        except OSError as exc:
            self._close_stderr_log()
            raise ServerStartError(f"The Codex app-server could not be started: {exc.strerror or exc}") from None
        finally:
            if log is not None:
                os.close(log)
        peer = JsonRpcPeer(read=process.stdout, write=process.stdin, name=self.home.account_id,
                           on_event=self._event, on_closed=self._died, timeout=HANDSHAKE_SECONDS)
        with self._guard:
            self._process, self._peer, self.pid = process, peer, process.pid
            self.started_at = time.monotonic()
            self.last_used = self.started_at
        peer.start()
        try:
            info = peer.call("initialize", INITIALIZE, timeout=timeout)
            peer.notify("initialized", {})
        except (RpcError, OSError, ValueError) as exc:
            self.stop()
            notice = self.failure_notice() or str(exc)
            raise ServerStartError(f"Codex did not complete the handshake: {notice}") from None
        # Measured against the installed 0.171.0: `initialize` answers `codex_home`, `user_agent` and
        # `platform` in snake_case, so a camelCase-only read would never see the home the child named
        # and the check below would silently compare nothing.
        named = str(info.get("codex_home") or info.get("codexHome") or "")
        # A child that reports someone else's home is the exact failure this whole layer exists
        # to prevent, so it is refused here rather than noticed later.
        if named and not _same_path(named, self.home.path):
            self.stop()
            raise ServerStartError("Codex reported a home that is not AIDA's, so it was stopped")
        with self._guard:
            self.server_info = {"codex_home": named or str(self.home.path),
                                "home_reported": bool(named),
                                "user_agent": str(info.get("userAgent") or info.get("user_agent") or "")[:80],
                                "platform": str(info.get("platform") or "")[:40]}
            self.last_used = time.monotonic()
        return dict(self.server_info)

    def _open_stderr_log(self):
        if self.stderr_dir is None:
            return subprocess.DEVNULL
        self.stderr_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.stderr_dir, 0o700)
        path = self.stderr_dir / f"app-server-{self.home.account_id}-{secrets.token_hex(4)}.log"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with self._guard:
            self._stderr_path = path
        return descriptor

    def _close_stderr_log(self) -> None:
        with self._guard:
            path, self._stderr_path = self._stderr_path, None
        if path is not None:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass

    def _event(self, method: str, params: dict[str, Any], reply: Any) -> None:
        self.last_used = time.monotonic()
        if method == "account/login/completed" and reply is None:
            login_id = str(params.get("loginId") or "")[:160]
            if login_id:
                with self._guard:
                    self._login_results[login_id] = {
                        "state": "completed" if params.get("success") is True else "failed",
                        "notice": "" if params.get("success") is True
                                  else str(params.get("error") or "Sign-in did not complete.")[:240]}
                    while len(self._login_results) > 16:
                        del self._login_results[next(iter(self._login_results))]
        self._on_event(method, params, reply)

    def login_result(self, login_id: str) -> dict[str, Any] | None:
        # Completion metadata only, scoped to this child. Codes and verification URLs are never
        # included in reports, diagnostics, a conversation, or a durable file.
        with self._guard:
            result = self._login_results.get(login_id)
            return dict(result) if result else None

    def _died(self, notice: str) -> None:
        with self._guard:
            process = self._process
            if not self._dead:
                self._dead = self._death_line(process, notice)
                self.exit_code = process.returncode if process is not None else None
        self._terminate()

    def _death_line(self, process: subprocess.Popen | None, notice: str) -> str:
        tail = ""
        with self._guard:
            path = self._stderr_path
        if path is not None:
            try:
                raw = path.read_text(errors="replace")[-STDERR_TAIL_BYTES:]
                tail = next((line.strip() for line in reversed(raw.splitlines()) if line.strip()), "")
            except OSError:
                tail = ""
        code = process.returncode if process is not None else None
        label = f"exit {code}" if code is not None else notice
        return f"The Codex connection ended ({label}){': ' + tail[:180] if tail else ''}"

    # -- requests ----------------------------------------------------------

    def call(self, method: str, params: dict[str, Any] | None = None, *,
             timeout: float | None = None) -> dict[str, Any]:
        peer = self._live_peer()
        try:
            return peer.call(method, params, timeout=timeout)
        finally:
            self.last_used = time.monotonic()

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        self._live_peer().notify(method, params)
        self.last_used = time.monotonic()

    def respond(self, request_id: Any, *, result: Any = None, error: dict[str, Any] | None = None) -> bool:
        """Answer an approval the child asked for. False means the pipe is gone, which the
        caller must surface as a dead run rather than as a decision the user made."""
        with self._guard:
            peer = self._peer
        if peer is None or peer.closed:
            return False
        try:
            peer.respond(request_id, result=result, error=error)
        except (RpcError, OSError, ValueError):
            return False
        self.last_used = time.monotonic()
        return True

    def _live_peer(self) -> JsonRpcPeer:
        with self._guard:
            peer, dead = self._peer, self._dead
        if peer is None:
            raise ServerStartError(dead or "The Codex connection is not running")
        if peer.closed:
            with self._guard:
                dead = self._dead or f"the connection closed ({peer.closed})"
            raise RpcClosed(dead)
        return peer

    # -- state -------------------------------------------------------------

    @property
    def alive(self) -> bool:
        with self._guard:
            process, peer = self._process, self._peer
        return bool(process is not None and peer is not None and process.poll() is None and not peer.closed)

    @property
    def death_notice(self) -> str:
        with self._guard:
            return self._dead

    def failure_notice(self) -> str:
        with self._guard:
            path, dead = self._stderr_path, self._dead
        tail = ""
        if path is not None:
            try:
                raw = path.read_text(errors="replace")[-STDERR_TAIL_BYTES:]
                tail = next((line.strip() for line in reversed(raw.splitlines()) if line.strip()), "")
            except OSError:
                tail = ""
        return (tail or dead)[:300]

    def idle_seconds(self) -> float:
        return max(0.0, time.monotonic() - self.last_used)

    def report(self) -> dict[str, Any]:
        with self._guard:
            peer = self._peer
            pruned, stopped = list(self._pruned), self._stopped
        return {"account_id": self.home.account_id, "label": self.home.label, "pid": self.pid,
                "alive": self.alive, "home": str(self.home.path), "cwd": str(self.cwd),
                "idle_seconds": round(self.idle_seconds(), 1), "sandboxed": bool(self.argv_prefix),
                "server": dict(self.server_info), **({"dead": self._dead} if self._dead else {}),
                # Present once AIDA has actually looked: a missing key means "no teardown or stale
                # sweep has run", not "this home never wrote a log".
                **({"diagnostics_pruned": pruned} if (stopped or pruned) else {}),
                "rpc": peer.diagnostics() if peer is not None else {}}

    def _terminate(self) -> None:
        with self._guard:
            process = self._process
        if process is None or process.poll() is not None:
            return
        for send in (lambda: os.killpg(os.getpgid(process.pid), 15), process.terminate, process.kill):
            try:
                send()
                break
            except (OSError, ValueError, AttributeError):
                continue
        try:
            process.wait(timeout=STOP_SECONDS)
        except subprocess.TimeoutExpired:
            try:
                process.kill()
                process.wait(timeout=STOP_SECONDS)
            except (OSError, subprocess.TimeoutExpired):
                pass

    def stop(self) -> str:
        """Close the pipes, end the child, drop the stderr trail. Safe to call twice."""
        with self._guard:
            peer = self._peer
            self._peer = None
        if peer is not None:
            peer.close("stopped by AIDA")
        self._terminate()
        if peer is not None and peer._reader is not None:
            # Join before releasing the descriptor: a reader still parked in `readline` on an fd that
            # has been closed can be handed a number a later pipe already owns.
            peer._reader.join(timeout=READER_JOIN_SECONDS)
        with self._guard:
            process = self._process
        if process is not None:
            # The peer only stops using the streams; a replaced child would otherwise keep two pipe
            # fds alive until its Popen is collected, which is two descriptors per crash.
            for stream in (process.stdin, process.stdout):
                try:
                    if stream is not None:
                        stream.close()
                except OSError:
                    pass
        self._close_stderr_log()
        with self._guard:
            self._process = None
        # After the child is gone: its plaintext diagnostic trail names the workspace path, and
        # Option B makes the vault the only durable store.
        removed = self.home.prune_diagnostics()
        with self._guard:
            self._pruned = [*self._pruned, *removed]
            self._stopped = True
        return "stopped"


class AppServerPool:
    """At most one live child per home, capped in total, with idle teardown and death eviction."""

    def __init__(self, *, binary: str, homes: CodexHomes, stderr_dir: Path,
                 max_children: int = MAX_CHILDREN, idle_seconds: float = IDLE_SECONDS,
                 sandbox: Callable[[CodexHome], tuple[list[str], Callable[[], None]]] | None = None) -> None:
        self.binary = binary
        self.homes = homes
        self.stderr_dir = stderr_dir
        self.max_children = max(1, int(max_children))
        self.idle_seconds = float(idle_seconds)
        self.sandbox = sandbox
        self._guard = threading.Lock()
        self._children: dict[str, AppServer] = {}
        self._spawns = 0
        self._last_error = ""

    def acquire(self, account_id: Any, *, cwd: Path, on_event: Event, create: bool = False) -> AppServer:
        self.reap_idle()
        with self._guard:
            current = self._children.get(str(account_id))
            if current is not None and current.alive:
                return current
            if current is not None:
                del self._children[str(account_id)]
                live = len(self._children)
            else:
                live = len(self._children)
            if live >= self.max_children:
                busy = ", ".join(sorted(self._children))
                raise ServerStartError(f"AIDA already has {live} Codex connections open ({busy}). "
                                       "Close one before starting another")
            home = self.homes.ensure(account_id) if create else self.homes.require(account_id)
            prefix, cleanup = (self.sandbox(home) if self.sandbox else ([], None))
            child = AppServer(binary=self.binary, home=home, cwd=Path(cwd), on_event=on_event,
                              argv_prefix=prefix, stderr_dir=self.stderr_dir,
                              account_label=home.label)
            child._sandbox_cleanup = cleanup  # type: ignore[attr-defined]
            self._children[home.account_id] = child
            self._spawns += 1
        try:
            child.start()
        except (HomeError, RpcError, OSError, ValueError) as exc:
            self._retire(child)
            with self._guard:
                self._last_error = str(exc)[:300]
            raise
        return child

    def _retire(self, child: AppServer) -> None:
        child.stop()
        cleanup = getattr(child, "_sandbox_cleanup", None)
        if callable(cleanup):
            cleanup()
        with self._guard:
            if self._children.get(child.home.account_id) is child:
                del self._children[child.home.account_id]

    def drop(self, account_id: Any) -> bool:
        with self._guard:
            child = self._children.pop(str(account_id), None)
        if child is None:
            return False
        self._retire(child)
        return True

    def peek(self, account_id: Any) -> AppServer | None:
        with self._guard:
            child = self._children.get(str(account_id))
        return child if child is not None and child.alive else None

    def reap_idle(self) -> list[str]:
        now = time.monotonic()
        with self._guard:
            stale = [account for account, child in self._children.items()
                     if not child.alive or now - child.last_used > self.idle_seconds]
        for account in stale:
            self.drop(account)
        return stale

    def close_all(self) -> list[str]:
        with self._guard:
            accounts = list(self._children)
        for account in accounts:
            self.drop(account)
        return accounts

    def report(self) -> dict[str, Any]:
        with self._guard:
            children = list(self._children.values())
            spawns, last_error = self._spawns, self._last_error
        return {"children": [child.report() for child in children], "live": sum(1 for c in children if c.alive),
                "capacity": self.max_children, "spawns": spawns,
                **({"last_error": last_error} if last_error else {})}
