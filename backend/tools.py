"""Project-scoped tools, local permissions and prepared actions for review.

The model can read, list and search permitted paths. Applying an edit or
starting a command requires the runner to approve the prepared action first.
Only metadata goes into the optional tool history.
"""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
import stat
import uuid

MAX_READ_BYTES = 1_000_000
MAX_LIST_ENTRIES = 200
MAX_ROOTS = 8
MAX_EDIT_BYTES = 1_000_000
MAX_DIFF_BYTES = 48_000
MAX_READ_CHARS = 24_000
MAX_SEARCH_FILES = 350
MAX_SEARCH_ENTRIES = 1800
MAX_SEARCH_BYTES = 8_000_000
MAX_SEARCH_RESULTS = 40
MAX_COMMAND_OUTPUT = 24_000
MAX_COMMAND_ARG = 8_000
MAX_COMMAND_ARGS_BYTES = 32_000
COMMAND_SECONDS = 60

# Names that are never readable or editable through a tool, wherever they sit.
DENIED_NAMES = {
    ".ssh", ".gnupg", ".aws", "id_rsa", "id_ed25519",
    ".azure", ".codex", ".claude", ".git", ".netrc", ".npmrc", ".pypirc",
    ".docker", ".kube", ".password-store", ".git-credentials", ".gitconfig",
    "cookies", "login data", "credentials.json", "secrets.json",
    "vault.sqlite3", "vault.sqlite3-wal", "vault.sqlite3-shm", "vault-key.local", "vault-key.secure", "agent.token",
    "models.json", "tools.json", "tools-history.jsonl",
    "auth.json", "keychains",
}
DENIED_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".keychain", ".keychain-db")
SEARCH_SKIP = {"node_modules", ".venv", "venv", "__pycache__", "dist", "build", "coverage", "target", ".next"}

TOOL_NAMES = frozenset({"file_read", "file_list", "file_search", "code_edit_propose", "command_run"})


class ToolError(ValueError):
    """A tool call was refused, or its arguments were invalid."""


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@dataclass(frozen=True)
class ScreenGrant:
    """One user-chosen screen/window/tab AIDA may look at, and nothing else."""

    kind: str  # "screen" | "window" | "tab"
    target_id: str
    label: str
    app_name: str = ""
    url: str = ""
    grant_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    created_at: str = field(default_factory=lambda: _utcnow().isoformat())
    expires_in_seconds: int = 3600

    def is_active(self, now: datetime | None = None) -> bool:
        try:
            created = datetime.fromisoformat(self.created_at)
        except ValueError:
            return False
        return (now or _utcnow()) < created + timedelta(seconds=self.expires_in_seconds)

    def to_public(self) -> dict[str, object]:
        return {
            "kind": self.kind,
            "target_id": self.target_id,
            "label": self.label,
            "app_name": self.app_name,
            "url": self.url,
            "grant_id": self.grant_id,
            "created_at": self.created_at,
            "expires_in_seconds": self.expires_in_seconds,
        }

    @classmethod
    def from_dict(cls, value: dict[str, object]) -> "ScreenGrant":
        if not isinstance(value, dict) or set(value) != {
            "kind", "target_id", "label", "app_name", "url",
            "grant_id", "created_at", "expires_in_seconds",
        }:
            raise ValueError("Invalid screen grant")
        if value["kind"] not in {"screen", "window", "tab"}:
            raise ValueError("Screen grant kind must be screen, window or tab")
        for key in ("target_id", "label", "grant_id", "created_at"):
            if not isinstance(value[key], str) or not value[key]:
                raise ValueError("Screen grant text fields must be non-empty strings")
        for key in ("app_name", "url"):
            if not isinstance(value[key], str):
                raise ValueError("Screen grant app_name and url must be strings")
        if type(value["expires_in_seconds"]) is not int or not 60 <= value["expires_in_seconds"] <= 86400:
            raise ValueError("Screen grant expiry must be 60..86400 seconds")
        return cls(**{k: value[k] for k in (
            "kind", "target_id", "label", "app_name", "url",
            "grant_id", "created_at", "expires_in_seconds")})


