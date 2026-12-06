"""AIDA's read-only view of the Codex plan account, through the CLI's own protocol.

The desktop app gets its account card, its *5 hour limit* bar and its weekly countdown from the
app-server JSON-RPC methods `account/read` and `account/rateLimits/read`. AIDA asks the same
installed CLI the same two questions instead of inventing numbers: the child process owns the
credentials, so this module never opens, hashes or copies an auth file, and it never sends a
prompt, so no plan tokens are spent to paint a meter.

The child runs in one home only: the AIDA home of the Codex row that would answer the turn. Since
3 December nothing here may point the CLI at `~/.codex` — a meter read there would spawn a process
in the login directory this Mac already owns, write its plaintext diagnostics into it, and report a
plan that AIDA does not bill. `snapshot()` therefore takes the home explicitly and refuses when it
is missing or is the Mac's own.

Everything returned here is display state for the signed-in user's own screen. It is not written
to the vault, not joined to a memory record and not entered in the usage ledger, because an email
address and a plan tier are account metadata rather than personal history.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from queue import Empty, Queue
from typing import Any

from .codex_home import DIAGNOSTIC_GLOB

# The plan meter moves while a turn runs, but a settings read should not spawn a CLI on every
# poll; one probe per window is what the app itself does.
ACCOUNT_CACHE_SECONDS = 45.0
FAILURE_CACHE_SECONDS = 15.0
HANDSHAKE_SECONDS = 14.0
BINARY_PATTERN = re.compile(r"^[/@.~-][^\s\x00]{0,399}$")
EMAIL_PATTERN = re.compile(r"^[^\s@]{1,64}@[^\s@]{1,190}$")
PLAN_LABELS = {"plus": "Plus", "pro": "Pro", "prolite": "Pro Lite", "free": "Free", "team": "Team",
               "business": "Business", "enterprise": "Enterprise", "edu": "Edu"}
WINDOW_LABELS = {300: "five_hour", 10080: "weekly"}
MAC_LOGIN_CLOSED_NOTICE = (
    "AIDA does not read, write or spend the Codex login this Mac already holds. Each Codex responder "
    "signs into its own AIDA home from Models, and its meter is read there.")
NO_ROW_NOTICE = (
    "No Codex row in Models is signed into an AIDA home, so AIDA reads no plan meter. Your own login on "
    "this Mac is not read and never billed.")


def _safe_text(value: Any, limit: int = 120) -> str:
    if not isinstance(value, str):
        return ""
    return re.sub(r"[\x00-\x1f\x7f]", " ", value).strip()[:limit]


def _percent(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return max(0, min(100, int(round(value))))


def _window(value: Any) -> dict[str, Any] | None:
    """One rate-limit window, projected the way the app's Usage panel labels it."""
    if not isinstance(value, dict):
        return None
    used = _percent(value.get("usedPercent"))
    minutes = value.get("windowDurationMins")
    if used is None or isinstance(minutes, bool) or not isinstance(minutes, (int, float)) or minutes <= 0:
        return None
    resets_at = value.get("resetsAt")
    return {
        "kind": WINDOW_LABELS.get(int(minutes), "window"),
        "minutes": int(minutes),
        "used": used,
        "remaining": 100 - used,
        "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) and not isinstance(resets_at, bool) else 0,
    }


