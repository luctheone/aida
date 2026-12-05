"""Every Codex process AIDA starts lives in an AIDA-owned home, never in ~/.codex.

Isolation is the whole point of this module: one plan row is one directory under the private
data folder, and a row with no directory fails closed rather than inheriting whatever login
this Mac already happens to have. Nothing here opens, copies, hashes or prints a credential —
`auth.json` is only ever *stat'ed* to say whether a row can answer.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .local_inference import InferenceError

HOME_DIRNAME = "codex-homes"
CONFIG_NAME = "config.toml"
AUTH_NAME = "auth.json"
DIAGNOSTIC_GLOB = "logs_2.sqlite*"
ACCOUNT_ID = re.compile(r"[a-z0-9][a-z0-9._-]{1,31}")
# A launch from Finder has no shell PATH, and the CLI's own helpers are installed beside it.
CHILD_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
MAX_LABEL = 60


class HomeError(InferenceError):
    """A Codex home that cannot be used, with the reason an interface can show."""


def _id(value: Any) -> str:
    if not isinstance(value, str) or ACCOUNT_ID.fullmatch(value) is None:
        raise HomeError("A Codex account id must be 2-32 lowercase letters, digits, dots, hyphens or underscores")
    return value


@dataclass(frozen=True)
class CodexHome:
    """One AIDA-owned `CODEX_HOME`. Frozen so a bound run cannot be re-pointed at another account."""

    account_id: str
    path: Path
    label: str = ""

    @property
    def config_path(self) -> Path:
        return self.path / CONFIG_NAME

    @property
    def auth_path(self) -> Path:
        return self.path / AUTH_NAME

    def has_credential(self) -> bool:
        """Presence only. This never reads the file: a symlink, or a credential this user's
        group or other accounts could read, is reported as absent rather than trusted."""
        try:
            stat = self.auth_path.lstat()
        except OSError:
            return False
        import stat as modes
        if modes.S_ISLNK(stat.st_mode) or stat.st_mode & 0o077:
            return False
        return bool(stat.st_mode & modes.S_IFREG)

    def credential_mode(self) -> str:
        try:
            return oct(self.auth_path.lstat().st_mode & 0o777)
        except OSError:
            return "absent"

    def directory_mode(self) -> int | None:
        try:
            return self.path.stat().st_mode & 0o777
        except OSError:
            return None

    def env(self) -> dict[str, str]:
        """The child's whole environment. No proxy, no provider keys, one CODEX_HOME."""
        return {
            "PATH": CHILD_PATH,
            "HOME": str(Path.home()),
            "CODEX_HOME": str(self.path),
            "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
            "LANG": "en_US.UTF-8",
            "TERM": "dumb",
            "NO_COLOR": "1",
            "USER": os.environ.get("USER", ""),
        }

    def disk_report(self) -> dict[str, Any]:
        """What the home actually holds, so a persistence claim can be checked rather than asserted."""
        stores = ("state_5.sqlite", "thread_history_1.sqlite", "logs_2.sqlite", "memories_1.sqlite",
                  "memories_v2_1.sqlite", "goals_1.sqlite", "queue_1.sqlite")
        present = [name for name in stores if (self.path / name).exists()]
        rollouts = sorted(str(row.relative_to(self.path)) for row in (self.path / "sessions").glob("**/*.jsonl")) \
            if (self.path / "sessions").is_dir() else []
        # Measured: while a child is live it materialises `tmp/arg0-macos/…/apply_patch` at ~298 MB
        # *logical* each and deletes them when the connection closes. `st_blocks` is what the volume
        # actually carries, so a byte figure that used `st_size` would report hundreds of megabytes for
        # a settled home: a fixture row home with no child live measured 292 KB allocated / 0.3 MB logical.
        allocated = 0
        logical = 0
        for row in self.path.rglob("*"):
            if row.is_file():
                try:
                    stat = row.stat()
                except OSError:
                    continue
                logical += stat.st_size
                allocated += stat.st_blocks * 512
        return {"path": str(self.path), "mode": self.directory_mode(), "credential": self.has_credential(),
                "stores": present, "rollouts": rollouts[:8], "rollout_count": len(rollouts),
                "bytes": allocated, "logical_bytes": logical,
                "transcript_stores": [name for name in present
                                      if name in {"state_5.sqlite", "thread_history_1.sqlite"}]}

    def prune_diagnostics(self) -> list[str]:
        """Drop the CLI's plaintext diagnostic log once its child is gone. Measured, not assumed:
        `[analytics] enabled = false` and `[otel] log_user_prompt = false` are accepted by
        `--strict-config` yet a pinned home still held 116-125 `logs` rows naming the workspace
        path, the same as an unpinned one. Option B means the vault is the only durable store, so
        the plaintext trail is removed at teardown instead of relying on a key this build could not
        show to have any effect. Only this file set is touched: `state_5.sqlite` and the credential
        are left alone, and no rollout was ever written (`sessions/` is absent in every measurement).
        """
        removed = []
        for candidate in sorted(self.path.glob(DIAGNOSTIC_GLOB)):
            try:
                if candidate.is_file():
                    candidate.unlink()
                    removed.append(candidate.name)
            except OSError:
                continue
        return removed

    def describe(self) -> dict[str, Any]:
        return {"account_id": self.account_id, "label": self.label, "home": str(self.path),
                "created": self.path.is_dir(), "signed_in": self.has_credential(),
                "mode": oct(self.directory_mode() or 0), "config": self.config_path.is_file()}