class ScreenGrantRegistry:
    """At most one active screen grant. Granting a new one revokes the old."""

    def __init__(self, grant: ScreenGrant | None = None) -> None:
        self._grant = grant

    def grant(self, grant: ScreenGrant) -> ScreenGrant:
        self._grant = grant
        return grant

    def revoke(self) -> None:
        self._grant = None

    def active(self) -> ScreenGrant | None:
        if self._grant is not None and not self._grant.is_active():
            self._grant = None
        return self._grant

    def list_available_targets(self) -> dict[str, object]:
        # No enumeration here on purpose. A real picker needs the native
        # desktop layer (ScreenCaptureKit / CGWindowList) and a macOS
        # screen-recording consent prompt. Until that picker exists, the
        # honest answer is an empty list, not an invented one.
        return {
            "available": [],
            "reason": (
                "Screen, window and tab enumeration lives in the native "
                "desktop layer (ScreenCaptureKit / CGWindowList) and is "
                "not implemented yet. No screen is shared by default."
            ),
        }


@dataclass
class ToolPermissions:
    """Durable agent permissions. Everything defaults to off, no roots."""

    tools_enabled: bool = False
    file_read: bool = False
    file_list: bool = False
    code_edit_propose: bool = False
    read_roots: list[str] = field(default_factory=list)
    edit_roots: list[str] = field(default_factory=list)
    screen_grant: ScreenGrant | None = None
    selected_folder: str | None = None
    file_search: bool = False
    command_run: bool = False
    browser_use: bool = False
    computer_use: bool = False

    def to_public(self) -> dict[str, object]:
        return {
            "tools_enabled": self.tools_enabled,
            "file_read": self.file_read,
            "file_list": self.file_list,
            "code_edit_propose": self.code_edit_propose,
            "read_roots": list(self.read_roots),
            "edit_roots": list(self.edit_roots),
            "screen_grant": self.screen_grant.to_public() if self.screen_grant else None,
            "selected_folder": self.selected_folder,
            "file_search": self.file_search,
            "command_run": self.command_run,
            "browser_use": self.browser_use,
            "computer_use": self.computer_use,
        }

    def to_dict(self) -> dict[str, object]:
        return {"version": 1, **self.to_public()}

    @classmethod
    def from_dict(cls, value: dict[str, object]) -> "ToolPermissions":
        required = {
            "version", "tools_enabled", "file_read", "file_list",
            "code_edit_propose", "read_roots", "edit_roots", "screen_grant",
        }
        switches = ("file_search", "command_run", "browser_use", "computer_use")
        optional = {"selected_folder", *switches}
        if not isinstance(value, dict) or not required <= set(value) <= required | optional:
            raise ValueError("Invalid tool permissions")
        if value["version"] != 1 or type(value["version"]) is not int:
            raise ValueError("Unsupported tool permissions version")
        for key in ("tools_enabled", "file_read", "file_list", "code_edit_propose"):
            if type(value[key]) is not bool:
                raise ValueError("Tool permission switches must be booleans")
        for key in switches:
            if type(value.get(key, False)) is not bool:
                raise ValueError("Tool permission switches must be booleans")
        selected = value.get("selected_folder")
        if selected is not None and (not isinstance(selected, str) or not selected.startswith("/") or not _safe_path_text(selected)):
            raise ValueError("Selected folder must be an absolute path or null")
        roots: dict[str, list[str]] = {}
        for key in ("read_roots", "edit_roots"):
            raw = value[key]
            if not isinstance(raw, list) or len(raw) > MAX_ROOTS:
                raise ValueError("Tool permission roots must be a list of at most 8 paths")
            checked: list[str] = []
            for item in raw:
                if not isinstance(item, str) or not item.startswith("/") or not _safe_path_text(item):
                    raise ValueError("Tool permission roots must be absolute paths")
                if item in checked:
                    raise ValueError("Tool permission roots must not repeat")
                checked.append(item)
            roots[key] = checked
        grant = value["screen_grant"]
        if grant is not None and not isinstance(grant, dict):
            raise ValueError("Screen grant must be an object or null")
        return cls(
            tools_enabled=value["tools_enabled"],
            file_read=value["file_read"],
            file_list=value["file_list"],
            code_edit_propose=value["code_edit_propose"],
            read_roots=roots["read_roots"],
            edit_roots=roots["edit_roots"],
            screen_grant=ScreenGrant.from_dict(grant) if grant is not None else None,
            selected_folder=selected,
            **{key: value.get(key, False) for key in switches},
        )

    @classmethod
    def load(cls, path: Path) -> "ToolPermissions":
        try:
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except FileNotFoundError:
            return cls()
        except OSError:
            return cls()
        try:
            with os.fdopen(descriptor, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or info.st_size > 65_536:
                    return cls()
                value = json.loads(source.read(65_537))
            return cls.from_dict(value)
        except (OSError, ValueError, TypeError):
            return cls()

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        parent = path.parent.stat()
        if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) & 0o077:
            raise ValueError("Tool permission directory must be owned by you and mode 0700")
        if path.is_symlink():
            raise ValueError("Tool permission file must not be a symbolic link")
        temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w") as target:
                json.dump(self.to_dict(), target)
                target.write("\n")
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def _safe_path_text(value: str) -> bool:
    return 0 < len(value) <= 4096 and not any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)


