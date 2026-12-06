"""Counts-only usage ledger for model requests; never stores prompt or answer text.

Token accounting exists so plan sizing comes from measured draw rather than
estimates. Every row records numbers and flags only.
"""
from __future__ import annotations

import json
import os
import re
import stat
import threading
import time
from pathlib import Path
from typing import Any

MAX_LINE = 4096
# Vendor catalog ids carry a slash ("anthropic/claude-4.5-sonnet"). This column is a
# label in a JSON line, never a path, so the slash is admitted and everything else is not.
SAFE = re.compile(r"[A-Za-z0-9._:/-]{0,80}\Z")
# A Codex row id only: `/` and `:` are excluded so a path or a URL cannot be recorded as an account.
ACCOUNT_ID = re.compile(r"[A-Za-z0-9._-]{1,60}\Z")
FIELDS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens",
          "reasoning_output_tokens", "prompt_chars", "answer_chars", "cost_credits")


def _clean(value: Any, limit: int = 80) -> str | None:
    if not isinstance(value, str) or not SAFE.match(value):
        return None
    return value[:limit]


def _safe_notice(value: Any) -> str | None:
    """One countable line about a failure: no prompt text and no absolute paths."""
    if not isinstance(value, str):
        return None
    text = re.sub(r"/(?:Users|private|var|home)/[^\s'\"`]+", "<path>", " ".join(value.split()))
    return text[:200] or None


# Providers report the same counts under different names; the ledger keeps one.
METRIC_ALIASES = (("input_tokens", ("input_tokens", "prompt_eval_count")),
                  ("output_tokens", ("output_tokens", "eval_count")),
                  ("cached_input_tokens", ("cached_input_tokens",)),
                  ("cache_write_input_tokens", ("cache_write_input_tokens",)),
                  ("reasoning_output_tokens", ("reasoning_output_tokens",)))


