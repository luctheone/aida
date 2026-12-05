"""Metered OpenAI-compatible responders: OpenRouter, Google AI Studio, or a private endpoint.

Unlike the Codex responder, nothing here is a subscription passthrough. These are
HTTP APIs billed per token with a key the operator places himself. AIDA never stores that
key: it resolves it from an environment variable or a private file at request time,
so no credential text reaches models.json, the ledger, a log line or an API response.

Vendor terms are recorded in docs/RESPONDERS.md. The short version: Anthropic and
Google both forbid using a *consumer subscription* sign-in from a third-party app,
so Claude and Gemini reach AIDA as metered keys, while Codex is permitted to answer
from its plan. That distinction is what the roster labels say out loud.
"""
from __future__ import annotations

import base64
import http.client
import json
import os
import re
import stat
import threading
import time
import urllib.parse
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Iterator

from .codex_provider import ResponderBudget
from .local_inference import MAX_MODEL_LINE, MAX_REPLY_BYTES, Generation, InferenceError

MODEL_NAME = re.compile(r"[A-Za-z0-9._:/-]{1,120}\Z")
ENDPOINT_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,31}\Z")
ENV_NAME = re.compile(r"[A-Z][A-Z0-9_]{0,59}\Z")
MAX_BODY_BYTES = 256 * 1024
MAX_ERROR_BYTES = 4 * 1024
MAX_ROWS = 240
# Agent turns are bounded the same way the local provider bounds them, so a
# hosted model cannot widen what a tool round carries into the next one.
MAX_TOOL_CALLS = 4
MAX_TOOL_ARGUMENT_BYTES = 8_192
MAX_IMAGE_B64_BYTES = 4 * 1024 * 1024
MAX_IMAGES = 4
# Two caches: a catalog read is large and rarely changes, a reachability probe is
# cheap but must not be hammered by the Settings poll.
CATALOG_CACHE_SECONDS = 900.0
STATUS_CACHE_SECONDS = 60.0
STATUS_FAILURE_CACHE_SECONDS = 10.0
DATA_POLICIES = ("paid", "free-may-train", "unknown", "bridge")
# A bridge is not a vendor: AIDA talks to a proxy on this Mac and that proxy holds the
# upstream logins. Its own terms say nothing about what leaves, so the row has to.
BILLING_KINDS = ("metered", "local", "bridge")
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")

# Curated so a new install sees a usable roster without inventing model ids: each
# filter is a prefix of the vendor's own slug space, matched against /models output.
PRESETS: tuple[dict[str, Any], ...] = (
    {"id": "openrouter", "label": "OpenRouter", "provider": "openrouter",
     "base_url": "https://openrouter.ai/api/v1", "key_env": "OPENROUTER_API_KEY",
     "model_filter": "anthropic/,openai/,google/,x-ai/,deepseek/,meta-llama/",
     "data_policy": "paid", "billing": "metered",
     "detail": "One key, many vendors. Pay-as-you-go credits.",
     "warning": "OpenRouter forwards prompts to the selected vendor's endpoint."},
    {"id": "gemini", "label": "Google Gemini", "provider": "google",
     "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
     "key_env": "GEMINI_API_KEY", "model_filter": "gemini-", "data_policy": "free-may-train",
     "billing": "metered",
     "detail": "AI Studio or Vertex key. Google's API, not your AI plan sign-in.",
     "warning": "On an unpaid (free-tier) key Google may use prompts and replies to improve "
                "its products and human reviewers may read them. Turn billing on before "
                "sending protected memory."},
    # A bridge is a different kind of row, not a fourth vendor: AIDA talks to a proxy on
    # this Mac, and that proxy is what holds the CLI logins. AIDA never downloads, starts
    # or inspects it, and cannot see what it does on the way out.
    {"id": "cliproxy", "label": "CLIProxyAPI bridge", "provider": "cliproxy",
     "base_url": "http://127.0.0.1:8317/v1", "key_env": "CLIPROXY_API_KEY",
     "model_filter": "", "data_policy": "bridge", "billing": "bridge",
     "detail": "Your own proxy on this Mac, in front of the accounts you logged it into.",
     "warning": "AIDA only speaks to a bridge bound to this Mac. What happens next is the "
                "bridge's doing and the upstream vendor's terms: it can store, forward or "
                "reshape a request, and AIDA has no view of that. Set its host to 127.0.0.1."},
)


def _clean_notice(value: str) -> str:
    """One safe line for the UI: no absolute paths, no credential text."""
    text = re.sub(r"/(?:Users|private|var|home)/[^\s'\"`]+", "<path>", " ".join(str(value).split()))
    return text[:200] or "the endpoint reported no reason"