def _safe_command_text(value: str) -> bool:
    """A script is a legitimate argument, so newlines and tabs stay allowed; nothing else invisible does."""
    return 0 < len(value) <= MAX_COMMAND_ARG and not any(
        unicodedata.category(char) in {"Cc", "Cs"} and char not in "\n\t" for char in value)


def _is_denied(path: Path) -> bool:
    parts = tuple(unicodedata.normalize("NFC", part).casefold() for part in path.parts)
    if any(part in DENIED_NAMES or part == ".env" or part.startswith(".env.") or part.endswith(DENIED_SUFFIXES) for part in parts):
        return True
    return any(parts[index:index + 2] == ("application support", "aida") for index in range(len(parts)))


def validate_project_folder(path: str) -> Path:
    """Canonicalize a user-selected directory and reject broad OS/private roots."""
    if not isinstance(path, str) or not _safe_path_text(path) or not Path(path).is_absolute():
        raise ToolError("Choose an absolute project folder")
    candidate = Path(path)
    try:
        folder = candidate.resolve(strict=True)
        home = Path.home().resolve(strict=True)
        if not folder.is_dir():
            raise ToolError("The selected project folder is unavailable")
    except (OSError, RuntimeError) as exc:
        raise ToolError("The selected project folder is unavailable") from exc
    if folder == home or folder in home.parents or _is_denied(candidate) or _is_denied(folder):
        raise ToolError("Choose a specific project folder")
    if any(folder.is_relative_to(directory) for directory in (Path("/System"), Path("/usr"), Path("/bin"), Path("/sbin"), Path("/Library"), Path("/opt/homebrew"), Path("/dev"), home / "Library")):
        raise ToolError("System and Library folders cannot be selected as projects")
    return folder


def _locate(path: object, roots: list[str], *, relative: bool) -> tuple[Path, Path]:
    if not isinstance(path, str) or not _safe_path_text(path):
        raise ToolError("Choose a valid project path")
    candidate = Path(path)
    if ".." in candidate.parts or (not candidate.is_absolute() and not relative):
        raise ToolError("Use a path within the project without parent traversal")
    if _is_denied(candidate):
        raise ToolError("Tool path is a protected credential or application file")
    for raw_root in roots:
        original = Path(raw_root)
        try:
            root = original.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if candidate.is_absolute():
            relative_to = next((prefix for prefix in (original, root) if candidate.is_relative_to(prefix)), None)
            if relative_to is None:
                continue
            inside = candidate.relative_to(relative_to)
        else:
            inside = candidate
        if _is_denied(root / inside):
            raise ToolError("Tool path is a protected credential or application file")
        return root, inside
    raise ToolError("Tool path is outside the granted project")