class CodexAccount:
    """Asks the installed Codex CLI who is signed in and how much of the plan is left.

    One instance serves every row: the meter is cached per home, because two rows on the same Mac can
    hold two different accounts and a bar for one must never be painted onto the other.
    """

    def __init__(self, binary: str = "/opt/homebrew/bin/codex") -> None:
        self.binary = binary if BINARY_PATTERN.match(binary or "") else "/opt/homebrew/bin/codex"
        self._guard = threading.Lock()
        self._states: dict[str, dict[str, Any]] = {}
        self._checked_at: dict[str, float] = {}

    # -- shape -------------------------------------------------------------

    @staticmethod
    def _unavailable(notice: str) -> dict[str, Any]:
        # 240, not the default 120: these are AIDA's own refusal sentences, and the one that tells
        # the operator his login is closed must arrive whole rather than cut mid-clause.
        return {"available": False, "signed_in": False, "notice": _safe_text(notice, 240),
                "account": None, "limits": None, "reset_credits": None, "reason": "",
                "home_kind": "", "account_id": "", "trail_left": [], "trail_pruned": 0,
                "home_changed": None}

    @staticmethod
    def _mac_login_home() -> Path:
        return Path.home() / ".codex"

    def _refusal(self, directory: str) -> str:
        """Why this home cannot be probed, or an empty string when it can.

        The rule is stated as code rather than left to convention: an AIDA meter read never spawns a
        child in `~/.codex`, so a caller that passes the Mac's own login directory — by accident or by
        a hand-made request — gets a sentence instead of a plan card.
        """
        if not directory:
            return NO_ROW_NOTICE
        if not Path(directory).is_dir():
            return "That Codex row has no AIDA home yet, so there is no meter to read."
        try:
            if Path(directory).resolve() == self._mac_login_home().resolve():
                return MAC_LOGIN_CLOSED_NOTICE
        except OSError:
            return MAC_LOGIN_CLOSED_NOTICE
        return ""

    def _stale(self, directory: str, *, ok: bool) -> bool:
        limit = ACCOUNT_CACHE_SECONDS if ok else FAILURE_CACHE_SECONDS
        return time.time() - self._checked_at.get(directory, 0.0) >= limit

    def snapshot(self, *, refresh: bool = False, home: str = "", account_id: str = "") -> dict[str, Any]:
        directory = str(Path(home).expanduser()) if home else ""
        refusal = self._refusal(directory)
        if refusal:
            return {**self._unavailable(refusal), "account_id": _safe_text(account_id, 60), "checked_at": 0.0}
        with self._guard:
            state = dict(self._states.get(directory) or self._unavailable("Not checked"))
            checked_at = self._checked_at.get(directory, 0.0)
        if not refresh and state["available"] and not self._stale(directory, ok=True):
            return {**state, "checked_at": checked_at}
        if not refresh and not state["available"] and state["notice"] != "Not checked" \
                and not self._stale(directory, ok=False):
            return {**state, "checked_at": checked_at}
        return self._probe(directory, account_id)

    def cached(self, home: str = "", account_id: str = "") -> dict[str, Any]:
        directory = str(Path(home).expanduser()) if home else ""
        with self._guard:
            state = dict(self._states.get(directory) or self._unavailable(NO_ROW_NOTICE))
            return {**state, "checked_at": self._checked_at.get(directory, 0.0)}

    # -- transport ---------------------------------------------------------

    def resolve_binary(self) -> str | None:
        if Path(self.binary).is_file():
            return self.binary
        found = shutil.which("codex")
        return found if found and Path(found).is_file() else None

    def _env(self, directory: str) -> dict[str, str]:
        # Same discipline as the responder child: a declared PATH, no inherited proxy or keys, and the
        # home written explicitly so the CLI cannot fall back to `~/.codex`.
        return {"PATH": "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(Path.home()),
                "USER": os.environ.get("USER", ""), "LANG": "en_US.UTF-8", "TERM": "dumb",
                "CODEX_HOME": directory}

    def _probe(self, directory: str, account_id: str) -> dict[str, Any]:
        binary = self.resolve_binary()
        if not binary:
            return self._store(directory, self._unavailable("The Codex CLI is not installed on this Mac."), ok=False)
        before = self._home_signature(directory)
        process = None
        try:
            process = subprocess.Popen([binary, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, cwd=directory, env=self._env(directory),
                                       text=True, bufsize=1, close_fds=True)
            assert process.stdin and process.stdout
            out: Queue = Queue()
            reader = threading.Thread(target=self._drain, args=(process.stdout, out), daemon=True)
            reader.start()
            self._call(process.stdin, out, 1, "initialize",
                       {"clientInfo": {"name": "aida", "title": "AIDA", "version": "1"}})
            process.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}) + "\n")
            process.stdin.flush()
            account = self._call(process.stdin, out, 2, "account/read", {})
            rates = self._call(process.stdin, out, 3, "account/rateLimits/read", {})
        except (OSError, ValueError, TimeoutError) as exc:
            # The `finally` below reaps; a second kill would only be noise.
            return self._store(directory, self._evidence(
                self._unavailable(_safe_text(str(exc)) or "The account probe did not answer."),
                directory, before, account_id), ok=False)
        finally:
            if process is not None:
                self._reap(process)
        state = self._evidence(self._project(account, rates), directory, before, account_id)
        return self._store(directory, state, ok=state["available"])

    def _home_signature(self, directory: str) -> tuple[int, int] | None:
        """A stat-only fingerprint of the AIDA home this probe points the CLI at.

        "AIDA owns everything it writes here" is a claim about a directory, so it is measured before and
        after rather than asserted. Entry count plus newest mtime is enough to show that something was
        written; nothing here opens a file.
        """
        try:
            rows = [row.lstat() for row in Path(directory).iterdir()]
        except OSError:
            return None
        return len(rows), max((row.st_mtime_ns for row in rows), default=0)

    def _prune_trail(self, directory: str) -> tuple[list[str], int]:
        """Name then delete the plaintext diagnostics the CLI leaves behind.

        `codex app-server` writes `logs_2.sqlite` wherever it runs, and the measured analytics/otel
        switches do not stop it. This home is AIDA's own, so the same rule that closes a turn's rollout
        applies here: the trail is removed and the names are reported, so an account read cannot be the
        one operation that keeps a plaintext store alive in a row home.
        """
        left: list[str] = []
        pruned = 0
        for row in sorted(Path(directory).glob(DIAGNOSTIC_GLOB)):
            if not row.is_file():
                continue
            try:
                row.unlink()
                pruned += 1
            except OSError:
                left.append(row.name)
        return left, pruned

    def _evidence(self, state: dict[str, Any], directory: str,
                  before: tuple[int, int] | None, account_id: str) -> dict[str, Any]:
        """Attach what the probe's child did to the home it ran in.

        No path is published: the account payload already stays out of the vault, and a home directory
        name is the kind of local detail that has no business in a status response. `home_kind` says the
        meter came from an AIDA row home, `account_id` says which row, `trail_pruned` counts the plaintext
        files deleted afterwards, and `home_changed` is measured rather than asserted.
        """
        after = self._home_signature(directory)
        left, pruned = self._prune_trail(directory)
        return {**state, "home_kind": "row", "account_id": _safe_text(account_id, 60),
                "trail_left": left, "trail_pruned": pruned,
                "home_changed": (before != after) if (before is not None and after is not None) else None}

    @staticmethod
    def _drain(stream, out: Queue) -> None:
        for line in stream:
            line = line.strip()
            if line:
                out.put(line[:8000])

    def _call(self, stdin, out: Queue, request_id: int, method: str, params: dict) -> dict[str, Any]:
        stdin.write(json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}) + "\n")
        stdin.flush()
        deadline = time.monotonic() + HANDSHAKE_SECONDS
        while time.monotonic() < deadline:
            try:
                line = out.get(timeout=max(0.05, deadline - time.monotonic()))
            except Empty:
                continue
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict) or message.get("id") != request_id:
                continue
            if message.get("error"):
                raise ValueError(_safe_text(message["error"].get("message") if isinstance(message["error"], dict)
                                           else message["error"]) or "the account request failed")
            result = message.get("result")
            return result if isinstance(result, dict) else {}
        raise TimeoutError(f"{method} did not answer")

    @staticmethod
    def _reap(process: subprocess.Popen | None) -> None:
        if process is None:
            return
        # Kill and reap first. Closing the pipe the drain thread is blocked on would wait for that
        # read to return, which for a live child means until it exits on its own.
        try:
            process.kill()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            pass
        for stream in (process.stdin, process.stdout):
            try:
                if stream is not None:
                    stream.close()
            except OSError:
                pass

    def _store(self, directory: str, state: dict[str, Any], *, ok: bool) -> dict[str, Any]:
        with self._guard:
            self._states[directory] = dict(state)
            self._checked_at[directory] = time.time()
            checked_at = self._checked_at[directory]
        return {**state, "checked_at": checked_at}

    # -- projection --------------------------------------------------------

    @staticmethod
    def _project(account: dict[str, Any], rates: dict[str, Any]) -> dict[str, Any]:
        payload = account.get("account") if isinstance(account, dict) else None
        signed_in = isinstance(payload, dict) and bool(payload.get("type"))
        email = _safe_text(payload.get("email"), 200) if isinstance(payload, dict) else ""
        email = email if EMAIL_PATTERN.match(email) else ""
        kind = _safe_text(payload.get("type"), 40) if isinstance(payload, dict) else ""
        plan_key = _safe_text(payload.get("planType"), 40).lower() if isinstance(payload, dict) else ""
        user_id = _safe_text(account.get("userId"), 80) if isinstance(account, dict) else ""
        card = None
        if signed_in:
            if kind == "chatgpt":
                label = PLAN_LABELS.get(plan_key, _safe_text(plan_key, 40).title() or "ChatGPT plan")
            else:
                label = {"apikey": "API key", "amzn-bedrock": "Amazon Bedrock",
                         "copilot": "GitHub Copilot"}.get(kind, kind.replace("_", " ").title() or "Signed in")
            card = {"kind": kind, "email": email, "plan": plan_key, "label": label,
                    "account_title": _safe_text(payload.get("workspaceName"), 80) or "Personal account",
                    "user_id_tail": user_id[-6:] if user_id else ""}
        limits = rates.get("rateLimits") if isinstance(rates, dict) else None
        windows = []
        if isinstance(limits, dict):
            windows = [w for w in (_window(limits.get(key)) for key in ("primary", "secondary")) if w]
        credits = limits.get("credits") if isinstance(limits, dict) else None
        reset = rates.get("rateLimitResetCredits") if isinstance(rates, dict) else None
        resets = [item for item in (reset.get("credits") if isinstance(reset, dict) else []) or []
                  if isinstance(item, dict) and _safe_text(item.get("status"), 30) == "available"]
        return {
            "available": bool(signed_in or windows),
            "signed_in": bool(signed_in),
            "requires_openai_auth": bool(account.get("requiresOpenaiAuth")) if isinstance(account, dict) else False,
            "account": card,
            "limits": {
                "windows": windows,
                "reached": bool(isinstance(limits, dict) and limits.get("rateLimitReachedType")),
                "spend_control": bool(isinstance(limits, dict) and limits.get("spendControlReached")),
                "has_credits": bool(isinstance(credits, dict) and credits.get("hasCredits")),
                "unlimited": bool(isinstance(credits, dict) and credits.get("unlimited")),
                "balance": _safe_text(credits.get("balance"), 20) if isinstance(credits, dict) else "",
            } if windows else None,
            # Codex grants these; AIDA only reports them, it never redeems one without a click.
            "reset_credits": {"available": len(resets), "titles": [_safe_text(r.get("title"), 60) for r in resets][:4]}
                             if resets else None,
            "notice": "" if signed_in else "Not signed in to a ChatGPT plan",
            "reason": "",
        }

