"""Line-delimited JSON-RPC against a Codex app-server child.

Framing, correlation and lifecycle only — nothing here knows what a thread or an approval is.
The two properties the harness depends on: the reader thread never blocks on a handler, because
an approval request parks for minutes while notifications must keep arriving; and a closed pipe
wakes every waiting caller once, so a dead child cannot leave a run spinning.
"""
from __future__ import annotations

import json
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable

from .local_inference import InferenceError

JSONRPC = "2.0"
MAX_LINE_BYTES = 8 * 1024 * 1024
MAX_WRITE_QUEUE = 256
MAX_INBOUND_WORKERS = 6
CALL_TIMEOUT_SECONDS = 20.0
NOTIFICATION_BACKLOG = 64

METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
GONE = -32001


class RpcError(InferenceError):
    """One failed JSON-RPC call, carrying the child's own code and message."""

    def __init__(self, message: str, *, code: int = INTERNAL_ERROR, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


class RpcClosed(RpcError):
    """The child went away. A caller must report this, never retry it silently."""

    def __init__(self, message: str = "The Codex connection closed") -> None:
        super().__init__(message, code=GONE)


def _text(value: Any, limit: int = 300) -> str:
    if not isinstance(value, str):
        return ""
    return "".join(char if ord(char) >= 32 else " " for char in value).strip()[:limit]


@dataclass
class _Call:
    method: str
    event: threading.Event = field(default_factory=threading.Event)
    message: dict[str, Any] = field(default_factory=dict)


class JsonRpcPeer:
    """Correlates requests with responses on a child's stdout/stdin pair."""

    def __init__(self, *, read, write, name: str, on_event: Callable[[str, dict[str, Any], Any], None],
                 on_closed: Callable[[str], None] | None = None,
                 max_line: int = MAX_LINE_BYTES, timeout: float = CALL_TIMEOUT_SECONDS) -> None:
        self.name = name[:80]
        self.max_line = max_line
        self.timeout = timeout
        self.on_event = on_event
        self.on_closed = on_closed
        self._read = read
        self._write = write
        self._guard = threading.Lock()
        self._pending: dict[int, _Call] = {}
        self._next_id = 0
        self._queue: "deque[str]" = deque()
        self._space = threading.Semaphore(MAX_WRITE_QUEUE)
        self._closed: str | None = None
        self._started = False
        self._reader: threading.Thread | None = None
        self._writer: threading.Thread | None = None
        self._inbound = 0
        self.recent: deque[dict[str, Any]] = deque(maxlen=NOTIFICATION_BACKLOG)

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        with self._guard:
            if self._started:
                return
            self._started = True
        self._writer = threading.Thread(target=self._write_loop, name=f"codex-rpc-w-{self.name}", daemon=True)
        self._reader = threading.Thread(target=self._read_loop, name=f"codex-rpc-r-{self.name}", daemon=True)
        self._writer.start()
        self._reader.start()

    def close(self, notice: str = "closed") -> None:
        """Idempotent: the reader's EOF, an explicit stop and a failed write all land here."""
        with self._guard:
            already = self._closed
            self._closed = notice
            waiting = list(self._pending.values())
            self._pending.clear()
        for call in waiting:
            call.message = {"error": {"code": GONE, "message": f"the connection closed ({notice})"}}
            call.event.set()
        self._space.release()
        if already is None and self.on_closed is not None:
            try:
                self.on_closed(notice)
            except Exception:
                # A teardown notice must not be the reason the reader thread dies.
                pass

    @property
    def closed(self) -> str | None:
        with self._guard:
            return self._closed

    # -- outbound ----------------------------------------------------------

    def _send(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        if len(line) > self.max_line:
            raise RpcError("A Codex message exceeded its size limit")
        if not self._space.acquire(timeout=5.0):
            raise RpcClosed("the writer queue is full")
        with self._guard:
            if self._closed is not None:
                raise RpcClosed(self._closed)
            self._queue.append(line)

    def _write_loop(self) -> None:
        while True:
            try:
                line = self._queue_popleft()
            except IndexError:
                if self.closed is not None:
                    return
                continue
            if line is None:
                return
            try:
                self._write.write(line + "\n")
                self._write.flush()
            except (OSError, ValueError):
                self.close("write failed")
                return
            self._space.release()

    def _queue_popleft(self) -> str | None:
        with self._guard:
            if self._closed is not None and not self._queue:
                return None
            if not self._queue:
                raise IndexError
            return self._queue.popleft()

    def call(self, method: str, params: dict[str, Any] | None = None,
             *, timeout: float | None = None) -> dict[str, Any]:
        """One request, answered or raised. Never retried here: a repeat of `turn/start`
        would be a second billed turn, and a repeat of an approval answer is a second side effect."""
        if not isinstance(method, str) or not method or len(method) > 80:
            raise RpcError("A Codex method name is invalid", code=INVALID_PARAMS)
        deadline_after = self.timeout if timeout is None else max(0.05, float(timeout))
        with self._guard:
            if self._closed is not None:
                raise RpcClosed(self._closed)
            self._next_id += 1
            request_id = self._next_id
            entry = _Call(method)
            self._pending[request_id] = entry
        try:
            self._send({"jsonrpc": JSONRPC, "id": request_id, "method": method, "params": params or {}})
        except RpcError:
            with self._guard:
                self._pending.pop(request_id, None)
            raise
        if not entry.event.wait(deadline_after):
            with self._guard:
                self._pending.pop(request_id, None)
            raise RpcError(f"{method} did not answer within {deadline_after:.0f}s", code=GONE)
        message = entry.message
        if message.get("error"):
            error = message["error"]
            detail = error if isinstance(error, dict) else {"message": error}
            raise RpcError(_text(detail.get("message")) or f"{method} failed",
                           code=detail.get("code") if isinstance(detail.get("code"), int) else INTERNAL_ERROR,
                           data=detail.get("data"))
        result = message.get("result")
        return result if isinstance(result, dict) else {} if result is None else {"value": result}

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        self._send({"jsonrpc": JSONRPC, "method": method, "params": params or {}})

    def respond(self, request_id: Any, *, result: Any = None, error: dict[str, Any] | None = None) -> None:
        if request_id is None:
            return
        if error is not None:
            self._send({"jsonrpc": JSONRPC, "id": request_id, "error": error})
        else:
            self._send({"jsonrpc": JSONRPC, "id": request_id, "result": result if result is not None else {}})

    # -- inbound -----------------------------------------------------------

    def _read_loop(self) -> None:
        try:
            for line in self._read:
                if self.closed is not None:
                    return
                if len(line) > self.max_line:
                    self.close("oversized line")
                    return
                line = line.strip()
                if line:
                    self._receive(line)
        except (OSError, ValueError):
            pass
        self.close("end of stream")

    def _receive(self, line: str) -> None:
        try:
            message = json.loads(line)
        except ValueError:
            self.recent.append({"at": time.time(), "method": "<unparsed>", "bytes": len(line)})
            return
        if not isinstance(message, dict):
            return
        request_id = message.get("id")
        method = message.get("method")
        if isinstance(method, str) and request_id is not None:
            self._dispatch_inbound(method, message.get("params") or {}, request_id)
            return
        if isinstance(method, str):
            self.recent.append({"at": time.time(), "method": method[:80]})
            try:
                self.on_event(method, message.get("params") or {}, None)
            except Exception as exc:
                self.recent.append({"at": time.time(), "method": "<handler-error>", "error": type(exc).__name__})
            return
        if request_id is None:
            return
        with self._guard:
            entry = self._pending.pop(request_id, None)
        if entry is None:
            return
        entry.message = message
        entry.event.set()

    def _dispatch_inbound(self, method: str, params: dict[str, Any], request_id: Any) -> None:
        with self._guard:
            if self.inbound_workers_at_limit():
                self.recent.append({"at": time.time(), "method": method[:80], "refused": True})
                self.respond(request_id, error={"code": INTERNAL_ERROR,
                                                "message": "AIDA has too many open Codex requests"})
                return
            self._inbound += 1

        def work() -> None:
            try:
                self.recent.append({"at": time.time(), "method": method[:80], "request": True})
                self.on_event(method, params,
                              lambda result=None, error=None: self.respond(
                                  request_id, result=result, error=error))
            except Exception as exc:
                self.respond(request_id, error={"code": INTERNAL_ERROR, "message": type(exc).__name__})
            finally:
                with self._guard:
                    self._inbound -= 1

        threading.Thread(target=work, name=f"codex-rpc-i-{self.name}", daemon=True).start()

    def inbound_workers_at_limit(self) -> bool:
        return self._inbound >= MAX_INBOUND_WORKERS

    def diagnostics(self) -> dict[str, Any]:
        with self._guard:
            return {"name": self.name, "closed": self._closed, "pending": len(self._pending),
                    "queued": len(self._queue), "inbound": self._inbound,
                    "last": [row["method"] for row in list(self.recent)[-12:]]}