@contextmanager
def _open_directory(folder: Path) -> Iterator[int]:
    """Walk physical directories with openat/O_NOFOLLOW, including the root."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    descriptor = os.open(folder.anchor, flags)
    try:
        for part in folder.parts[1:]:
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        yield descriptor
    finally:
        os.close(descriptor)


def _read_regular(parent: int, name: str, limit: int) -> tuple[bytes, os.stat_result]:
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ToolError("Tool path must be a regular, single-link file")
        if info.st_size > limit:
            raise ToolError("File exceeds the tool's read limit")
        data = handle.read(limit + 1)
        if len(data) > limit:
            raise ToolError("File exceeds the tool's read limit")
        return data, info


def _decode(data: bytes) -> str:
    if b"\x00" in data:
        raise ToolError("File is not UTF-8 text")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ToolError("File is not UTF-8 text") from exc


def _identity(info: os.stat_result) -> tuple[int, int]:
    return info.st_dev, info.st_ino


def _encoded(value: object, label: str) -> bytes:
    if not isinstance(value, str) or "\x00" in value:
        raise ToolError(f"{label} must be text")
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ToolError(f"{label} must be UTF-8 text") from exc
    if len(encoded) > MAX_EDIT_BYTES:
        raise ToolError(f"{label} exceeds the 1 MB edit limit")
    return encoded


def _edit_diff(before: str, after: str, path: Path, *, create: bool) -> str:
    """The text a person reviews before an edit is applied. Empty means nothing to approve."""
    target = path.as_posix()
    rows = list(difflib.unified_diff(
        before.splitlines(), after.splitlines(),
        fromfile="/dev/null" if create else target, tofile=f"b/{target}", n=3, lineterm=""))
    if not rows:
        raise ToolError("The edit contains no changes to review")
    return "\n".join(rows)


def _write_edit(parent: int, name: str, edit: "StagedEdit", mode: int) -> None:
    """Land exactly the approved bytes inside the already-opened directory.

    The write goes to a private sibling file that is renamed over the target, so a
    reader never sees half an edit, and every step stays relative to `parent` so a
    swapped symlink cannot redirect the write outside the coding folder. The reviewed
    file's own mode is restored; a new file is created private.
    """
    temp = f".aida-edit-{uuid.uuid4().hex}.tmp"
    descriptor = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(edit.updated)
            handle.flush()
            os.fchmod(handle.fileno(), mode)
            os.fsync(handle.fileno())
        os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    except BaseException:
        try:
            os.unlink(temp, dir_fd=parent)
        except OSError:
            pass
        raise


def append_history(history_path: Path | None, record: dict[str, object]) -> None:
    """Append one history line. History is local-only; never file contents."""
    if history_path is None:
        return
    history_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    entry = {"ts": _utcnow().isoformat(), **record}
    try:
        descriptor = os.open(history_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(descriptor, "a") as target:
            info = os.fstat(target.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or info.st_nlink != 1:
                raise ToolError("Tool history must be a private regular file")
            target.write(json.dumps(entry, ensure_ascii=False) + "\n")
            target.flush()
            os.fsync(target.fileno())
    except OSError as exc:
        raise ToolError("Could not write tool history") from exc


@dataclass(frozen=True)
class StagedEdit:
    root: Path
    path: Path
    directory_identity: tuple[int, int]
    original_identity: tuple[int, int] | None
    original_digest: bytes | None
    updated: bytes = field(repr=False)
    diff: str = field(repr=False)
    old_lines: int
    new_lines: int

    def preview(self) -> dict[str, object]:
        return {"path": str(self.root / self.path), "applied": False, "diff": self.diff,
                "old_lines": self.old_lines, "new_lines": self.new_lines, "creates_file": self.original_identity is None}


@dataclass(frozen=True)
class PreparedCommand:
    root: Path
    root_identity: tuple[int, int]
    executable: Path
    executable_identity: tuple[int, int, int, int]
    argv: tuple[str, ...]

    def preview(self) -> dict[str, object]:
        return {"argv": list(self.argv), "executable": str(self.executable), "cwd": str(self.root),
                "timeout_seconds": COMMAND_SECONDS, "isolation": "macOS sandbox · no network"}


SANDBOX_EXEC = "/usr/bin/sandbox-exec"
COMMAND_PATH_DIRS = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")
# A profile that denies every write still needs these nodes, or ordinary `> /dev/null` redirection fails.
COMMAND_DEVICE_NODES = ("/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper", "/dev/tty")
# What the operator approves is one exact argv, not a program's appetite for credentials.
COMMAND_DENIED_READ_DIRS = ("~/.ssh", "~/.gnupg", "~/.aws", "~/.codex", "~/.config/gh", "~/Library/Keychains")
COMMAND_KILL_GRACE_SECONDS = 2.0
COMMAND_POLL_SECONDS = 0.1
COMMAND_READ_BYTES = 65_536


class _BoundedStream:
    """Keep the first and last halves of a stream so a chatty build still shows how it ended."""

    def __init__(self, limit: int) -> None:
        self.edge = max(1, limit // 2)
        self.head = bytearray()
        self.tail = bytearray()
        self.total = 0

    def write(self, chunk: bytes) -> None:
        self.total += len(chunk)
        room = self.edge - len(self.head)
        if room > 0:
            self.head += chunk[:room]
            chunk = chunk[room:]
        if not chunk:
            return
        self.tail += chunk
        del self.tail[:-self.edge]

    def read(self) -> tuple[str, bool]:
        if self.total <= self.edge * 2:
            return (bytes(self.head) + bytes(self.tail)).decode("utf-8", "replace"), False
        elided = self.total - len(self.head) - len(self.tail)
        marker = f"\n… {elided:,} bytes not shown …\n".encode()
        return (bytes(self.head) + marker + bytes(self.tail)).decode("utf-8", "replace"), True


def _resolve_command(root: Path, name: str) -> tuple[Path, tuple[int, int, int, int]]:
    """Find the program an approved argv names, without consulting PATH.

    The lookup is repeated before execution and compared, so it has to be stable: a system directory
    or a file inside the selected folder, never an inherited PATH entry or a symbolic link that could
    be repointed between approval and run.
    """
    candidates: list[Path] = []
    if "/" in name:
        selected, inside = _locate(name, [str(root)], relative=True)
        candidates.append(selected / inside)
    else:
        candidates.extend(Path(directory) / name for directory in COMMAND_PATH_DIRS)
    for candidate in candidates:
        try:
            info = os.lstat(candidate)
        except OSError:
            continue
        if not stat.S_ISREG(info.st_mode):
            raise ToolError("The program is not a regular file, so it cannot be pinned between approval and run")
        if not os.access(candidate, os.X_OK):
            raise ToolError("The program is not executable")
        return candidate, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
    if "/" in name:
        raise ToolError("The program inside the selected folder is not runnable")
    raise ToolError(f"{name} is not one of the system programs AIDA can run. Run it yourself if it is needed.")


def _sandbox_profile(root: Path, temp_dir: Path, read_denied: Sequence[Path]) -> tuple[str, dict[str, str]]:
    """Build a fail-closed-on-the-dangerous-axes profile: no network, writes only where approved.

    Paths are handed to sandbox-exec as -D parameters because a subpath filter compares against the
    resolved path; /tmp and /Users/…/Documents both need realpath before the child will be allowed to
    write anything.
    """
    params = {"ROOT": os.path.realpath(str(root)), "TMP": os.path.realpath(str(temp_dir))}
    rules = ["(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)",
             "(allow file-write-data " + " ".join(f'(literal "{node}")' for node in COMMAND_DEVICE_NODES) + ")",
             '(allow file-write* (subpath (param "ROOT")) (subpath (param "TMP")))']
    blocked = [Path(entry).expanduser() for entry in (*COMMAND_DENIED_READ_DIRS, *[str(path) for path in read_denied])]
    filters = []
    for index, path in enumerate(dict.fromkeys(os.path.realpath(str(entry)) for entry in blocked)):
        key = f"PRIV{index}"
        params[key] = path
        filters.append(f'(subpath (param "{key}"))')
    if filters:
        rules.append("(deny file-read* " + " ".join(filters) + ")")
    return "".join(rules), params


def _command_environment(temp_dir: Path) -> dict[str, str]:
    """A fixed small environment: inheriting AIDA's would hand a command any exported token."""
    home = str(Path.home())
    return {"PATH": ":".join(COMMAND_PATH_DIRS), "HOME": home, "TMPDIR": str(temp_dir),
            "USER": os.environ.get("USER") or Path(home).name, "LANG": os.environ.get("LANG") or "en_US.UTF-8"}