def _money(value: Any) -> float:
    """A spend figure is a small non-negative number, or it is not recorded."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    return round(float(value), 6) if 0 <= value < 100_000 else 0.0


def _count(value: Any) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 and value < 100_000_000 else 0


def _row_group(row: dict[str, Any]) -> str:
    """Which spend bucket a request belongs to, preferring the kind recorded with it."""
    recorded = str(row.get("group") or "").strip()
    if recorded:
        return recorded
    name = str(row.get("provider") or "unknown")
    return "plan" if name in {"codex", "gemini"} else "local" if name == "local" else "metered"


class UsageLedger:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._guard = threading.Lock()

    def record(self, *, provider: str, model: Any, outcome: str, elapsed_seconds: Any = None,
               memory_used: Any = False, protected_included: Any = False,
               metrics: dict[str, Any] | None = None, prompt_chars: int = 0,
               answer_chars: int = 0, notice: Any = None, group: Any = None,
               account: Any = None) -> dict[str, Any]:
        row = {"t": round(time.time(), 3), "provider": _clean(provider) or "unknown",
               "model": _clean(model), "outcome": _clean(outcome, 40) or "unknown",
               "elapsed_ms": _count(int(elapsed_seconds * 1000)) if isinstance(elapsed_seconds, (int, float)) and not isinstance(elapsed_seconds, bool) else 0,
               "memory_used": bool(memory_used), "protected_included": bool(protected_included),
               "prompt_chars": _count(prompt_chars), "answer_chars": _count(answer_chars)}
        # A bridge is neither a plan nor a metered key, and the roster it belonged to can be
        # edited away later, so the spend kind is recorded with the request that made it.
        kind = _clean(group, 20)
        if kind:
            row["group"] = kind
        source = metrics if isinstance(metrics, dict) else {}
        # A second Codex row is a second person's subscription, so a turn has to say which row paid for it.
        # The run's own binding wins over the metrics because a turn that never ran reports no metrics at all,
        # and a spent-plan failure is the row the reader most needs attributed. Only a minted id qualifies: no slash
        # and no colon, because a path- or URL-shaped value would carry a username into a log of counts.
        raw_account = account if isinstance(account, str) and account else source.get("account_id")
        if isinstance(raw_account, str) and ACCOUNT_ID.match(raw_account):
            row["account"] = raw_account[:60]
        for target, keys in METRIC_ALIASES:
            row[target] = next((_count(source[key]) for key in keys if source.get(key) is not None), 0)
        # Metered endpoints report a per-request price; a subscription reports nothing.
        row["cost_credits"] = next((_money(source[key]) for key in ("cost_credits", "cost")
                                    if source.get(key) is not None), 0.0)
        if row["input_tokens"] and row["cached_input_tokens"]:
            # Anything not served from cache had to be paid for this turn.
            row["uncached_input_tokens"] = max(0, row["input_tokens"] - row["cached_input_tokens"])
        else:
            row["uncached_input_tokens"] = row["input_tokens"]
        text = _safe_notice(notice)
        if text:
            row["notice"] = text
        with self._guard:
            self._append(row)
        return row

    def _append(self, row: dict[str, Any]) -> None:
        directory = self.path.parent
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        info = directory.stat()
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
            raise ValueError("Usage ledger directory must be private and owned by this user")
        if self.path.is_symlink():
            raise ValueError("Usage ledger must not be a symbolic link")
        descriptor = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(descriptor, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(row, ensure_ascii=False, allow_nan=False, sort_keys=True) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
        except OSError:
            os.close(descriptor)
            raise

    def rows(self, *, limit: int = 5000) -> list[dict[str, Any]]:
        try:
            descriptor = os.open(self.path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except FileNotFoundError:
            return []
        except OSError:
            return []
        lines: list[str] = []
        with os.fdopen(descriptor, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                lines.append(line)
                if len(lines) > limit:
                    del lines[0]
        rows: list[dict[str, Any]] = []
        for line in lines[-limit:]:
            if len(line) > MAX_LINE:
                continue
            try:
                value = json.loads(line)
            except ValueError:
                continue
            if isinstance(value, dict):
                rows.append(value)
        return rows

    def summary(self, *, window_days: int = 14) -> dict[str, Any]:
        """Roll up measured draw per provider/model and warn about cache misses."""
        rows = self.rows()
        cutoff = time.time() - window_days * 86400
        recent = [row for row in rows if isinstance(row.get("t"), (int, float)) and row["t"] >= cutoff]
        totals: dict[str, dict[str, Any]] = {}
        groups: dict[str, dict[str, Any]] = {}
        days: dict[str, dict[str, Any]] = {}
        for row in recent:
            key = f"{row.get('provider')}|{row.get('model')}"
            bucket = totals.setdefault(key, {"provider": row.get("provider"), "model": row.get("model"),
                                             "requests": 0, "input_tokens": 0, "cached_input_tokens": 0,
                                             "uncached_input_tokens": 0, "output_tokens": 0,
                                             "reasoning_output_tokens": 0, "cost_credits": 0.0, "errors": 0})
            for source, target in (("input_tokens", "input_tokens"), ("cached_input_tokens", "cached_input_tokens"),
                                   ("uncached_input_tokens", "uncached_input_tokens"),
                                   ("output_tokens", "output_tokens"),
                                   ("reasoning_output_tokens", "reasoning_output_tokens"),
                                   ("cost_credits", "cost_credits")):
                bucket[target] += _money(row.get(source)) if target == "cost_credits" else _count(row.get(source))
            bucket["requests"] += 1
            if row.get("outcome") != "completed":
                bucket["errors"] += 1
            # A subscription, a metered key and a bridge on this Mac are three different
            # kinds of spend; the UI must never show them as one number.
            group = _row_group(row)
            rolled = groups.setdefault(group, {"group": group, "requests": 0, "input_tokens": 0,
                                               "uncached_input_tokens": 0, "output_tokens": 0,
                                               "cost_credits": 0.0, "errors": 0, "models": set()})
            rolled["requests"] += 1
            rolled["input_tokens"] += _count(row.get("input_tokens"))
            rolled["uncached_input_tokens"] += _count(row.get("uncached_input_tokens"))
            rolled["output_tokens"] += _count(row.get("output_tokens"))
            rolled["cost_credits"] = _money(rolled["cost_credits"] + _money(row.get("cost_credits")))
            if row.get("outcome") != "completed":
                rolled["errors"] += 1
            if row.get("model"):
                rolled["models"].add(str(row["model"])[:120])
            day = time.strftime("%Y-%m-%d", time.localtime(row["t"]))
            daily = days.setdefault(day, {"requests": 0, "input_tokens": 0, "uncached_input_tokens": 0,
                                          "output_tokens": 0, "codex_requests": 0})
            daily["requests"] += 1
            daily["input_tokens"] += _count(row.get("input_tokens"))
            daily["uncached_input_tokens"] += _count(row.get("uncached_input_tokens"))
            daily["output_tokens"] += _count(row.get("output_tokens"))
            if row.get("provider") == "codex":
                daily["codex_requests"] += 1
        codex = [row for row in recent if row.get("provider") == "codex"]
        inputs = sorted(_count(row.get("input_tokens")) for row in codex)
        elapsed = sorted(_count(row.get("elapsed_ms")) for row in codex if _count(row.get("elapsed_ms")))
        protected = [row for row in codex if row.get("protected_included")]
        endpoint_rows = [row for row in recent if str(row.get("provider") or "").startswith("endpoint:")]
        metered = [row for row in endpoint_rows if _row_group(row) != "bridge"]
        bridge = [row for row in endpoint_rows if _row_group(row) == "bridge"]
        summary = {"window_days": window_days, "rows_total": len(rows), "rows_in_window": len(recent),
                   "by_model": sorted(totals.values(), key=lambda item: (-item["requests"], str(item["model"]))),
                   "by_group": sorted(({**item, "models": sorted(item["models"])[:12]} for item in groups.values()),
                                       key=lambda item: -item["requests"]),
                   "by_day": [dict(day=value, date=key) for key, value in sorted(days.items())][-30:],
                   "metered": {"requests": len(metered),
                               "total_cost_credits": _money(sum(_money(row.get("cost_credits")) for row in metered)),
                               "models": sorted({str(row.get("model")) for row in metered if row.get("model")})[:12]},
                   "bridge": {"requests": len(bridge),
                              "total_cost_credits": _money(sum(_money(row.get("cost_credits")) for row in bridge)),
                              "models": sorted({str(row.get("model")) for row in bridge if row.get("model")})[:12]},
                   "codex": {"requests": len(codex),
                             "median_input_tokens": inputs[len(inputs) // 2] if inputs else 0,
                             "max_input_tokens": inputs[-1] if inputs else 0,
                             "total_uncached_input_tokens": sum(_count(row.get("uncached_input_tokens")) for row in codex),
                             "median_elapsed_ms": elapsed[len(elapsed) // 2] if elapsed else 0,
                             "protected_requests": len(protected)}}
        return summary
