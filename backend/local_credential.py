"""Account-local vault credential, read only from this user's private AIDA directory.

the operator chose account-only opening: the file is protected by macOS filesystem
permissions rather than a per-launch approval. The database stays encrypted at
rest. Nothing here prints, returns in an error, or logs the credential itself.
"""
from __future__ import annotations

import os
import re
import stat
from pathlib import Path


LOCAL_FILE = "vault-key.local"
CREDENTIAL = re.compile(r"[A-Za-z0-9_-]{64}\Z")
MAX_FILE_BYTES = 65


class LocalCredentialError(RuntimeError):
    """A credential file exists but cannot be trusted; the message never holds its contents."""


def read(directory: Path | str) -> str | None:
    root = Path(directory)
    uid = os.getuid()
    try:
        info = root.lstat()
    except OSError as exc:
        raise LocalCredentialError("The AIDA data directory is not readable") from exc
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) & 0o077:
        raise LocalCredentialError("AIDA data must be an owned private directory (0700)")
    target = root / LOCAL_FILE
    try:
        descriptor = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise LocalCredentialError("The local vault credential could not be opened") from exc
    try:
        found = os.fstat(descriptor)
        if not stat.S_ISREG(found.st_mode) or found.st_uid != uid or stat.S_IMODE(found.st_mode) != 0o600:
            raise LocalCredentialError("The local vault credential must be an owned private file (0600)")
        if found.st_size > MAX_FILE_BYTES:
            raise LocalCredentialError("The local vault credential file is invalid")
        text = os.read(descriptor, MAX_FILE_BYTES + 1).decode("utf-8", "replace").strip()
    finally:
        os.close(descriptor)
    if not CREDENTIAL.match(text):
        raise LocalCredentialError("The local vault credential file is invalid")
    return text