@dataclass(frozen=True)
class EndpointConfig:
    """One metered chat endpoint. `key_env`/`key_file` name where the secret lives."""

    id: str
    label: str
    base_url: str
    model: str = ""
    models: tuple[str, ...] = ()
    model_filter: str = ""
    provider: str = ""
    key_env: str = ""
    key_file: str = ""
    data_policy: str = "unknown"
    billing: str = "metered"
    detail: str = ""
    warning: str = ""
    context_tokens: int = 128_000
    max_output_tokens: int = 1024
    timeout_seconds: int = 120
    enabled: bool = True
    # Declared per row, never inferred from a model name. Carrying AIDA tools means the
    # host may steer file and command actions on this Mac, so it is a separate trust
    # decision from letting the same host answer a question.
    agent_tools: bool = False
    agent_vision: bool = False

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not ENDPOINT_ID.match(self.id):
            raise InferenceError("Endpoint id is invalid")
        if not isinstance(self.label, str) or not 1 <= len(self.label) <= 40 or any(ord(c) < 32 for c in self.label):
            raise InferenceError("Endpoint label is invalid")
        for value, low, high, name in (
            (self.context_tokens, 8_192, 4_000_000, "context"),
            (self.max_output_tokens, 32, 32_768, "output"),
            (self.timeout_seconds, 15, 600, "timeout"),
        ):
            if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
                raise InferenceError(f"Endpoint {name} limit is invalid")
        if not isinstance(self.enabled, bool):
            raise InferenceError("Endpoint enabled must be a boolean")
        for field in ("agent_tools", "agent_vision"):
            if not isinstance(getattr(self, field), bool):
                raise InferenceError(f"Endpoint {field} must be a boolean")
        if self.data_policy not in DATA_POLICIES:
            raise InferenceError("Endpoint data policy is unknown")
        if self.billing not in BILLING_KINDS:
            raise InferenceError("Endpoint billing kind is invalid")
        if self.model and not MODEL_NAME.match(self.model):
            raise InferenceError("Endpoint model name is invalid")
        if len(self.models) > 64 or any(not isinstance(name, str) or not MODEL_NAME.match(name) for name in self.models):
            raise InferenceError("Endpoint model list is invalid")
        if self.model and self.models and self.model not in self.models:
            raise InferenceError("Default endpoint model must be one of the declared models")
        for field in ("model_filter", "provider", "detail", "warning"):
            value = getattr(self, field)
            if not isinstance(value, str) or len(value) > 400 or any(ord(c) < 32 for c in value):
                raise InferenceError(f"Endpoint {field} is invalid")
        if self.key_env and not ENV_NAME.match(self.key_env):
            raise InferenceError("Endpoint key environment variable name is invalid")
        if self.key_file and (not isinstance(self.key_file, str) or not self.key_file.startswith("/")
                              or len(self.key_file) > 400 or any(ord(c) < 32 for c in self.key_file)):
            raise InferenceError("Endpoint key file path is invalid")
        if not self.key_env and not self.key_file and self.billing != "bridge":
            raise InferenceError("An endpoint needs a key source")
        self._validate_origin()

    def _validate_origin(self) -> None:
        """https anywhere, plain http only on loopback, and never a URL with secrets in it."""
        try:
            parts = urllib.parse.urlsplit(self.base_url)
            port = parts.port
        except ValueError:
            raise InferenceError("Endpoint URL is invalid") from None
        if parts.scheme not in ("https", "http") or not parts.hostname:
            raise InferenceError("Endpoint URL must be http or https with a host")
        if parts.scheme == "http" and parts.hostname not in LOOPBACK_HOSTS:
            raise InferenceError("Plain http is only allowed for a loopback endpoint")
        if self.billing == "bridge" and parts.hostname not in LOOPBACK_HOSTS:
            # Calling something a bridge while pointing it at another machine would make
            # the roster's "this Mac" claim false, so the label has to earn the network.
            raise InferenceError("A bridge endpoint must run on this Mac")
        if parts.username or parts.password or parts.query or parts.fragment:
            raise InferenceError("Endpoint URL must not carry credentials, a query or a fragment")
        if parts.path.rstrip("/").endswith("/chat/completions"):
            raise InferenceError("Endpoint URL should be the API root, not the completions path")

    @property
    def host(self) -> str:
        return str(urllib.parse.urlsplit(self.base_url).hostname)

    @property
    def port(self) -> int:
        parts = urllib.parse.urlsplit(self.base_url)
        return parts.port or (443 if parts.scheme == "https" else 80)

    @property
    def secure(self) -> bool:
        return urllib.parse.urlsplit(self.base_url).scheme == "https"

    @property
    def is_bridge(self) -> bool:
        """A row paid for nothing at its own address because it *is* this Mac."""
        return self.billing == "bridge"

    @property
    def loopback(self) -> bool:
        return self.host in LOOPBACK_HOSTS

    @property
    def key_required(self) -> bool:
        # A bridge only needs a key if its own `access.api-keys` list was configured, so
        # asking for one first would make an unauthenticated local proxy unusable.
        return self.billing != "bridge"

    @property
    def prefix(self) -> str:
        return urllib.parse.urlsplit(self.base_url).path.rstrip("/")

    def path(self, suffix: str) -> str:
        return f"{self.prefix}/{suffix.lstrip('/')}" if self.prefix else f"/{suffix.lstrip('/')}"

    def as_record(self) -> dict[str, Any]:
        return {field: (list(self.models) if field == "models" else getattr(self, field))
                for field in self.__dataclass_fields__}


def resolve_key(config: EndpointConfig) -> str | None:
    """Read the key at call time, from the source the config names. Never cached."""
    if config.key_env and (value := os.environ.get(config.key_env, "")).strip():
        key = value.strip()
        return key if 8 <= len(key) <= 512 and not any(ord(c) < 32 for c in key) else None
    if config.key_file:
        path = Path(config.key_file)
        try:
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError:
            return None
        try:
            info = os.fstat(descriptor)
            # A world-readable secret is not one AIDA will use.
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
                return None
            with os.fdopen(descriptor, "rb") as handle:
                key = handle.read(4096).decode("utf-8", "replace").strip()
        except OSError:
            return None
        finally:
            try:
                os.close(descriptor)
            except OSError:
                pass
        return key if 8 <= len(key) <= 512 and not any(ord(c) < 32 for c in key) else None
    return None


KEYS_DIRNAME = "keys"


def valid_key_text(value: object) -> str:
    key = (value or "").strip() if isinstance(value, str) else ""
    if not 8 <= len(key) <= 512 or any(ord(c) < 32 for c in key):
        raise InferenceError("An API key must be 8-512 printable characters")
    return key


def key_file_for(data_dir: Path, endpoint_id: str) -> Path:
    if not ENDPOINT_ID.match(endpoint_id or ""):
        raise InferenceError("Endpoint id is invalid")
    return Path(data_dir) / KEYS_DIRNAME / f"{endpoint_id}.key"


def store_key(data_dir: Path, endpoint_id: str, value: str) -> int:
    """Write one owner-only key file. The text is never returned to a caller."""
    key = valid_key_text(value)
    directory = Path(data_dir) / KEYS_DIRNAME
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = directory.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        raise InferenceError("Key directory must be owned by you and mode 0700")
    path = key_file_for(data_dir, endpoint_id)
    if path.is_symlink():
        raise InferenceError("Key file must not be a symbolic link")
    temporary = path.with_name(path.name + "." + os.urandom(8).hex() + ".tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as handle:
            handle.write(key + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except OSError as exc:
        raise InferenceError("The API key could not be stored") from exc
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
    return len(key)


def drop_key(data_dir: Path, endpoint_id: str) -> bool:
    path = key_file_for(data_dir, endpoint_id)
    try:
        if stat.S_ISLNK(os.lstat(path).st_mode) or not path.is_file():
            return False
    except OSError:
        return False
    path.unlink(missing_ok=True)
    return True


class EndpointRegistry:
    """Durable, non-secret endpoint configuration. Key material never lands here."""

    FILENAME = "endpoints.json"
    MAX_BYTES = 64 * 1024

    def __init__(self, data_dir: Path) -> None:
        self.path = Path(data_dir) / self.FILENAME
        self.read_error = False
        self.items: list[EndpointConfig] = []
        self._load()

    def _load(self) -> None:
        try:
            descriptor = os.open(self.path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except FileNotFoundError:
            return
        except OSError:
            self.read_error = True
            return
        try:
            with os.fdopen(descriptor, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
                    raise ValueError("Invalid endpoint file")
                value = json.loads(handle.read(self.MAX_BYTES + 1))
            if not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("endpoints"), list):
                raise ValueError("Invalid endpoint file")
            rows: list[EndpointConfig] = []
            for row in value["endpoints"][:32]:
                if not isinstance(row, dict):
                    raise ValueError("Invalid endpoint row")
                allowed = {name for name in EndpointConfig.__dataclass_fields__}
                if not set(row) <= allowed or "id" not in row:
                    raise ValueError("Invalid endpoint row")
                rows.append(EndpointConfig(**row))
            if len({row.id for row in rows}) != len(rows):
                raise ValueError("Duplicate endpoint id")
            self.items = rows
        except (OSError, ValueError, TypeError, InferenceError):
            # A damaged file must not silently widen or break answering.
            self.read_error, self.items = True, []

    def save(self) -> None:
        directory = self.path.parent
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        info = directory.stat()
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
            raise InferenceError("Endpoint directory must be owned by you and mode 0700")
        if self.path.is_symlink():
            raise InferenceError("Endpoint file must not be a symbolic link")
        payload = {"version": 1, "endpoints": [item.as_record() for item in self.items]}
        temporary = self.path.with_name(self.path.name + "." + os.urandom(8).hex() + ".tmp")
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w") as handle:
                json.dump(payload, handle, sort_keys=True)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
            self.read_error = False
        except OSError as exc:
            raise InferenceError("The endpoint settings could not be saved") from exc
        finally:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    def get(self, endpoint_id: str) -> EndpointConfig | None:
        return next((item for item in self.items if item.id == endpoint_id), None)

    def put(self, config: EndpointConfig) -> None:
        self.items = [*(item for item in self.items if item.id != config.id), config][:32]
        self.save()

    def remove(self, endpoint_id: str) -> bool:
        before = len(self.items)
        self.items = [item for item in self.items if item.id != endpoint_id]
        if len(self.items) == before:
            return False
        self.save()
        return True


class EndpointProvider:
    """One chat turn answered by a metered OpenAI-compatible endpoint."""

    def __init__(self, config: EndpointConfig) -> None:
        self.config = config
        self.kind = f"endpoint:{config.id}"
        self._guard = threading.Lock()
        self._catalog: list[dict[str, Any]] = []
        self._catalog_at = 0.0
        self._last_status: dict[str, Any] = {}
        self._last_error = ""
        self.usage: list[dict[str, Any]] = []

    # -- credentials -------------------------------------------------------

    def key_present(self) -> bool:
        return resolve_key(self.config) is not None

    # -- discovery ---------------------------------------------------------

    def _request(self, method: str, path: str, payload: dict[str, Any] | None,
                 job: Generation, timeout: float) -> tuple[int, bytes, http.client.HTTPConnection]:
        key = resolve_key(self.config)
        if key is None and self.config.key_required:
            raise InferenceError(f"{self.config.label} has no API key yet. Add one in Models.")
        connection = (http.client.HTTPSConnection if self.config.secure else http.client.HTTPConnection)(
            self.config.host, self.config.port, timeout=timeout)
        job.attach(connection)
        headers = {"Accept": "application/json", "Accept-Encoding": "identity",
                   "User-Agent": "AIDA-local-secretary/1.0"}
        if key is not None:
            headers["Authorization"] = f"Bearer {key}"
        body = b""
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode()
            headers.update({"Content-Type": "application/json", "Content-Length": str(len(body))})
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            data = response.read(MAX_BODY_BYTES + 1)
            status = response.status
        except OSError as exc:
            connection.close()
            raise InferenceError(self._connection_notice()) from exc
        return status, data, connection

    def _connection_notice(self) -> str:
        """A bridge is a program the user starts, so a silent socket has to name its address
        rather than blame a key or a network. A vendor's address is already public knowledge."""
        if self.config.is_bridge:
            return f"{self.config.label} is not answering on {self.config.host}:{self.config.port}"
        return f"{self.config.label} could not be reached"

    def _error_notice(self, status: int, data: bytes) -> str:
        """Vendor message if it is short and clean; the status meaning otherwise."""
        meaning = {401: "the key was rejected", 403: "the key is not allowed for this model",
                   402: "the account is out of credits", 404: "that model id was not found",
                   429: "the endpoint is rate limited", 503: "no provider is available"}.get(status)
        detail = ""
        try:
            parsed = json.loads(data[:MAX_ERROR_BYTES].decode("utf-8", "replace"))
            found = parsed.get("error") if isinstance(parsed, dict) else None
            detail = str((found.get("message") if isinstance(found, dict) else found) or "")
        except (ValueError, UnicodeDecodeError):
            detail = ""
        detail = _clean_notice(detail) if detail else ""
        return f"{self.config.label} returned HTTP {status}" + (f" ({meaning})" if meaning else "") + \
               (f": {detail}" if detail and len(detail) < 160 else "")

    def inventory(self, *, refresh: bool = False) -> dict[str, Any]:
        rows = self.catalog(refresh=refresh)
        prefixes = tuple(item.strip() for item in self.config.model_filter.split(",") if item.strip())
        visible = [row for row in rows if not prefixes or row["name"].startswith(prefixes)]
        allowed = set(self.config.models)
        if allowed:
            visible = [row for row in visible if row["name"] in allowed] or \
                      [{"name": name, "display_name": name} for name in sorted(allowed)]
        return {"reachable": bool(rows), "local_only": False, "remote_fallback": False,
                "inventory_complete": bool(rows), "loaded_inventory_available": False,
                "models": [{**row, "selectable": True, "loaded": None, "size_bytes": None,
                            "family": self.config.provider or self.config.id,
                            "parameter_size": None, "quantization_level": None,
                            "context_tokens": self.config.context_tokens,
                            "notice": self.config.detail or (
                                "Forwarded by your bridge on this Mac" if self.config.is_bridge
                                else "Metered per token with your own key")}
                           for row in (visible[:64] if not allowed else visible)],
                "notice": None if rows else (self._last_error or f"{self.config.label} listed no models")}

    def catalog(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        with self._guard:
            if not refresh and self._catalog and time.monotonic() - self._catalog_at < CATALOG_CACHE_SECONDS:
                return list(self._catalog)
        rows: list[dict[str, Any]] = []
        job = Generation()
        timer = threading.Timer(20.0, job.expire)
        timer.daemon = True
        timer.start()
        connection: http.client.HTTPConnection | None = None
        try:
            self._last_error = ""
            status, data, connection = self._request("GET", self.config.path("/models"), None, job, 15.0)
            if status == 200:
                parsed = json.loads(data[:MAX_BODY_BYTES].decode("utf-8", "replace"))
                for row in (parsed.get("data") or []) if isinstance(parsed, dict) else []:
                    name = row.get("id") if isinstance(row, dict) else None
                    if not isinstance(name, str) or not MODEL_NAME.match(name):
                        continue
                    rows.append({"name": name,
                                 "display_name": str(row.get("name") or name)[:120],
                                 "description": str(row.get("description") or "")[:200]})
            else:
                self._last_error = self._error_notice(status, data)
        except (InferenceError, OSError, ValueError, TypeError) as exc:
            # A refused socket is the most common answer from a bridge that is not running,
            # and "listed no models" would hide the one sentence the user needs.
            rows = []
            self._last_error = _clean_notice(str(exc)) or f"{self.config.label} did not answer"
        finally:
            timer.cancel()
            if connection is not None:
                try:
                    connection.close()
                except OSError:
                    pass
        rows = rows[:MAX_ROWS]
        with self._guard:
            if rows:
                self._catalog, self._catalog_at = rows, time.monotonic()
            return list(rows)

    def quick_status(self) -> dict[str, Any]:
        """Cached state only: the roster polls this every few seconds and must not block."""
        with self._guard:
            cached = dict(self._last_status)
        if cached and time.monotonic() - cached.get("at", 0) < STATUS_CACHE_SECONDS:
            return {**cached, "probed": True}
        key_ready = self.key_present()
        return {"reachable": None, "ready": False, "key_configured": key_ready,
                "key_required": self.config.key_required, "probed": False,
                "notice": (self.status_notice_for_missing_key() if not key_ready and self.config.key_required
                           else f"{self.config.label} is checked for reachability when you test it")}

    def status_notice_for_missing_key(self) -> str:
        source = (f"environment variable {self.config.key_env}" if self.config.key_env
                  else f"key file {self.config.key_file or 'not set'}")
        return f"{self.config.label} needs an API key from your {source}"

    def status(self) -> dict[str, Any]:
        """Key state plus a cached reachability probe; nothing here prints a secret."""
        with self._guard:
            cached = dict(self._last_status)
        fresh = cached and time.monotonic() - cached.get("at", 0) < (
            STATUS_CACHE_SECONDS if cached.get("ready") else STATUS_FAILURE_CACHE_SECONDS)
        if fresh:
            return {**cached, "key_configured": self.key_present()}
        if not self.config.enabled:
            return {"reachable": False, "ready": False, "key_configured": False,
                    "key_required": self.config.key_required,
                    "notice": f"{self.config.label} is switched off in AIDA"}
        if not self.key_present() and self.config.key_required:
            source = f"environment variable {self.config.key_env}" if self.config.key_env else f"file {self.config.key_file}"
            return {"reachable": False, "ready": False, "key_configured": False,
                    "key_required": True,
                    "notice": f"{self.config.label} needs an API key from your {source}"}
        probe = self.inventory()
        state = {"reachable": bool(probe["reachable"]), "ready": bool(probe["reachable"]),
                 "key_configured": self.key_present(), "key_required": self.config.key_required,
                 "local_model_verified": False, "loopback": self.config.loopback,
                 "models_reported": len(probe["models"]),
                 "notice": ((f"{self.config.label} is answering on "
                             f"{self.config.host}:{self.config.port}"
                             if self.config.is_bridge else f"{self.config.label} is reachable with your key")
                            if probe["reachable"]
                            else probe["notice"] or f"{self.config.label} did not answer")}
        with self._guard:
            self._last_status = {**state, "at": time.monotonic()}
        return state

    def local_config(self) -> ResponderBudget:
        available = self.config.context_tokens - 8_192
        return ResponderBudget(model=self.resolved_model() or "endpoint-default",
                               context_tokens=max(4096, min(available, 64_000)),
                               max_output_tokens=self.config.max_output_tokens,
                               timeout_seconds=self.config.timeout_seconds,
                               enabled=self.config.enabled, remote=True)

    def resolved_model(self) -> str | None:
        if self.config.model:
            return self.config.model
        visible = self.inventory()["models"]
        return str(visible[0]["name"]) if visible else None

    def select(self, name: str, job: Generation) -> EndpointProvider:
        if not isinstance(name, str) or not MODEL_NAME.match(name):
            raise InferenceError("Endpoint model name is invalid")
        if self.config.models and name not in self.config.models:
            raise InferenceError("That model is not in this endpoint's declared list")
        # Filtering is the point of the preset: a key that can list every vendor must
        # not quietly answer from a model AIDA never showed the operator. An empty listing
        # (unreachable endpoint) leaves the declared default usable.
        visible = self.inventory()["models"]
        if visible and not any(row["name"] == name for row in visible):
            raise InferenceError(f"{self.config.label} does not list that model")
        job.check()
        return EndpointProvider(replace(self.config, model=name))

    # -- agent capabilities ------------------------------------------------

    def agent_capabilities(self, job: Generation) -> set[str]:
        """What this row may steer. Declared in Models, never guessed from a model name."""
        job.check()
        capabilities = set()
        if self.config.agent_tools:
            capabilities.add("tools")
        if self.config.agent_vision:
            capabilities.add("vision")
        return capabilities

    def _image_parts(self, images: Any) -> list[dict[str, Any]]:
        if not self.config.agent_vision:
            raise InferenceError(f"{self.config.label} does not accept image input. Enable it in Models.")
        if not isinstance(images, list) or not 1 <= len(images) <= MAX_IMAGES:
            raise InferenceError(f"{self.config.label} takes at most {MAX_IMAGES} images in one message")
        parts: list[dict[str, Any]] = []
        for image in images:
            if not isinstance(image, str) or len(image) > MAX_IMAGE_B64_BYTES:
                raise InferenceError("An image exceeded this endpoint's size limit")
            try:
                decoded = base64.b64decode(image, validate=True)
            except ValueError:
                raise InferenceError("An image was not valid base64") from None
            if decoded.startswith(b"\xff\xd8\xff"):
                mime = "image/jpeg"
            elif decoded.startswith(b"\x89PNG\r\n\x1a\n"):
                mime = "image/png"
            else:
                raise InferenceError("Only JPEG and PNG images are sent to an endpoint")
            parts.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{image}"}})
        return parts

    def _messages(self, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        # An agent history holds assistant tool calls and their results. OpenAI-shaped hosts
        # pair the two by call id, which the loop does not carry forward, so ids are rebuilt
        # here in issue order and matched back by tool name.
        waiting: dict[str, list[str]] = {}
        seq = 0
        for row in messages:
            role, content, images = row.get("role"), row.get("content"), row.get("images")
            calls = row.get("tool_calls")
            if role == "assistant" and calls:
                if not self.config.agent_tools:
                    raise InferenceError(f"{self.config.label} does not carry AIDA tools")
                if not isinstance(calls, list) or len(calls) > MAX_TOOL_CALLS:
                    raise InferenceError("The agent history holds an invalid tool call")
                encoded: list[dict[str, Any]] = []
                for call in calls:
                    function = call.get("function") if isinstance(call, dict) else None
                    name = function.get("name") if isinstance(function, dict) else None
                    if not isinstance(name, str) or not name or len(name) > 80:
                        raise InferenceError("The agent history holds an invalid tool call")
                    arguments = function.get("arguments")
                    if not isinstance(arguments, dict):
                        raise InferenceError("The agent history holds invalid tool arguments")
                    seq += 1
                    call_id = str(call.get("id") or f"aid{seq}")[:64]
                    waiting.setdefault(name, []).append(call_id)
                    encoded.append({"id": call_id, "type": "function",
                                    "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}})
                rows.append({"role": "assistant", "content": content if isinstance(content, str) else "",
                             "tool_calls": encoded})
                continue
            if role == "tool":
                if not self.config.agent_tools:
                    raise InferenceError(f"{self.config.label} does not carry AIDA tools")
                if not isinstance(content, str):
                    raise InferenceError("A tool result must be text")
                name = row.get("tool_name")
                seq += 1
                call_id = waiting[name].pop(0) if name in waiting and waiting[name] else f"aid{seq}"
                rows.append({"role": "tool", "tool_call_id": call_id, "content": content})
                if images:
                    # The OpenAI tool message is text-only, so a screenshot rides in the
                    # next turn as its own vision part instead of being silently dropped.
                    rows.append({"role": "user", "content": [
                        {"type": "text", "text": f"The {name or 'tool'} result included this image."},
                        *self._image_parts(images)]})
                continue
            if not isinstance(content, str):
                raise InferenceError("Endpoint chat messages must contain text")
            if role not in ("system", "user", "assistant"):
                raise InferenceError("Only system, user, assistant and tool messages are accepted")
            if images:
                rows.append({"role": role, "content": [{"type": "text", "text": content}, *self._image_parts(images)]})
            else:
                rows.append({"role": role, "content": content})
        if not any(row.get("role") == "user" for row in rows):
            raise InferenceError("There was no question to send")
        return rows

    def stream(self, messages: list[dict[str, Any]], output_tokens: int, job: Generation,
               *, tools: list[dict[str, Any]] | None = None) -> Iterator[dict[str, Any]]:
        if tools and not self.config.agent_tools:
            raise InferenceError(f"{self.config.label} does not carry AIDA tools. "
                                 "Turn on Agent tools for this responder in Models.")
        if not self.config.enabled:
            raise InferenceError(f"{self.config.label} is switched off in AIDA")
        rows = self._messages(messages)
        model = self.resolved_model()
        if not model:
            # A bridge that is not running has no listing to choose from, and "no model selected"
            # would send the user hunting a dropdown when the answer is that the port is cold.
            raise InferenceError(self.inventory()["notice"]
                                 or f"{self.config.label} has no model selected and listed none")
        started = time.monotonic()
        job.stage, job.stage_since = "starting", started
        payload = {"model": model, "messages": rows, "stream": True,
                   "max_tokens": min(max(32, output_tokens), self.config.max_output_tokens)}
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        connection: http.client.HTTPConnection | None = None
        answer = ""
        usage: dict[str, Any] = {}
        finish = ""
        fragments: dict[int, dict[str, str]] = {}
        try:
            connection = (http.client.HTTPSConnection if self.config.secure else http.client.HTTPConnection)(
                self.config.host, self.config.port, timeout=self.config.timeout_seconds)
            job.attach(connection)
            key = resolve_key(self.config)
            if key is None and self.config.key_required:
                raise InferenceError(f"{self.config.label} has no API key yet. Add one in Models.")
            body = json.dumps(payload, ensure_ascii=False).encode()
            headers = {"Accept": "text/event-stream", "Content-Type": "application/json",
                       "Content-Length": str(len(body)), "Accept-Encoding": "identity",
                       "User-Agent": "AIDA-local-secretary/1.0"}
            if key is not None:
                headers["Authorization"] = f"Bearer {key}"
            connection.request("POST", self.config.path("/chat/completions"), body=body, headers=headers)
            response = connection.getresponse()
            if response.status != 200:
                raise InferenceError(self._error_notice(response.status, response.read(MAX_ERROR_BYTES)))
            yield {"type": "stage", "stage": "thinking", "model": model,
                   "elapsed_seconds": 0.0, "streamed": True, "provider": self.config.provider or self.config.id}
            deadline = started + self.config.timeout_seconds
            for raw in response:
                job.check()
                if time.monotonic() > deadline:
                    job.expire()
                    raise InferenceError(f"{self.config.label} exceeded its {self.config.timeout_seconds}s budget")
                if len(raw) > MAX_MODEL_LINE:
                    raise InferenceError("An endpoint event exceeded its size limit")
                line = raw.decode("utf-8", "replace").strip()
                if not line or line.startswith(":"):
                    continue
                if not line.startswith("data:"):
                    continue
                chunk = line[5:].strip()
                if chunk == "[DONE]":
                    break
                try:
                    event = json.loads(chunk)
                except ValueError:
                    raise InferenceError("The endpoint returned an event that was not valid JSON") from None
                if not isinstance(event, dict):
                    raise InferenceError("The endpoint returned an invalid event")
                data = event.get("usage")
                if isinstance(data, dict):
                    usage = {key: value for key, value in data.items()
                             if isinstance(value, int) and not isinstance(value, bool) and value >= 0}
                    # OpenRouter reports spend in credits; it is a number, so it is safe to keep.
                    credits = data.get("cost")
                    if isinstance(credits, (int, float)) and not isinstance(credits, bool) and 0 <= credits < 10_000:
                        usage["cost"] = credits
                    details = data.get("prompt_tokens_details")
                    if isinstance(details, dict) and isinstance(details.get("cached_tokens"), int):
                        usage["cached_input_tokens"] = details["cached_tokens"]
                choices = event.get("choices")
                if not isinstance(choices, list):
                    continue
                for choice in choices:
                    if not isinstance(choice, dict):
                        continue
                    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                    text = delta.get("content")
                    if isinstance(text, str) and text:
                        if len((answer + text).encode()) > MAX_REPLY_BYTES:
                            raise InferenceError(f"The {self.config.label} answer exceeded its size budget")
                        answer += text
                        job.stage, job.stage_since = "writing", time.monotonic()
                        yield {"type": "delta", "text": text}
                    raw_calls = delta.get("tool_calls")
                    if raw_calls:
                        if not tools:
                            raise InferenceError("The endpoint asked for a tool while Agent mode was off, "
                                                 "so nothing was executed")
                        if not isinstance(raw_calls, list):
                            raise InferenceError("The endpoint returned an invalid tool call")
                        for item in raw_calls:
                            if not isinstance(item, dict):
                                raise InferenceError("The endpoint returned an invalid tool call")
                            index = item.get("index") if isinstance(item.get("index"), int) else 0
                            slot = fragments.setdefault(index, {"id": "", "name": "", "arguments": ""})
                            if len(fragments) > MAX_TOOL_CALLS:
                                raise InferenceError("The endpoint requested too many tools in one response")
                            if isinstance(item.get("id"), str):
                                slot["id"] = item["id"][:64]
                            function = item.get("function") if isinstance(item.get("function"), dict) else {}
                            for key, limit in (("name", 80), ("arguments", 2 * MAX_TOOL_ARGUMENT_BYTES)):
                                part = function.get(key)
                                if isinstance(part, str):
                                    if len(slot[key]) + len(part) > limit:
                                        raise InferenceError("The endpoint tool call exceeded its size limit")
                                    slot[key] += part
                    if choice.get("finish_reason"):
                        finish = str(choice["finish_reason"])[:40]
            if not job.deadline_exceeded.is_set():
                job.check()
            calls: list[dict[str, Any]] = []
            for order, index in enumerate(sorted(fragments)):
                slot = fragments[index]
                name = slot["name"].strip()[:80]
                if not name:
                    raise InferenceError("The endpoint returned a tool call with no name")
                try:
                    arguments = json.loads(slot["arguments"] or "{}")
                except ValueError:
                    raise InferenceError("The endpoint returned tool arguments that were not valid JSON") from None
                if not isinstance(arguments, dict):
                    raise InferenceError("The endpoint tool arguments must be an object")
                if len(json.dumps(arguments, ensure_ascii=False).encode()) > MAX_TOOL_ARGUMENT_BYTES:
                    raise InferenceError("The endpoint tool arguments exceeded their size limit")
                calls.append({"type": "function", "id": slot["id"] or f"call{order + 1}",
                              "function": {"name": name, "arguments": arguments}})
            if not answer.strip() and not calls:
                raise InferenceError(f"{self.config.label} returned no answer text")
            if finish == "length" and not calls:
                yield {"type": "notice", "notice": f"{self.config.label} stopped at its output limit; the reply is truncated."}
            if usage:
                self.usage = [*self.usage, {"model": model, **usage}][-400:]
            job.stage, job.stage_since = "completed", time.monotonic()
            if calls:
                yield {"type": "tool_calls", "calls": calls}
            yield {"type": "done", "metrics": {"input_tokens": usage.get("prompt_tokens"),
                                               "output_tokens": usage.get("completion_tokens"),
                                               "cached_input_tokens": usage.get("cached_input_tokens"),
                                               "cost_credits": usage.get("cost")},
                   "finish_reason": finish or "stop", "elapsed_seconds": round(time.monotonic() - started, 3),
                   "saved_to_memory": False, "streamed": True, "model": model,
                   "provider": self.config.provider or self.config.id,
                   "endpoint": self.config.id, "data_policy": self.config.data_policy}
        except InferenceError:
            raise
        except OSError as exc:
            raise InferenceError(f"{self._connection_notice()}; nothing was retried") from exc
        except ValueError:
            raise InferenceError(f"{self.config.label} returned a response AIDA could not read") from None
        finally:
            if connection is not None:
                try:
                    connection.close()
                except OSError:
                    pass