def describe_window(window: dict[str, Any], *, now: float | None = None) -> dict[str, Any]:
    """Attach the app's own wording to one window: *5-hour limit*, *Resets in 2h 14m*."""
    minutes = int(window.get("minutes") or 0)
    label = "5-hour limit" if minutes == 300 else "Weekly limit" if minutes == 10080 else f"{minutes // 60}-hour limit"
    resets_at = int(window.get("resets_at") or 0)
    text = ""
    if resets_at:
        seconds = max(0, resets_at - int(time.time() if now is None else now))
        days, rest = divmod(seconds, 86400)
        hours, rest = divmod(rest, 3600)
        mins = rest // 60
        if days:
            text = f"Resets in {days}d {hours}h"
        elif hours:
            text = f"Resets in {hours}h {mins}m"
        elif mins:
            text = f"Resets in {mins}m"
        else:
            text = "Resets now"
    return {**window, "label": label, "resets_in": text}


def usage_stop(rates: Any, *, now: float | None = None) -> str:
    """Say when the plan itself refused a turn, from the meter rather than from the error text.

    A turn the plan refuses because usage is spent arrives in the same shape as any other failure, so the
    account's own windows are the only evidence that can tell them apart. An unread meter, or a meter that
    says there is room, returns "" so the CLI's own sentence stands rather than a guessed cause.
    """
    row = rates.get("rateLimits") if isinstance(rates, dict) else None
    if not isinstance(row, dict):
        row = rates if isinstance(rates, dict) else None
    if not isinstance(row, dict):
        return ""
    if row.get("spendControlReached"):
        return ("Codex cannot answer: a spend control on this account is reached, so the plan will not "
                "take another turn until that changes.")
    if not row.get("rateLimitReachedType"):
        return ""
    windows = [describe_window(found, now=now) for found in
               (_window(row.get(key)) for key in ("primary", "secondary")) if found]
    blocked = next((found for found in windows if found["used"] >= 100), None) or (windows[0] if windows else None)
    credits = row.get("credits") if isinstance(row.get("credits"), dict) else {}
    detail = f" Your {blocked['label'].lower()} is spent" if blocked else " The plan reports its usage limit is reached"
    if blocked:
        detail += f" ({blocked['used']}% used)"
        if blocked["resets_in"]:
            detail += f", and it {blocked['resets_in'].lower()}"
    if credits.get("hasCredits") or credits.get("unlimited"):
        detail += " — credits remain, so this limit may not be the whole story"
    resets = rates.get("rateLimitResetCredits") if isinstance(rates, dict) else None
    available = resets.get("availableCount") if isinstance(resets, dict) else None
    if isinstance(available, int) and available > 0:
        detail += f". You have {available} reset credit{'s' if available > 1 else ''} to redeem in Models"
    return f"Codex cannot answer: this plan is out of usage.{detail}."