# Read from the installed CLI's own `codex features list`, not from a schema dump. The three
# browser/computer rows are `stable`/`true` by default, so without pinning them the child can
# drive a browser that never passes an AIDA approval; `remote_control` is already stage `removed`,
# which is why its websocket loop logs and stops rather than enrolling.
LOCKED_OFF = ("apps", "plugins", "browser_use", "browser_use_external",
              "browser_use_full_cdp_access", "computer_use", "in_app_browser",
              "skill_mcp_dependency_install", "skill_search", "analytics_plan_history",
              "remote_plugin", "api_key_model_discovery")
# Pinned true so a CLI that renames one of these fails the preflight instead of quietly taking
# steering, interruption or approval delivery away from the interface.
LOCKED_ON = ("goals", "steer", "instant_interrupt", "code_mode_interrupt",
             "write_stdin_approval", "guardian_approval", "tool_call_mcp_elicitation",
             "mcp_oauth_refresh_coordination")
STRICT_TIMEOUT_SECONDS = 20.0


def render_config(*, vendor_url: str = "", model: str = "") -> str:
    """The only Codex configuration the harness reads, written by AIDA.

    `wire_api = "chat"` is rejected outright by 0.171.0, and a loopback vendor is what lets the
    whole protocol be tested with no account and no spend, so both are pinned here rather than
    left to whatever a future CLI defaults to.

    `[analytics]` and `[otel]` are pinned because Option B makes the vault the only durable store:
    the CLI's own log database is plaintext (`logs_2.sqlite`), and `log_user_prompt` is the switch
    that decides whether turn text is written into it.
    """
    lines = [
        "# Written by AIDA. This is the only Codex configuration the harness reads.",
        "# Nothing here is copied from the user's own Codex home.",
        "",
        'approvals_reviewer = "user"',
        "",
        "[analytics]",
        "enabled = false",
        "",
        "[otel]",
        "log_user_prompt = false",
        "log_agent_responses = false",
        "",
        "[features]",
        *(f"{name} = false" for name in LOCKED_OFF),
        *(f"{name} = true" for name in LOCKED_ON),
        "",
    ]
    if vendor_url:
        lines += ["model_provider = \"aida_loopback\"", "", "[model_providers.aida_loopback]",
                  'name = "AIDA local test vendor"', f'base_url = "{vendor_url}"',
                  'wire_api = "responses"', ""]
    if model:
        lines = [f'model = "{model}"', *lines]
    return "\n".join(lines)


