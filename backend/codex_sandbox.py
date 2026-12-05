"""The outer Seatbelt shell AIDA can wrap the Codex child in.

Codex's own `workspace-write` restricts *writes* but still allows reads in most of the
filesystem, so on its own it cannot keep a command run by the responder away from AIDA's vault
key or the operator's own plan credential. This profile is the outer layer: allow by default, deny by
name, so nothing the CLI legitimately needs breaks while the paths that must stay unreadable do.

Nesting is the risk — a process already inside a profile may not be able to install another, and
Codex applies its own profile to each command it runs. So wrapping is opt-in per launch, and
`CodexHarness.probe_sandbox()` decides by measurement, not by reading a config value, whether the
shell is actually enforced. An unsandboxed control run is part of that proof: a silent firewall and
a working sandbox both look like a refusal, and only the control tells them apart.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
PROFILE_DIRNAME = "codex-sandbox"
# Credential material and AIDA's own private data. `~/.codex` matters twice over: it is the operator's
# plan login, and the harness must never be the thing that hands a responder its contents.
DENY_READ_DIRS = ("~/.codex", "~/.ssh", "~/.gnupg", "~/.aws", "~/.config/gh", "~/Library/Keychains",
                  "~/.config/gcloud", "~/.docker")
DENY_READ_FILES = ("~/.netrc", "~/.npmrc", "~/.pypirc", "~/.git-credentials")


def _expand(value: str) -> Path:
    return Path(value).expanduser().resolve()


def _quoted(path: Path) -> str:
    # Seatbelt strings are Scheme-style; a quote or backslash in a home path would otherwise
    # let a directory name rewrite the policy.
    text = str(path).replace("\\", "\\\\").replace('"', '\\"')
    return f'"{text}"'


def build_profile(*, deny_dirs: tuple[Path, ...], allow_dirs: tuple[Path, ...],
                  network: bool = True) -> str:
    """Deny first, allow last: in a Seatbelt policy the final matching rule wins."""
    lines = ["(version 1)", "", "(allow default)", ""]
    for path in deny_dirs:
        lines += [(f'(deny file-read* (subpath {_quoted(path)}))'),
                  (f'(deny file-write* (subpath {_quoted(path)}))')]
    for name in ("~/.netrc", "~/.npmrc", "~/.pypirc", "~/.git-credentials"):
        lines.append(f'(deny file-read* (literal {_quoted(_expand(name))}))')
    for path in allow_dirs:
        lines += [(f'(allow file-read* (subpath {_quoted(path)}))'),
                  (f'(allow file-write* (subpath {_quoted(path)}))')]
    if not network:
        lines += ["", "(deny network*)"]
    return "\n".join(lines) + "\n"


def profile_paths(data_dir: Path) -> tuple[list[Path], list[Path], list[Path]]:
    """What must go (denied), what must come back (allowed), split by purpose."""
    deny = [_expand(name) for name in DENY_READ_DIRS if _expand(name).exists() or name.startswith("~/")]
    deny += [_expand(name) for name in DENY_READ_FILES]
    allow = [Path(data_dir).resolve() / "codex-homes", Path(os.environ.get("TMPDIR", "/tmp")).resolve()]
    return deny, [Path(data_dir).resolve()], allow


class SandboxProfile:
    """A generated profile on disk, 0600, deleted with the child that used it."""

    def __init__(self, path: Path, *, text: str, enforced: bool) -> None:
        self.path = path
        self.text = text
        self.enforced = enforced

    @classmethod
    def write(cls, directory: Path, *, deny_dirs: list[Path], allow_dirs: list[Path],
              keep: list[Path] | None = None, network: bool = True) -> "SandboxProfile | None":
        """None means this Mac cannot offer a shell, which the caller must report rather than hide."""
        if not Path(SANDBOX_EXEC).is_file():
            return None
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(directory, 0o700)
        denied = list(dict.fromkeys(str(row) for row in [*deny_dirs, *(keep or [])]))
        lines = ["(version 1)", "", "(allow default)", ""]
        for raw in denied:
            path = Path(raw)
            lines += [f"(deny file-read* (subpath {_quoted(path)}))",
                      f"(deny file-write* (subpath {_quoted(path)}))"]
        for path in allow_dirs:
            lines += [f"(allow file-read* (subpath {_quoted(path)}))",
                      f"(allow file-write* (subpath {_quoted(path)}))"]
        if not network:
            lines += ["", "(deny network*)"]
        text = "\n".join(lines) + "\n"
        path = directory / f"profile-{os.getpid()}-{len(denied)}.sb"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(descriptor, text.encode())
        finally:
            os.close(descriptor)
        return cls(path, text=text, enforced=True)

    def argv(self, binary: str, args: list[str]) -> list[str]:
        return [SANDBOX_EXEC, "-f", str(self.path), binary, *args]

    def summary(self) -> dict[str, Any]:
        return {"profile": str(self.path), "enforced": self.enforced,
                "denied": self.text.count("(deny file-read*"), "allowed": self.text.count("(allow file-read*")}

    def remove(self) -> None:
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass
