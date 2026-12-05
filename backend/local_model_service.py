"""Explicit local model-server startup, separate from the Odysseus web UI."""
from __future__ import annotations

import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import time
from urllib.parse import urlsplit

from .local_inference import InferenceError, LocalModelConfig, OllamaProvider


def _version(config: LocalModelConfig) -> str | None:
    parsed = urlsplit(config.base_url)
    connection = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=1)
    try:
        connection.request("GET", "/api/version")
        response = connection.getresponse()
        data = json.loads(response.read(4097))
        version = data.get("version") if isinstance(data, dict) else None
        return version if response.status == 200 and isinstance(version, str) and 0 < len(version) < 100 else None
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        connection.close()


def start_local_service(config: LocalModelConfig | None = None) -> dict:
    """Start one owned daemon only when its configured loopback port is vacant.

    No login item, auto-start API, model download, provider credential or vault
    access is involved. An already-running Ollama is reused and never stopped.
    """
    config = config or LocalModelConfig.from_environment()
    if not config.enabled:
        raise InferenceError("Local inference is disabled")
    data = Path.home() / "Library/Application Support/AIDA"
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = data.stat()
    if data.is_symlink() or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise InferenceError("AIDA's local service directory must be private and owned by this user")
    lock_fd = os.open(data / "local-model-service.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, "a") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InferenceError("Another local model startup is in progress") from None
        if version := _version(config):
            return {"started": False, "reused_existing": True, "version": version, **OllamaProvider(config).status()}
        parsed = urlsplit(config.base_url)
        if parsed.hostname != "127.0.0.1" or parsed.port != 11434:
            raise InferenceError("Explicit startup supports only the standard Ollama origin 127.0.0.1:11434; start other configured services separately")
        with socket.socket(socket.AF_INET6 if parsed.hostname == "::1" else socket.AF_INET) as probe:
            probe.settimeout(.5)
            if probe.connect_ex((parsed.hostname, parsed.port)) == 0:
                raise InferenceError("The local model port is occupied by an unrecognized service; nothing was replaced")
        binary = Path("/opt/homebrew/opt/ollama/bin/ollama")
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise InferenceError("The installed Homebrew Ollama executable was not found; no software was downloaded")
        model_dir = Path(os.environ.get("AIDA_SHARED_MODEL_DIR", str(Path.home() / "Library/Application Support/Odysseus/models"))).expanduser()
        if not model_dir.is_dir():
            raise InferenceError("The shared local model directory is unavailable; no empty replacement was created")
        log_path = data / "local-model-server.log"
        fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        service_env = {key: os.environ[key] for key in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL") if key in os.environ}
        service_env.update(OLLAMA_HOST=parsed.netloc, OLLAMA_MODELS=str(model_dir), OLLAMA_NO_CLOUD="1",
                           OLLAMA_NUM_PARALLEL="1", OLLAMA_MAX_LOADED_MODELS="1", OLLAMA_CONTEXT_LENGTH="16384",
                           OLLAMA_KEEP_ALIVE="5m", OLLAMA_DEBUG="false", OLLAMA_DEBUG_LOG_REQUESTS="false")
        with os.fdopen(fd, "a") as log:
            process = subprocess.Popen([str(binary), "serve"], env=service_env, stdin=subprocess.DEVNULL,
                                       stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        receipt = data / "local-model-service.json"
        receipt_fd = os.open(receipt, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(receipt_fd, "w") as handle:
            json.dump({"application": "AIDA", "pid": process.pid, "base_url": config.base_url,
                       "model_dir": str(model_dir), "started_at": time.time(), "cloud_disabled": True}, handle)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise InferenceError("The owned local model process exited; inspect AIDA's local-model-server.log")
            if version := _version(config):
                return {"started": True, "reused_existing": False, "pid": process.pid, "version": version,
                        "log_path": str(log_path), **OllamaProvider(config).status()}
            time.sleep(.3)
        # Do not kill a daemon merely because startup exceeded this CLI window.
        return {"started": True, "reused_existing": False, "pid": process.pid, "ready": False,
                "notice": "Local model startup is still pending; run local-model status", "log_path": str(log_path)}
