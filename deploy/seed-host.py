"""Turn deploy-time environment into AIDA's own on-disk responder choice.

AIDA already stores which responder answers in two private files, so a hosted
instance needs no new configuration language: this writes the same records a person
would choose in Settings. No secret is written here — a row names an environment
variable, and the key stays in the platform's secret manager, resolved per request.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

# A hosted AIDA refuses to start without these: the first widens the Origin gate to a
# name the platform actually serves, the second is the only door to the demo workspace.
REQUIRED = ("AIDA_PUBLIC_HOST", "AIDA_DEMO_PASSPHRASE")
TRUTHY = {"1", "true", "yes", "on"}


def private(path: Path, payload: dict) -> None:
    """Write 0600 through a temporary name, the way the vault's own settings do."""
    temporary = path.with_name(path.name + ".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        json.dump(payload, handle, sort_keys=True)
        handle.write("\n")
        handle.flush()
        os.fsync(descriptor)
    os.replace(temporary, path)


def number(name: str, fallback: int) -> int:
    try:
        return int(os.environ.get(name, "") or fallback)
    except ValueError:
        raise SystemExit(f"{name} must be a whole number")


def main() -> None:
    missing = [name for name in REQUIRED if not os.environ.get(name, "").strip()]
    if missing:
        raise SystemExit("The platform must set: " + ", ".join(missing))
    data_dir = Path(os.environ.get("AIDA_DATA_DIR", "/var/lib/aida"))
    data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    data_dir.chmod(0o700)
    base_url = os.environ.get("AIDA_BASE_URL", "").strip()
    model = os.environ.get("AIDA_MODEL", "").strip()
    endpoint_id = (os.environ.get("AIDA_ENDPOINT_ID") or "vendor").strip().lower()
    responder = "local"
    if base_url and model:
        responder = f"endpoint:{endpoint_id}"
        private(data_dir / "endpoints.json", {"version": 1, "endpoints": [{
            "id": endpoint_id,
            "label": (os.environ.get("AIDA_ENDPOINT_LABEL") or "Deployed vendor")[:40],
            "base_url": base_url,
            "model": model,
            "key_env": (os.environ.get("AIDA_KEY_ENV") or "AIDA_VENDOR_KEY").strip().upper(),
            "data_policy": os.environ.get("AIDA_DATA_POLICY", "paid").strip().lower(),
            "billing": "metered",
            "detail": "Selected by the deployment. A browser session cannot change it.",
            "warning": "Turns here are billed to the project that hosts this deployment.",
            # Bounded by the deployer, because anyone with the passphrase can ask.
            "context_tokens": number("AIDA_CONTEXT_TOKENS", 16_384),
            "max_output_tokens": number("AIDA_MAX_OUTPUT_TOKENS", 1024),
            "timeout_seconds": number("AIDA_TIMEOUT_SECONDS", 90),
            "agent_tools": (os.environ.get("AIDA_AGENT_TOOLS") or "1").strip().lower() in TRUTHY,
            "agent_vision": (os.environ.get("AIDA_AGENT_VISION") or "0").strip().lower() in TRUTHY,
            "enabled": True,
        }]})
    private(data_dir / "models.json", {
        "version": 5,
        # Chat models stay off: a request-sized instance is not where weights live.
        "enabled": False,
        "provider": responder,
        "model": model if responder != "local" else "",
        "include_protected": True,
        "vector_recall": False,
    })
    # Memory and board tools are the ones a container can honestly offer: they act on
    # this instance's own workspace. A file, screen, browser or command grant would name
    # a machine that does not exist here, so every one of those stays off.
    private(data_dir / "tools.json", {
        "version": 1,
        "tools_enabled": (os.environ.get("AIDA_AGENT_TOOLS") or "1").strip().lower() in TRUTHY and bool(responder != "local"),
        "file_read": False,
        "file_list": False,
        "code_edit_propose": False,
        "read_roots": [],
        "edit_roots": [],
        "screen_grant": None,
    })
    print(f"aida-host: responder={responder} data={data_dir}", flush=True)


if __name__ == "__main__":
    main()