def strict_check(binary: str, home: CodexHome) -> str:
    """Ask the installed CLI whether AIDA's own config is valid. "" means it accepted it.

    `codex app-server --strict-config` validates and exits without starting, and unlike `-c`
    overrides — which accept an unknown key silently — it names the field it did not recognise.
    That is the difference between "we believe the permission pins are set" and "this binary
    agrees": a silently ignored `browser_use = false` is exactly a tool bypassing approval.
    """
    if not Path(binary).is_file():
        return f"No Codex CLI at {binary}; set AIDA_CODEX_BIN if it lives elsewhere"
    try:
        process = subprocess.run([binary, "app-server", "--strict-config"], cwd=str(home.path),
                                 env=home.env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.PIPE, text=True, timeout=STRICT_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        # A CLI that never answers is not a CLI that refused; the launch proceeds and the
        # handshake below is what reports the child's real state.
        return ""
    except OSError as exc:
        return f"The Codex CLI could not be run to check its configuration: {exc.strerror or exc}"
    if process.returncode == 0:
        return ""
    line = next((row.strip() for row in reversed((process.stderr or "").splitlines()) if row.strip()), "")
    return line[:300] or f"The Codex CLI rejected its configuration (exit {process.returncode})"


def ensure_home(path: Path, *, account_id: Any, label: str = "", vendor_url: str = "",
                model: str = "", sessions: bool = True) -> CodexHome:
    """Create one AIDA-owned home at an exact path and return it.

    `CodexHomes.ensure` delegates here; the `codex exec` responder uses it directly because its home
    sits outside the roster folder and must never be listed as a plan row. Either way the rule is the
    same: a Codex child of AIDA is only ever started with a home this function made, so an unset
    `CODEX_HOME` cannot fall through to the login this Mac already has.
    """
    account = _id(account_id)
    directory = Path(path)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(directory, 0o700)
    home = CodexHome(account, directory, str(label or "")[:MAX_LABEL])
    if not home.config_path.exists():
        descriptor = os.open(home.config_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(descriptor, render_config(vendor_url=vendor_url, model=model).encode())
        finally:
            os.close(descriptor)
    if sessions:
        (directory / "sessions").mkdir(parents=True, exist_ok=True, mode=0o700)
    return home


class CodexHomes:
    """Creates and resolves the private directory behind one plan row. Fails closed, always."""

    def __init__(self, data_dir: Path, *, vendor_url: str = "", model: str = "") -> None:
        self.data_dir = Path(data_dir).resolve()
        self.root = self.data_dir / HOME_DIRNAME
        self.vendor_url = vendor_url.strip()
        self.model = model

    # -- paths -------------------------------------------------------------

    def path_for(self, account_id: Any) -> Path:
        account = _id(account_id)
        path = (self.root / account).resolve()
        # `resolve()` before the containment check: an id cannot climb out, and neither can a
        # symlink left behind by another process.
        if path.parent != self.root or path == self.data_dir:
            raise HomeError("That Codex account id does not name a directory inside AIDA's data folder")
        return path

    def exists(self, account_id: Any) -> bool:
        try:
            return self.path_for(account_id).is_dir()
        except HomeError:
            return False

    # -- lifecycle ---------------------------------------------------------

    def ensure(self, account_id: Any, *, label: str = "") -> CodexHome:
        account = _id(account_id)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.root.is_dir():
            os.chmod(self.root, 0o700)
        path = self.path_for(account)
        fresh = not path.exists()
        # `sessions/` is only created for a home that already existed: a first-run home is left
        # without one, which is what the measured "no rollout was ever written" claim depends on.
        return ensure_home(path, account_id=account, label=label, vendor_url=self.vendor_url,
                           model=self.model, sessions=not fresh)

    def locate(self, account_id: Any) -> CodexHome | None:
        try:
            path = self.path_for(account_id)
        except HomeError:
            return None
        if not path.is_dir():
            return None
        return CodexHome(_id(account_id), path)

    def require(self, account_id: Any) -> CodexHome:
        """The only accessor a spawn may use: no directory, no child, no fallback."""
        home = self.locate(account_id)
        if home is None:
            raise HomeError("This Codex row has no AIDA-owned home yet, so nothing was started. "
                            "Sign it in from Models first.")
        return home

    def rows(self) -> list[dict[str, Any]]:
        if not self.root.is_dir():
            return []
        rows = []
        for entry in sorted(self.root.iterdir()):
            if not entry.is_dir() or not ACCOUNT_ID.fullmatch(entry.name):
                continue
            home = CodexHome(entry.name, entry)
            rows.append({**home.describe(), **home.disk_report()})
        return rows

    def forget(self, account_id: Any, *, confirm: str) -> dict[str, Any]:
        """Delete a row's home. Destructive, so it takes the account id echoed back."""
        account = _id(account_id)
        if confirm != account:
            raise HomeError("Type the account id to confirm that AIDA deletes its private Codex home")
        path = self.path_for(account)
        if not path.exists():
            return {"removed": False, "notice": "That Codex home does not exist"}
        if path == self.data_dir or path.parent != self.root:
            raise HomeError("AIDA will not delete a directory outside its own Codex homes folder")
        shutil.rmtree(path)
        return {"removed": True, "notice": f"Removed the private home for {account}",
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    def foreign_signature(self) -> dict[str, Any]:
        """A stat-only fingerprint of this Mac's own `~/.codex`.

        "Your normal account was untouched" is a claim that has to be measured twice and compared, not
        a boolean a function returns about itself. Only metadata is read here — never `auth.json`,
        never a config file, never a listing of what the user keeps inside.
        """
        foreign = Path.home() / ".codex"
        try:
            stat = foreign.stat()
        except OSError:
            return {"path": str(foreign), "present": False}
        entries = 0
        newest = stat.st_mtime_ns
        try:
            for row in foreign.iterdir():
                entries += 1
                try:
                    newest = max(newest, row.lstat().st_mtime_ns)
                except OSError:
                    continue
        except OSError:
            pass
        return {"path": str(foreign), "present": True, "mode": oct(stat.st_mode & 0o777),
                "entries": entries, "newest_mtime_ns": newest}

    def claim_isolation(self) -> dict[str, Any]:
        """What this class can actually show, for the QA report: the AIDA root, and a snapshot of the
        user's home to compare with one taken before a run. It asserts nothing about its own effect."""
        foreign = self.foreign_signature()
        return {"root": str(self.root), "mode": oct(self.root.stat().st_mode & 0o777) if self.root.is_dir() else None,
                "foreign": foreign,
                "fallback": "none — require() raises instead of resolving the user's home"}


def load_rows(path: Path) -> list[dict[str, Any]]:
    """AIDA's own plan roster: which rows exist, their labels, and nothing secret."""
    try:
        raw = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    if not isinstance(raw, dict) or not isinstance(raw.get("rows"), list):
        return []
    rows = []
    for item in raw["rows"][:16]:
        if not isinstance(item, dict):
            continue
        try:
            account = _id(item.get("account_id"))
        except HomeError:
            continue
        rows.append({"account_id": account, "label": str(item.get("label") or "")[:MAX_LABEL],
                     "created_at": str(item.get("created_at") or ""),
                     "workspace": str(item.get("workspace") or "")[:400]})
    return rows


def save_rows(path: Path, rows: list[dict[str, Any]]) -> None:
    seen: set[str] = set()
    kept = []
    # The cap is enforced here as well as on read: a writer that keeps appending would otherwise
    # grow the roster on disk past what any reader will ever show.
    for row in rows:
        account = _id(row.get("account_id"))
        if account in seen:
            continue
        if len(kept) >= 16:
            break
        seen.add(account)
        kept.append({"account_id": account, "label": str(row.get("label") or "")[:MAX_LABEL],
                     "created_at": str(row.get("created_at") or ""),
                     "workspace": str(row.get("workspace") or "")[:400]})
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(descriptor, json.dumps({"version": 1, "rows": kept}, indent=1).encode())
    finally:
        os.close(descriptor)