def _terminate_process_group(proc: subprocess.Popen) -> None:
    """Signal the whole group: a build leaves children alive after the shell it was started from."""
    for signal_number, grace in ((signal.SIGTERM, COMMAND_KILL_GRACE_SECONDS), (signal.SIGKILL, 0.0)):
        try:
            os.killpg(os.getpgid(proc.pid), signal_number)
        except OSError:
            return
        deadline = time.monotonic() + grace
        while proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        if proc.poll() is not None:
            return


def _run_sandboxed(command: PreparedCommand, cancel: Callable[[], bool] | None = None,
                   *, read_denied: Sequence[Path] = ()) -> dict[str, object]:
    """Run an approved argv under sandbox-exec with no network and writes limited to its folder.

    The run gets a private scratch TMPDIR that is deleted afterwards, so a command cannot leave
    artefacts in the project outside the folder the operator approved, and it cannot outlive the budget.
    """
    temp_dir = Path(tempfile.mkdtemp(prefix="aida-command-"))
    profile, params = _sandbox_profile(command.root, temp_dir, read_denied)
    argv = [SANDBOX_EXEC, "-p", profile]
    for key, value in params.items():
        argv += ["-D", f"{key}={value}"]
    argv += [str(command.executable), *[str(part) for part in command.argv[1:]]]
    try:
        proc = subprocess.Popen(argv, cwd=str(command.root), stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True,
                                env=_command_environment(temp_dir), start_new_session=True)
    except OSError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise ToolError("The sandboxed command could not start") from exc
    stdout, stderr = _BoundedStream(MAX_COMMAND_OUTPUT), _BoundedStream(MAX_COMMAND_OUTPUT)
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout.fileno(), selectors.EVENT_READ, stdout)
    selector.register(proc.stderr.fileno(), selectors.EVENT_READ, stderr)
    started = time.monotonic()
    deadline = started + COMMAND_SECONDS
    stop_reason = ""
    open_streams = 2
    try:
        while True:
            if cancel is not None and cancel():
                stop_reason = "cancelled"
            elif time.monotonic() >= deadline:
                stop_reason = "timed_out"
            if stop_reason:
                _terminate_process_group(proc)
                break
            for key, _ in selector.select(COMMAND_POLL_SECONDS):
                try:
                    chunk = os.read(key.fd, COMMAND_READ_BYTES)
                except OSError:
                    chunk = b""
                if chunk:
                    key.data.write(chunk)
                    continue
                selector.unregister(key.fd)
                open_streams -= 1
            if open_streams == 0 and proc.poll() is not None:
                break
        exit_code = proc.wait()
    finally:
        selector.close()
        for stream in (proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()
        if proc.poll() is None:
            _terminate_process_group(proc)
            proc.wait()
        shutil.rmtree(temp_dir, ignore_errors=True)
    shown_stdout, cut_stdout = stdout.read()
    shown_stderr, cut_stderr = stderr.read()
    return {"ok": True, "argv": list(command.argv), "cwd": str(command.root), "exit_code": exit_code,
            "timed_out": stop_reason == "timed_out", "cancelled": stop_reason == "cancelled",
            "duration_seconds": round(time.monotonic() - started, 2),
            "stdout": shown_stdout, "stderr": shown_stderr,
            "truncated": cut_stdout or cut_stderr, "sandbox": "sandbox-exec · no network · writes in the selected folder"}


class ToolHarness:
    """Check permissions and execute tools within a user-selected project."""

    def __init__(self, permissions: ToolPermissions, history_path: Path | None = None, *, require_selected_folder: bool = False) -> None:
        self.permissions = permissions
        self.history_path = history_path
        self.require_selected_folder = require_selected_folder
        self.screen_registry = ScreenGrantRegistry(permissions.screen_grant)

    def _require(self, capability: str) -> None:
        if not self.permissions.tools_enabled:
            raise ToolError("Agent tools are off. Turn them on in Settings.")
        if not getattr(self.permissions, capability):
            raise ToolError(f"Capability {capability} is not granted.")

    def _selected(self) -> Path:
        if not self.permissions.selected_folder:
            raise ToolError("Select a coding folder first")
        return validate_project_folder(self.permissions.selected_folder)

    def _path(self, path: object, *, write: bool = False) -> tuple[Path, Path]:
        if self.require_selected_folder or self.permissions.selected_folder:
            selected = self._selected()
            return _locate(path, [str(selected)], relative=True)
        roots = self.permissions.edit_roots if write else self.permissions.read_roots
        return _locate(path, roots, relative=False)

    def execute(self, name: str, args: dict[str, object]) -> dict[str, object]:
        if name not in TOOL_NAMES or not isinstance(args, dict):
            raise ToolError("Unknown project tool or invalid arguments")
        try:
            if name == "file_read":
                self._fields(args, {"path"}, {"start_line", "max_lines"})
                result = self.file_read(args["path"], args.get("start_line"), args.get("max_lines"))
            elif name == "file_list":
                self._fields(args, set(), {"path"})
                result = self.file_list(args.get("path", "."))
            elif name == "file_search":
                self._fields(args, {"query"}, {"path"})
                result = self.file_search(args["query"], args.get("path", "."))
            elif name == "code_edit_propose":
                result = self.stage_edit(args).preview()
            else:
                raise ToolError("Command execution needs user approval")
        except ToolError:
            append_history(self.history_path, {"tool": name, "ok": False})
            raise
        append_history(self.history_path, {"tool": name, "ok": True, "path": result.get("path"),
                    **{key: result[key] for key in ("size_bytes", "lines", "old_lines", "new_lines") if key in result}})
        return result

    @staticmethod
    def _fields(args: dict[str, object], required: set[str], optional: set[str]) -> None:
        if not isinstance(args, dict) or not required <= set(args) <= required | optional:
            raise ToolError("Tool arguments do not match its schema")

    def file_read(self, path: object, start_line: object = None, max_lines: object = None) -> dict[str, object]:
        self._require("file_read")
        root, inside = self._path(path)
        if not inside.parts:
            raise ToolError("Choose a file inside the project")
        try:
            with _open_directory(root / inside.parent) as parent:
                data, _ = _read_regular(parent, inside.name, MAX_READ_BYTES)
        except OSError as exc:
            raise ToolError("File is unavailable or uses a symbolic link") from exc
        text = _decode(data)
        result = {"path": str(root / inside), "size_bytes": len(data),
                  "lines": text.count("\n") + (1 if text else 0), "content": text}
        if self.require_selected_folder or start_line is not None or max_lines is not None:
            start = 1 if start_line is None else start_line
            limit = 120 if max_lines is None else max_lines
            if type(start) is not int or not 1 <= start <= MAX_READ_BYTES or type(limit) is not int or not 1 <= limit <= 200:
                raise ToolError("Use a positive start line and at most 200 lines per read")
            lines = text.splitlines(keepends=True)
            selected = "".join(lines[start - 1:start - 1 + limit])
            result.update(content=selected[:MAX_READ_CHARS], start_line=start,
                          truncated=len(selected) > MAX_READ_CHARS or start - 1 + limit < len(lines))
        return result

    def file_list(self, path: object) -> dict[str, object]:
        self._require("file_list")
        root, inside = self._path(path)
        folder = root / inside
        result = []
        truncated = False
        try:
            with _open_directory(folder) as descriptor, os.scandir(descriptor) as scan:
                for index, entry in enumerate(scan):
                    if index >= MAX_LIST_ENTRIES:
                        truncated = True
                        break
                    if _is_denied(folder / entry.name) or not _safe_path_text(entry.name):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1):
                        result.append({"name": entry.name, "is_dir": stat.S_ISDIR(info.st_mode),
                                       "size_bytes": info.st_size if stat.S_ISREG(info.st_mode) else 0})
        except OSError as exc:
            raise ToolError("Directory is unavailable or uses a symbolic link") from exc
        return {"path": str(folder), "entries": sorted(result, key=lambda row: row["name"]), "truncated": truncated}

    def file_search(self, query: object, path: object = ".") -> dict[str, object]:
        self._require("file_search")
        if not isinstance(query, str) or not query.strip() or len(query) > 300 or any(char in query for char in "\x00\n\r"):
            raise ToolError("Search needs a literal text query of up to 300 characters")
        root, inside = self._path(path)
        query = query.casefold()
        matches: list[dict[str, object]] = []
        pending = [root / inside]
        scanned = scanned_bytes = entries = 0
        deadline = time.monotonic() + 2
        truncated = False
        while pending:
            folder = pending.pop()
            try:
                with _open_directory(folder) as descriptor, os.scandir(descriptor) as scan:
                    for entry in scan:
                        entries += 1
                        if entries > MAX_SEARCH_ENTRIES or scanned >= MAX_SEARCH_FILES or scanned_bytes >= MAX_SEARCH_BYTES or len(matches) >= MAX_SEARCH_RESULTS or time.monotonic() >= deadline:
                            truncated = True
                            break
                        file = folder / entry.name
                        if entry.name in SEARCH_SKIP or _is_denied(file) or not _safe_path_text(entry.name):
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(file)
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        scanned += 1
                        limit = min(160_000, MAX_SEARCH_BYTES - scanned_bytes)
                        try:
                            data, _ = _read_regular(descriptor, entry.name, limit)
                            scanned_bytes += len(data)
                            content = _decode(data)
                        except (OSError, ToolError):
                            continue
                        for number, line in enumerate(content.splitlines(), start=1):
                            offset = line.casefold().find(query)
                            if offset >= 0:
                                matches.append({"path": str(file.relative_to(root)), "line": number,
                                                "text": line[max(0, offset - 100):offset + 300]})
                                if len(matches) >= MAX_SEARCH_RESULTS:
                                    truncated = True
                                    break
            except OSError as exc:
                if folder == root / inside:
                    raise ToolError("Search directory is unavailable or uses a symbolic link") from exc
            if truncated:
                break
        return {"path": str(root / inside), "matches": matches, "files_scanned": scanned, "truncated": truncated}

    def propose_code_edit(self, path: str, old_text: str, new_text: str) -> dict[str, object]:
        return self.stage_edit({"path": path, "old_text": old_text, "new_text": new_text}).preview()

    def stage_edit(self, args: dict[str, object]) -> StagedEdit:
        self._require("code_edit_propose")
        self._fields(args, {"path", "new_text"}, {"old_text", "create"})
        create = args.get("create", False)
        if type(create) is not bool:
            raise ToolError("Create must be a boolean")
        old = _encoded(args.get("old_text", ""), "Text to replace")
        new = _encoded(args["new_text"], "Replacement")
        root, inside = self._path(args["path"], write=True)
        if not inside.parts:
            raise ToolError("Choose a file inside the project")
        try:
            with _open_directory(root / inside.parent) as parent:
                directory_identity = _identity(os.fstat(parent))
                if create:
                    if old:
                        raise ToolError("A new file has no text to replace")
                    try:
                        os.stat(inside.name, dir_fd=parent, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        raise ToolError("The proposed new file already exists")
                    data, identity, digest, updated = b"", None, None, new
                else:
                    data, info = _read_regular(parent, inside.name, MAX_EDIT_BYTES)
                    if not old or data.count(old) != 1:
                        raise ToolError("The text to replace must occur exactly once in the file")
                    updated = data.replace(old, new, 1)
                    identity, digest = _identity(info), hashlib.sha256(data).digest()
        except OSError as exc:
            raise ToolError("Edit target is unavailable or uses a symbolic link") from exc
        if len(updated) > MAX_EDIT_BYTES or (not create and updated == data):
            raise ToolError("The edit must change the file and fit within 1 MB")
        before, after = _decode(data), _decode(updated)
        diff = _edit_diff(before, after, inside, create=create)
        if len(diff.encode("utf-8")) > MAX_DIFF_BYTES:
            raise ToolError("The diff is too large to review. Split the edit into smaller changes.")
        return StagedEdit(root, inside, directory_identity, identity, digest, updated, diff,
                          before.count("\n") + bool(before), after.count("\n") + bool(after))

    def apply_edit(self, edit: StagedEdit) -> dict[str, object]:
        """Write precisely the approved bytes if the reviewed file is still current."""
        self._require("code_edit_propose")
        root, inside = self._path(str(edit.root / edit.path), write=True)
        if root != edit.root or inside != edit.path:
            raise ToolError("The coding folder changed after this edit was proposed")
        try:
            with _open_directory(root / inside.parent) as parent:
                if _identity(os.fstat(parent)) != edit.directory_identity:
                    raise ToolError("The edit directory changed. Request a fresh diff.")
                mode = 0o600
                if edit.original_identity is not None:
                    data, info = _read_regular(parent, inside.name, MAX_EDIT_BYTES)
                    if _identity(info) != edit.original_identity or hashlib.sha256(data).digest() != edit.original_digest:
                        raise ToolError("The file changed. Request a fresh diff.")
                    mode = stat.S_IMODE(info.st_mode) & 0o777
                append_history(self.history_path, {"tool": "code_edit_apply", "path": str(root / inside), "phase": "approved"})
                _write_edit(parent, inside.name, edit, mode)
        except OSError as exc:
            raise ToolError("The approved edit could not be applied") from exc
        return {"path": str(root / inside), "applied": True, "size_bytes": len(edit.updated)}

    def prepare_command(self, args: dict[str, object]) -> PreparedCommand:
        self._require("command_run")
        self._fields(args, {"argv"}, set())
        argv = args["argv"]
        if not isinstance(argv, list) or not 1 <= len(argv) <= 32 or not all(isinstance(arg, str) for arg in argv) \
                or not _safe_path_text(argv[0]) or not all(_safe_command_text(arg) for arg in argv[1:]) \
                or sum(len(arg) for arg in argv) > MAX_COMMAND_ARGS_BYTES:
            raise ToolError("Use a program name followed by a list of up to 31 arguments")
        if sys.platform != "darwin" or not os.access("/usr/bin/sandbox-exec", os.X_OK):
            raise ToolError("The macOS command sandbox is unavailable")
        root = self._selected()
        try:
            executable, identity = _resolve_command(root, argv[0])
            return PreparedCommand(root, _identity(root.stat()), executable, identity, tuple(argv))
        except OSError as exc:
            raise ToolError("The requested program is unavailable") from exc

    def run_command(self, command: PreparedCommand, *, cancel: Callable[[], bool] | None = None) -> dict[str, object]:
        """Run an approved argv with no network and writes confined to the selected folder."""
        self._require("command_run")
        current = self.prepare_command({"argv": list(command.argv)})
        if current != command:
            raise ToolError("The selected folder or executable changed. Request approval again.")
        if cancel and cancel():
            raise ToolError("Command cancelled")
        # The vault and its key live in this directory, so a command cannot read them however it was
        # approved. Nothing about the run's output belongs in the history file, which keeps metadata only.
        protected = [self.history_path.parent] if self.history_path is not None else []
        if any(command.root == parent or command.root.is_relative_to(parent) for parent in protected):
            protected = []
        append_history(self.history_path, {"tool": "command_run", "path": str(command.root), "phase": "approved"})
        result = _run_sandboxed(command, cancel, read_denied=protected)
        append_history(self.history_path, {"tool": "command_run", "path": str(command.root),
                    "exit_code": result["exit_code"], "timed_out": result["timed_out"], "cancelled": result["cancelled"]})
        return result
