"""Loopback-only AIDA memory and optional local inference. No mail/cloud calls."""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import hashlib
import mimetypes
import os
from pathlib import Path
import re
import secrets
import select
import socket
import stat
import threading
import time
from typing import Any, Callable
import unicodedata
from urllib.parse import parse_qs, unquote, urlsplit

from importers import exported_conversations
from .agent_run import native_tool_specs, agent_context
from .agent_service import MAX_LOG_WAIT_SECONDS, AgentService, RUN_ID, attendance
from .codex_home import HomeError
from .codex_harness import NO_ACCOUNT_NOTICE, CodexHarness
from .memory import ConflictError, LockedError, MAX_PERSONALITY_BYTES, Vault, VaultError, now
from .board_scene import BoardScene, export_document, identifier
from .local_credential import LocalCredentialError, read as read_local_credential
from .local_inference import (Generation, InferenceBusy, InferenceCancelled, InferenceError, InferenceRuntime,
                              agent_options, default_personality, personality_context_advice, prepare_chat)
from .local_voice import VoiceError, VoiceRuntime, REQUEST_ID as VOICE_REQUEST_ID
from .local_tts import SpeechCancelled, SpeechError, SpeechRuntime, REQUEST_ID as SPEECH_REQUEST_ID
from .model_settings import ModelPreference, is_provider, valid_model_name
from .codex_account import MAC_LOGIN_CLOSED_NOTICE, CodexAccount, describe_window
from .agy_provider import AgyConfig, AntigravityProvider
from .codex_provider import CodexConfig, CodexProvider
from .endpoint_provider import (PRESETS as ENDPOINT_PRESETS, EndpointConfig, EndpointProvider,
                                EndpointRegistry, drop_key, key_file_for, store_key)
from .usage_ledger import UsageLedger
from .tools import ToolPermissions, validate_project_folder


MAX_BODY = 8 * 1024 * 1024
ACTIVITY_MODES = {"idle", "researching", "reading", "writing", "building"}
ACTIVITY_TTL_MAX = 5 * 60
ACTIVITY_MESSAGE_MAX = 200
ACTIVITY_FOCUS_MAX = 12


def _truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


# A hosted AIDA is the same code on a different network: reached from the public
# internet instead of from a browser on this Mac. These values are the whole
# difference, and every one of them is set by the deploy platform, never by a request.
PUBLIC_HOST = os.environ.get("AIDA_PUBLIC_HOST", "").strip()
HOST_MODE = bool(PUBLIC_HOST)
DEMO_PASSPHRASE = os.environ.get("AIDA_DEMO_PASSPHRASE", "").strip()
HOST_ROSTER = {
    "public_host": bool(PUBLIC_HOST),
    "demo_passphrase": bool(DEMO_PASSPHRASE),
    "local_models": _truthy(os.environ.get("AIDA_LOCAL_MODELS")),
}
# A container has no paired desktop, no macOS sandbox, no bundled speech model, no CLI
# to spawn and no personal vault to back up. Refusing at the route beats letting a
# control fail deep inside a vendor that cannot exist here.
HOST_REFUSED = (
    "/api/vault/create",
    "/api/vault/unlock",
    "/api/vault/open",
    "/api/demo/close",
    "/api/codex/",
    "/api/voice/",
    "/api/speech/",
    "/api/inference/load",
    "/api/agent/native",
    "/api/tools/native",
    "/api/backup",
    "/api/export",
)


class WorkspaceChanged(ConflictError):
    """A previously mounted editor belongs to a different auth/vault scope."""


def demo_vault(*, semantic_enabled: bool | None = None) -> Vault:
    vault = Vault(":memory:")
    if semantic_enabled is not None:
        vault.set_semantic_enabled(semantic_enabled)
    vault.create(secrets.token_urlsafe(32))
    evidence = vault.add_source({"title": "Synthetic demonstration — no personal data imported", "format": "demo", "actor": "demo", "content": "Northstar Lab is an invented organisation. Morgan is an invented contact. A draft collaboration needs a scope and a first conversation. This is synthetic example data, not the operator's actual relationships.", "tags": ["demo"], "sensitivity": "public"})
    source_ids = [evidence["id"]]
    nodes = [
        {"id": "demo-org", "type": "org", "title": "Northstar Lab", "body": "Invented organisation. Explore a concrete collaboration before discussing a broader mandate.", "x": 650, "y": 160, "color": "amber", "tags": ["demo"], "source_ids": source_ids},
        {"id": "demo-person", "type": "person", "title": "Morgan Chen", "body": "Synthetic contact. Next conversation depends on an agreed scope.", "x": 200, "y": 160, "color": "cyan", "tags": ["demo"], "source_ids": source_ids},
        {"id": "demo-initiative", "type": "initiative", "title": "Explore a collaboration", "body": "Define the outcome, contribution and resources. This board holds both execution and the argument behind it.", "x": 650, "y": 480, "color": "amber", "tags": ["demo"], "source_ids": source_ids},
        {"id": "demo-question", "type": "question", "title": "What does the lab need most?", "body": "Working question: technical capacity, programme delivery, or commercial relationships? Find direct evidence before deciding.", "x": 1080, "y": 360, "color": "purple", "tags": ["demo"], "source_ids": source_ids},
        {"id": "demo-commitment", "type": "commitment", "title": "Prepare a focused conversation", "body": "List a demonstrable contribution and the questions needed to test fit.", "x": 200, "y": 520, "color": "green", "tags": ["demo"], "review_at": now(), "source_ids": source_ids},
        {"id": "demo-hypothesis", "type": "hypothesis", "title": "A small project could establish fit", "body": "Assessment, not fact. Test this with Morgan before making a larger proposal.", "x": 1080, "y": 650, "color": "rose", "tags": ["demo"], "source_ids": source_ids},
    ]
    for node in nodes:
        vault.put_node(node)
    for source, target, label in [("demo-person", "demo-org", "works with"), ("demo-org", "demo-initiative", "could host"), ("demo-initiative", "demo-question", "depends on"), ("demo-commitment", "demo-person", "prepares for"), ("demo-hypothesis", "demo-initiative", "working position")]:
        vault.put_edge({"from_id": source, "to_id": target, "label": label, "source_ids": source_ids})
    return vault


def write_scene_export(vault: Vault, kind: str, stem: str, document: str) -> dict[str, Any]:
    """Save consented plaintext into the app's own private exports folder."""
    if vault.demo:
        raise VaultError("A demonstration vault has no private folder")
    directory = Path(vault.path).parent / "exports"
    directory.mkdir(mode=0o700, exist_ok=True)
    directory.chmod(0o700)
    payload = document.encode("utf-8")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    suffix = ".scene.json" if kind == "json" else ".svg"
    for attempt in range(100):
        name = f"{stem}-{stamp}{suffix}" if not attempt else f"{stem}-{stamp}-{attempt}{suffix}"
        try:
            descriptor = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        return {"name": name, "bytes": len(payload), "folder": "exports"}
    raise VaultError("Could not reserve an export filename")


class AidaServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], vault_path: str | Path, static_dir: str | Path, agent_token_path: str | Path | None = None, *, desktop_token: str | None = None) -> None:
        if address[0] not in {"127.0.0.1", "localhost", "0.0.0.0"}:
            raise ValueError("AIDA may only bind to loopback")
        if address[0] == "0.0.0.0" and not HOST_MODE:
            # A public bind is a decision, not a side effect of a missing flag: it
            # needs the deploy host's name so the Origin gate has something to trust.
            raise ValueError("A public bind needs AIDA_PUBLIC_HOST")
        if HOST_MODE and not DEMO_PASSPHRASE:
            raise ValueError("A hosted AIDA needs AIDA_DEMO_PASSPHRASE before it can serve a workspace")
        self.vault = Vault(vault_path)
        self.demo: Vault | None = None
        self.static_dir = Path(static_dir).resolve()
        self.sessions: dict[str, dict[str, Any]] = {}
        self.guard = threading.RLock()
        self.last_activity = time.monotonic()
        self.unlock_failures: list[float] = []
        self.credential_note = ""
        self._agent_activity: dict[str, Any] | None = None
        self._agent_activity_deadline = 0.0
        self.inference = InferenceRuntime()
        self.voice = VoiceRuntime()
        self.speech = SpeechRuntime()
        # Read the public application preference before native/bootstrap unlock
        # can trigger semantic warming. No preference means lightweight standby.
        self.models_preference = ModelPreference(Path(vault_path).resolve().parent / "models.json")
        self.models_enabled = self.models_preference.enabled
        # Recall is its own opt-in: with the local chat models switched off, a hosted
        # responder still answers, and only this flag decides whether BGE-small runs.
        self.vector_recall = self.models_preference.vector_recall
        if HOST_MODE:
            # A container is sized for a request, not for a resident embedding or chat
            # worker. On-device weights stay a deliberate exception, never a default.
            if not HOST_ROSTER["local_models"]:
                self.models_enabled = False
                self.vector_recall = False
        self.app_dir = Path(vault_path).resolve().parent
        # Token accounting is counts only; no prompt or answer text is stored.
        self.usage_ledger = UsageLedger(self.app_dir / "model-usage.jsonl")
        # Codex is a second responder, not a fallback: registering it never makes it
        # answer, and a saved choice that cannot be activated fails loudly in chat
        # rather than quietly running the local model instead.
        self.provider_error = ""
        codex_ready = False
        try:
            turn_dir = self.app_dir / "codex-turn"
            turn_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            self.inference.add_provider("codex", CodexProvider(CodexConfig.from_environment(),
                                                               work_dir=turn_dir, data_dir=self.app_dir,
                                                               # Late-bound: `self.codex` exists a few lines
                                                               # below, and the row can change between turns.
                                                               home_provider=lambda: self.codex.responder_home()))
            codex_ready = True
        except (InferenceError, OSError, ValueError) as exc:
            self.provider_error = str(exc)[:200]
        # Gemini is a second plan responder, not a fallback: it answers through the Antigravity CLI
        # already on this Mac, and registering it never makes it answer. A missing CLI leaves the row
        # visible and refusing, because AIDA does not download a vendor's tooling on its own.
        self.agy = None
        self.agy_error = ""
        try:
            agy_dir = self.app_dir / "agy-turn"
            agy_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            self.agy = AntigravityProvider(AgyConfig.from_environment(), work_dir=agy_dir,
                                           data_dir=self.app_dir)
            self.inference.add_provider(self.agy.kind, self.agy)
        except (InferenceError, OSError, ValueError) as exc:
            self.agy_error = str(exc)[:200]
        # The plan account card and the meter come from the CLI's own app-server protocol,
        # asked read-only. AIDA never opens a credential file to build them.
        self.codex_binary = getattr(getattr(self.inference.provider_for("codex"), "config", None), "binary",
                                    "/opt/homebrew/bin/codex")
        self.codex_account = CodexAccount(self.codex_binary)
        # AIDA's own Codex harness: one `CODEX_HOME` per plan row, all under the app's private
        # data folder. Building it spawns nothing and reads no credential, and a row with no home
        # fails closed — a turn never falls back to the login this Mac already happens to have.
        self.codex = CodexHarness(app_dir=self.app_dir, binary=self.codex_binary)
        # Metered OpenAI-compatible endpoints are responders of their own: each saved
        # definition registers itself, so choosing one is the same single explicit act
        # as choosing Codex. No key material is stored here; it is read per request.
        self.endpoints = EndpointRegistry(self.app_dir)
        self.endpoint_providers: dict[str, EndpointProvider] = {}
        self.endpoint_errors: list[str] = []
        self._register_endpoints()
        wanted = self.models_preference.provider
        if wanted != "codex" or codex_ready:
            try:
                self.inference.use_provider(wanted)
            except InferenceError as exc:
                self.provider_error = self.provider_error or str(exc)[:200]
        # Agent tools are off unless this preference says otherwise. No
        # roots are granted by default, so file access is impossible
        # until the operator grants a root through the permissions endpoint.
        self.tools_path = Path(vault_path).resolve().parent / "tools.json"
        self.tools_permissions = ToolPermissions.load(self.tools_path)
        # Agent mode runs here rather than on the request that started it, so a pane can
        # close while a run continues and re-attach to the same event log.
        self.agent = AgentService(self)
        self.models_transitioning = False
        self.models_generation = 0
        self.models_control = threading.Lock()
        self.models_notice = ""
        self.vault.set_semantic_enabled(self.models_enabled or self.vector_recall)
        if not self.models_enabled:
            self.inference.pause()
        self.inference_epoch = 0
        self._workspace_nonce = secrets.token_bytes(32)
        # Optional per-process capability supplied through the native launcher's
        # private pipe. It never lives in the renderer or on disk. Possession
        # alone cannot unlock a vault after the user explicitly locks it.
        self.desktop_token = desktop_token
        self.desktop_authenticated = False
        token_path = Path(agent_token_path) if agent_token_path else Path(__file__).resolve().parent.parent / ".local" / "agent.token"
        token_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        parent_stat = token_path.parent.stat()
        if parent_stat.st_uid != os.getuid() or stat.S_IMODE(parent_stat.st_mode) & 0o077:
            raise ValueError("The native agent token directory must be owned by this user and mode 0700")
        if token_path.is_symlink():
            raise ValueError("Native agent token must not be a symbolic link")
        if token_path.exists():
            token_stat = token_path.stat()
            if token_stat.st_uid != os.getuid() or stat.S_IMODE(token_stat.st_mode) & 0o077:
                raise ValueError("Native agent token must be owned by this user and mode 0600")
            self.agent_token = token_path.read_text().strip()
            if len(self.agent_token) < 40:
                raise ValueError("The native agent token is invalid")
        else:
            self.agent_token = secrets.token_urlsafe(48)
            descriptor = os.open(token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w") as token_file:
                token_file.write(self.agent_token)
        self.agent_token_path = token_path
        self._stop_monitor = threading.Event()
        self._monitor = threading.Thread(target=self._expire_activity, daemon=True)
        # Standalone launches open with this account's local credential, the same
        # way the native wrapper does. Encryption at rest is unchanged; the ceremony
        # is what goes away, so a locked vault only means no credential was found.
        self.open_local_credential()
        super().__init__(address, AidaHandler)
        self._monitor.start()

    @property
    def active_vault(self) -> Vault:
        return self.demo or self.vault

    @property
    def workspace_generation(self) -> str:
        # Native lifecycle commands already rotate inference_epoch on lock.
        # Including actual scope/auth state covers native unlock and demo exit
        # without changing the frozen desktop bootstrap/runtime wrapper.
        scope = f"{self.inference_epoch}:{id(self.active_vault)}:{self.active_vault.unlocked}:{self.desktop_authenticated}".encode()
        return hashlib.sha256(self._workspace_nonce + scope).hexdigest()[:32]

    def revoke_sessions(self) -> None:
        """Rotate the workspace scope so an in-flight reply or run cannot publish into it."""
        self.desktop_authenticated = False
        self.clear_agent_activity()
        self.inference_epoch += 1
        self.inference.cancel()
        self.agent.stop_all()
        # A run that finished a beat earlier is still writing its transcript. Tearing down past that save
        # would lose the answer the operator can see on screen, so the queue is drained first — bounded, so a
        # vault that has stopped answering cannot hold a teardown open.
        self.agent.await_all_saves(timeout=2.0)
        self.voice.cancel()
        self.speech.cancel()
        for session in self.sessions.values():
            session["authenticated"] = False

    def close_vault(self) -> None:
        """Drop the key and stop every local job. Only the process lifecycle calls this:
        leaving the workspace must never put a passphrase ceremony back in front of the operator."""
        self.revoke_sessions()
        self.active_vault.lock()
        if self.demo:
            self.demo.close()
            self.demo = None

    def open_local_credential(self) -> bool:
        """Open an existing vault with this account's local credential, when there is one."""
        if self.vault.unlocked or not self.vault.exists:
            return False
        try:
            secret = read_local_credential(self.app_dir)
        except LocalCredentialError as exc:
            self.credential_note = str(exc)
            return False
        if secret is None:
            return False
        try:
            self.vault.unlock(secret)
        except VaultError:
            # A credential that cannot open this database is left in place; the gate
            # still takes the passphrase, so a replaced vault is never overwritten.
            self.credential_note = "The local credential does not open this vault. Enter the passphrase."
            return False
        self.credential_note = ""
        return True

    def clear_agent_activity(self) -> dict[str, Any]:
        """Drop ephemeral progress; no audit event, source or disk record."""
        with self.guard:
            self._agent_activity = None
            self._agent_activity_deadline = 0.0
            return {"mode": "idle", "message": "", "focus_ids": [], "updated_at": None, "expires_at": None}

    def agent_activity(self) -> dict[str, Any]:
        with self.guard:
            if not self.active_vault.unlocked or not self._agent_activity or time.monotonic() >= self._agent_activity_deadline:
                return self.clear_agent_activity()
            return {**self._agent_activity, "focus_ids": list(self._agent_activity["focus_ids"])}

    def put_agent_activity(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Caller-written, user-facing progress only; never raw hidden reasoning."""
        with self.guard:
            self.active_vault._require()
            if set(payload) - {"mode", "message", "focus_ids", "ttl"}:
                raise VaultError("Activity accepts only mode, message, focus_ids and ttl")
            mode = payload.get("mode")
            if not isinstance(mode, str) or mode not in ACTIVITY_MODES:
                raise VaultError("Unknown agent activity mode")
            message = payload.get("message", "")
            if not isinstance(message, str) or len(message) > ACTIVITY_MESSAGE_MAX or any(unicodedata.category(char).startswith("C") or char in "\u2028\u2029" for char in message):
                raise VaultError("Activity message must be a single printable line of at most 200 characters")
            message = message.strip()
            focus = payload.get("focus_ids", [])
            if not isinstance(focus, list) or len(focus) > ACTIVITY_FOCUS_MAX or any(not isinstance(item, str) or not item or len(item) > 200 for item in focus):
                raise VaultError("Activity focus_ids must contain at most 12 memory node IDs")
            ttl = payload.get("ttl", 120)
            if not isinstance(ttl, int) or isinstance(ttl, bool) or not 1 <= ttl <= ACTIVITY_TTL_MAX:
                raise VaultError("Activity ttl must be an integer from 1 to 300 seconds")
            if mode == "idle":
                if message or focus:
                    raise VaultError("Idle activity clears its message and focus_ids")
                return self.clear_agent_activity()
            if not message:
                raise VaultError("Active agent activity requires a concise user-facing message")
            focus = list(dict.fromkeys(focus))
            if any(self.active_vault.get("node", item) is None for item in focus):
                raise VaultError("Activity focus_ids must refer to existing memory nodes")
            timestamp = datetime.now(timezone.utc)
            self._agent_activity = {"mode": mode, "message": message, "focus_ids": focus,
                                    "updated_at": timestamp.isoformat(), "expires_at": (timestamp + timedelta(seconds=ttl)).isoformat()}
            self._agent_activity_deadline = time.monotonic() + ttl
            return self.agent_activity()

    def _expire_activity(self) -> None:
        # Only the short-lived paired progress has a deadline here. The vault stays
        # open for the whole life of the process; quitting the app is what stops work.
        while not self._stop_monitor.wait(1):
            with self.guard:
                self.agent_activity()

    def server_close(self) -> None:
        self.inference.cancel()
        self.agent.stop_all()
        # A run that finished a beat earlier is still writing its transcript. Tearing down past that save
        # would lose the answer the operator can see on screen, so the queue is drained first — bounded, so a
        # vault that has stopped answering cannot hold a teardown open.
        self.agent.await_all_saves(timeout=2.0)
        # Every pooled app-server child belongs to a run; none of them outlives this server.
        self.codex.close()
        self.voice.cancel()
        self.speech.cancel()
        self.clear_agent_activity()
        self._stop_monitor.set()
        if self._monitor.is_alive():
            self._monitor.join(timeout=2)
        self.vault.close()
        if self.demo:
            self.demo.close()
        super().server_close()

    def require_models(self) -> None:
        if not self.models_enabled or self.models_transitioning:
            raise InferenceError("Local models are in standby. Turn on Local models to dictate or speak replies.")

    def require_answering(self) -> None:
        """Chat needs the chosen responder, which is not the same thing as a local model.

        Voice, speech and local model loading keep calling require_models: those
        genuinely load weights here. Choosing a hosted responder must not.
        """
        if self.models_transitioning:
            raise InferenceError("Local model state is changing; try again in a moment")
        provider = self.models_preference.provider
        if provider == "local" and not self.models_enabled:
            if HOST_MODE:
                # A hosted instance answers on the responder its deployment selected.
                # There is no switch here for a visitor to turn on, so do not name one.
                raise InferenceError("This deployment has no responder, so it holds and searches "
                                     "records without answering in prose.")
            raise InferenceError("Local models are in standby. Turn on Local models, or choose another responder to answer.")
        if not provider.startswith("endpoint:"):
            return
        endpoint_id = provider.split(":", 1)[1]
        config = self.endpoints.get(endpoint_id)
        endpoint = self.endpoint_providers.get(endpoint_id)
        if config is None or endpoint is None:
            raise InferenceError(f"The {endpoint_id} endpoint is no longer configured. "
                                 + ("This deployment needs a redeploy to answer again."
                                    if HOST_MODE else "Choose a responder in Models."))
        if not config.enabled:
            raise InferenceError(f"{config.label} is switched off"
                                 + (" by this deployment." if HOST_MODE else " in Models."))
        if config.key_required and not endpoint.key_present():
            # A hosted visitor is told where the key comes from instead of being sent to a
            # control that a hosted session is not allowed to write.
            raise InferenceError(f"{config.label} has no API key. "
                                 + ("Its deployment did not provide one."
                                    if HOST_MODE else "Add one in Models, or choose another responder to answer."))

    def models_status(self) -> dict[str, Any]:
        semantic = self.vault.status()
        stopping = semantic["semantic_worker_stopping"]
        provider = self.inference.power_status()
        busy = provider.get("busy", False)
        mode = "enabled" if self.models_enabled and not self.models_transitioning else "pausing" if self.models_transitioning or stopping or busy else "standby"
        notice = self.models_notice
        if not notice:
            notice = "AI models can load when needed." if self.models_enabled else "AI models are off. The orb, board and keyword search remain available."
        release = provider.get("last_unload") or {}
        if not self.models_enabled and not self.models_notice and stopping:
            notice = "AI models are off. Recall is finishing its current batch before releasing memory."
        elif not self.models_enabled and not self.models_notice and (release.get("skipped") or release.get("errors")):
            notice = "AI models are off. Some chat-model memory was not released; Ollama may be shared. Details are available in Models."
        elif not self.models_enabled and not self.models_notice and release and not release.get("completed", True):
            notice = "AI models are off. Completion of chat-model memory release could not be confirmed."
        if self.models_preference.read_error:
            notice = "AI models are off because their saved setting could not be read."
        responder = self.responder_status()
        if not self.models_notice and responder["preferred"] != "local":
            # A metered key is not a plan: the lead line has to name what is actually
            # answering and how it is paid for, or the notice reads as a false claim.
            label = (responder["policy"] or {}).get("name") or ""
            via_bridge = (responder["policy"] or {}).get("group") == "bridge"
            lead = ("Codex answers from your plan; nothing is loaded on this Mac. "
                    if responder["preferred"] == "codex" else
                    f"{label or responder['preferred']} answers through your bridge on this Mac; "
                    "no model is loaded here. " if via_bridge else
                    f"{label or responder['preferred']} answers with your own key and is billed per token; "
                    "nothing is loaded on this Mac. ")
            notice = (lead
                      + ("Vector recall is running. " if semantic["semantic_enabled"]
                         else "Recall is keyword, tags and graph adjacency. ")
                      + ("Protected memory stays on this machine."
                         if not self.models_preference.include_protected else
                         # A bridge is a hop, not a destination: saying where the conversation
                         # goes would claim knowledge AIDA does not have.
                         ("Protected memory goes only with a conversation that shares it, "
                          "and leaves through your bridge." if via_bridge else
                          "Protected memory is allowed and goes only with a conversation that shares it.")))
        return {"enabled": self.models_enabled, "mode": mode,
                "vector_recall": self.vector_recall,
                "recall_mode": "vector + keyword + graph" if semantic["semantic_enabled"] else "keyword + graph",
                "transitioning": self.models_transitioning,
                "semantic_loaded": semantic["semantic_loaded"],
                "semantic_worker_stopping": stopping,
                "responder": responder, "provider": provider, "notice": notice,
                "workspace_generation": self.workspace_generation}

    # -- metered endpoint responders ---------------------------------------

    def _register_endpoints(self) -> None:
        """Turn each saved endpoint into a registered responder; never activate one."""
        providers: dict[str, EndpointProvider] = {}
        errors: list[str] = []
        for config in self.endpoints.items:
            try:
                provider = EndpointProvider(config)
                self.inference.add_provider(provider.kind, provider)
            except (InferenceError, OSError, ValueError) as exc:
                errors.append(str(exc)[:200])
            else:
                providers[config.id] = provider
        self.endpoint_providers = providers
        self.endpoint_errors = errors

    def endpoint_presets(self) -> list[dict[str, Any]]:
        """Curated starting points, each carrying its own truthful data policy."""
        return [{**row, "configured": self.endpoints.get(row["id"]) is not None} for row in ENDPOINT_PRESETS]

    def endpoint_config(self, payload: dict[str, Any],
                        existing: EndpointConfig | None = None) -> EndpointConfig:
        """Merge the editable fields onto a preset or the saved row. No key text passes through."""
        preset = next((row for row in ENDPOINT_PRESETS if row.get("id") == payload.get("preset")), {})
        merged: dict[str, Any] = {**(existing.as_record() if existing else {}), **preset}
        for field in ("id", "label", "base_url", "model", "model_filter", "provider", "key_env",
                      "key_file", "detail", "warning", "data_policy", "billing",
                      "context_tokens", "max_output_tokens", "timeout_seconds"):
            if field in payload:
                merged[field] = payload[field]
        if "enabled" in payload:
            merged["enabled"] = payload["enabled"] is not False
        # Carrying AIDA tools is its own trust decision, so the row has to be able to say
        # it. Dropping the field here would silently make Agent mode undeliverable.
        for field in ("agent_tools", "agent_vision"):
            if field in payload:
                if not isinstance(payload[field], bool):
                    raise InferenceError(f"Endpoint {field} must be a boolean")
                merged[field] = payload[field]
        if isinstance(payload.get("models"), list):
            merged["models"] = tuple(str(item)[:120] for item in payload["models"][:64])
        merged.pop("preset", None)
        config = EndpointConfig(**merged)
        if not config.key_file:
            # A launch from Finder has no shell environment, so a stored key lives in
            # a private file that this method always points at.
            merged["key_file"] = str(key_file_for(self.app_dir, config.id))
            config = EndpointConfig(**merged)
        return config

    def responders(self, *, states: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        """One honest row per responder: what it is, whether it answers now, and what it costs.

        Cheap by contract: `states` carries live probes, otherwise only cached key
        state is read, so this stays safe to call while holding the vault guard.
        """
        available = set(self.inference.provider_kinds())
        live = states or {}
        codex = live.get("codex") or {}
        codex_ready = "codex" in available
        # `signable()` only stats each row's credential, which is what this method may afford while
        # the vault guard is held.
        signable = getattr(self, "codex", None).signable() if getattr(self, "codex", None) else {}
        harness_rows = list(signable.get("rows") or [])
        harness_ready = bool(signable.get("ready"))
        rows: list[dict[str, Any]] = [{
            "id": "codex", "name": "Codex", "group": "plan", "billing": "plan",
            "summary": "Your ChatGPT plan, answered by the Codex CLI on this Mac.",
            "data_policy": "plan",
            "warning": "OpenAI allows your own subscription in your own tooling. AIDA runs the "
                       "CLI you installed and never reads its credential file.",
            "requires_local_models": False, "configured": codex_ready,
            # Codex owns file/shell tools and their approvals in an AIDA-owned home.
            # Explicitly shared native surfaces are provided as AIDA dynamic tools. Tools are therefore
            # supported exactly when a row of AIDA's can answer, and never by falling back to
            # this Mac's own login.
            "supports_tools": bool(harness_ready), "supports_images": False,
            "engine": "codex", "accounts": harness_rows,
            "ready": bool(codex.get("ready", codex_ready)),
            "state": "ready" if codex.get("ready") else "available" if codex_ready else "unavailable",
            "notice": str(codex.get("notice") or ("" if codex_ready else self.provider_error))[:240],
            "cli_version": str(codex.get("cli_version") or ""),
            # Read from the probe only: `responders()` runs under the vault guard and must not touch a
            # filesystem or a child of its own.
            "home": str(codex.get("home") or ""), "home_mode": str(codex.get("home_mode") or ""),
            "probed": bool(codex),
        }]
        agy_state = live.get("gemini") or {}
        agy_wired = "gemini" in available
        rows.append({
            "id": "gemini", "name": "Gemini", "group": "plan", "billing": "plan",
            "summary": "Your Google plan, answered by the Antigravity CLI on this Mac.",
            "data_policy": "plan",
            "warning": "Google permits running the unmodified Antigravity CLI from your own tooling. "
                       "Its sign-in and settings stay the CLI's and AIDA reads no Google credential. "
                       "Antigravity may use interactions to improve its products unless you change "
                       "that in your own Google settings.",
            "requires_local_models": False,
            "configured": bool(agy_wired and agy_state.get("installed")),
            # Headless mode has no way to ask AIDA for approval, so this row declares no tools and no
            # images rather than pretending a soft-denied tool is a capability.
            "supports_tools": False, "supports_images": False,
            "engine": "agy",
            "ready": bool(agy_state.get("ready")),
            "state": ("ready" if agy_state.get("ready") else
                      "missing" if agy_state.get("probed") and not agy_state.get("installed") else
                      # Named by the probe's own finding, not by "probed": a CLI that exits for another
                      # reason must not be told to sign in.
                      "needs-signin" if agy_state.get("needs_signin") else
                      "untested" if agy_wired and not agy_state else "unavailable"),
            "notice": str(agy_state.get("notice") or self.agy_error or "")[:240],
            "models_reported": int(agy_state.get("models_reported") or 0),
            "home": "", "home_mode": str(agy_state.get("home_mode") or ""),
            "probed": bool(agy_state),
        })
        for config in self.endpoints.items:
            provider = self.endpoint_providers.get(config.id)
            state = live.get(config.id) or (provider.quick_status() if provider else {})
            key_ready = bool(state.get("key_configured"))
            key_needed = config.key_required
            # A bridge with no `access.api-keys` list answers on the loopback socket alone,
            # so only a row that actually requires a key may be held on a missing one.
            ready = bool(provider and config.enabled and (key_ready or not key_needed) and state.get("ready"))
            rows.append({
                "id": provider.kind if provider else f"endpoint:{config.id}",
                "endpoint_id": config.id, "name": config.label,
                "group": "bridge" if config.is_bridge else "metered",
                "billing": config.billing, "host": config.host, "port": config.port,
                "base_url": config.base_url, "loopback": config.loopback, "model": config.model,
                "summary": config.detail or (f"Requests to your bridge at {config.host}:{config.port}"
                                             if config.is_bridge else f"Metered requests to {config.host}"),
                "data_policy": config.data_policy, "warning": config.warning,
                "requires_local_models": False, "configured": provider is not None,
                "supports_tools": bool(config.agent_tools),
                "supports_images": bool(config.agent_vision),
                "key_configured": key_ready, "key_required": key_needed, "enabled": config.enabled,
                "ready": ready,
                "state": ("off" if not config.enabled else "ready" if ready
                          # A bridge that needs no key is never waiting for one.
                          else "needs-key" if key_needed and not key_ready
                          else "unreachable" if state.get("probed") else "untested"),
                "notice": str(state.get("notice") or "")[:240],
                "models_reported": int(state.get("models_reported") or 0),
                "probed": bool(state.get("probed")),
            })
        local_ready = "local" in available
        rows.append({
            "id": "local", "name": "This Mac", "group": "local", "billing": "none",
            "summary": "Ollama models running here; nothing leaves the machine.",
            "data_policy": "local", "warning": "", "requires_local_models": True,
            "supports_tools": True,
            "configured": local_ready, "ready": local_ready and self.models_enabled,
            "state": "ready" if local_ready and self.models_enabled else "standby" if local_ready else "unavailable",
            "notice": "" if local_ready else "Ollama is not available on this machine",
            "probed": True,
        })
        if HOST_MODE:
            # A container spawns no vendor CLI and runs no Ollama. Listing those rows let a
            # deployment describe a responder it cannot reach; only the rows its environment
            # wired up belong on this list.
            return [row for row in rows if row["id"] in self.endpoint_providers]
        return rows

    def responder_info(self, provider: str) -> dict[str, Any]:
        return next((row for row in self.responders() if row["id"] == provider), {})

    def codex_home_claim(self, provider: Any) -> dict[str, Any]:
        """The responder's own home, in the fields a roster can name without spending a request.

        Only the directory AIDA created is reported, and a home that cannot be stat'd contributes
        nothing: an absent key reads as "not probed", never as a claim about where the answer came from.
        """
        try:
            claim = provider.isolation()
        except (InferenceError, OSError, ValueError):
            return {}
        return {"home": str(claim.get("home") or "")[:240],
                "home_mode": str(claim.get("mode") or "")[:40],
                "home_row": str(claim.get("account_id") or "")[:40]}

    def probe_responders(self) -> dict[str, Any]:
        """Live per-responder state. Runs a subprocess and a request, so never under the guard."""
        states: dict[str, dict[str, Any]] = {}
        codex = self.inference.provider_for("codex")
        if codex is not None:
            try:
                raw = codex.status()
            except (InferenceError, OSError, ValueError) as exc:
                raw = {"ready": False, "notice": str(exc)[:200]}
            states["codex"] = {"ready": bool(raw.get("ready")),
                               "notice": str(raw.get("notice") or "")[:240],
                               "signed_in": bool(raw.get("signed_in")),
                               "cli_version": str(raw.get("cli_version") or "")[:60],
                               # The responder answers from one AIDA-owned home, and the row that says so
                               # must be able to name it: a roster that only reports "ready" cannot show
                               # that no fallback to this Mac's own login is in play.
                               **(self.codex_home_claim(codex))}
        agy = getattr(self, "agy", None)
        if agy is not None:
            try:
                # An explicit Check must see a just-completed login, not the cached failed probe.
                raw = agy.status(refresh=True)
            except (InferenceError, OSError, ValueError) as exc:
                raw = {"ready": False, "notice": str(exc)[:200]}
            claim = agy.isolation()
            states["gemini"] = {"ready": bool(raw.get("ready")), "probed": True,
                                "installed": agy.installed(),
                                "needs_signin": bool(raw.get("needs_signin")),
                                "notice": str(raw.get("notice") or "")[:240],
                                "models_reported": int(raw.get("models_reported") or 0),
                                # An empty home is the truthful claim here: the sign-in belongs to the
                                # CLI, outside AIDA's data dir, and AIDA reads none of it.
                                "home_mode": str(claim.get("mode") or "")}
        for endpoint_id, provider in self.endpoint_providers.items():
            try:
                raw = provider.status()
            except (InferenceError, OSError, ValueError) as exc:
                raw = {"ready": False, "key_configured": provider.key_present(), "notice": str(exc)[:200]}
            states[endpoint_id] = {**raw, "probed": True}
        return {"responders": self.responders(states=states), "presets": self.endpoint_presets(),
                "workspace_generation": self.workspace_generation}

    def responder_status(self) -> dict[str, Any]:
        """What Settings chose, what is actually wired up, and the privacy gate."""
        preferred = self.models_preference.provider
        available = self.inference.provider_kinds()
        if HOST_MODE:
            available = [kind for kind in available if kind in self.endpoint_providers]
            # A saved desktop preference for "local" is not a choice this container can honour, so
            # the roster reports what will actually answer here instead of the preference's origin.
            preferred = preferred if preferred in available else (available[0] if available else "")
        return {"preferred": preferred, "active": self.inference.provider_kind, "available": available,
                "model": self.models_preference.model, "local_only": preferred == "local",
                "local_models_required": preferred == "local",
                "include_protected": self.models_preference.include_protected,
                "policy": self.responder_info(preferred),
                "responders": self.responders(),
                "notice": "" if preferred in available else (self.provider_error or
                                                             (f"The {preferred} responder is not available on this machine"
                                                              if preferred else
                                                              "This deployment ships no responder, so it holds and searches records without answering in prose."))}

    def require_responder(self) -> str:
        """Activate exactly the saved responder; never substitute the other one."""
        preferred = self.models_preference.provider
        # Revalidated on every request: a responder that has gone away mid-session
        # must fail loudly rather than keep answering through a stale reference.
        self.inference.use_provider(preferred)
        return self.inference.provider_kind

    def set_model_settings(self, *, provider: str | None = None, model: str | None = None,
                           include_protected: bool | None = None, vector_recall: bool | None = None,
                           authorize: Callable[[], None] | None = None) -> dict[str, Any]:
        """Durable responder choice. Switching never leaves a request on the other one."""
        with self.models_control:
            with self.guard:
                if authorize is not None:
                    authorize()
                switching = provider is not None and provider != self.inference.provider_kind
                if switching:
                    # Resolve before saving: an unavailable responder is refused out
                    # loud instead of quietly leaving the local model answering.
                    self.inference.use_provider(provider)
                recall_change = vector_recall is not None and vector_recall != self.vector_recall
                self.models_preference.save(provider=provider,
                                            model="" if switching else model,
                                            include_protected=include_protected,
                                            vector_recall=self.vector_recall if vector_recall is None else vector_recall)
                if recall_change:
                    self.vector_recall = vector_recall
                self.provider_error = ""
                release_local = switching and provider != "local" and bool(self.inference.power_status()["controlled_models"])
            if release_local:
                # Leaving the local model should give its RAM back in the same action.
                self.inference.pause()
                self.inference.resume()
            if recall_change:
                # Starting or draining the embedding worker can wait, so it happens
                # outside the vault guard; local models being off does not cancel it.
                for vault in [self.vault] + ([self.demo] if self.demo else []):
                    vault.set_semantic_enabled(self.models_enabled or self.vector_recall)
            with self.guard:
                return self.models_status()

    def set_models_enabled(self, enabled: bool, *, authorize: Callable[[], None] | None = None) -> dict[str, Any]:
        """Application control; authentication belongs to the HTTP caller.

        Never wait for model/network work while holding the vault/server guard.
        The disabled gate becomes durable before cancelling existing jobs.
        """
        with self.models_control:
            with self.guard:
                if authorize is not None:
                    authorize()
                self.models_preference.save(enabled)
                if enabled and self.models_enabled and not self.models_transitioning:
                    return self.models_status()
                self.models_enabled = enabled
                self.models_transitioning = True
                self.models_generation += 1
                self.models_notice = ""
                vaults = [self.vault] + ([self.demo] if self.demo else [])
                if not enabled:
                    self.inference.cancel()
                    self.voice.cancel()
                    self.speech.cancel()
                    self.clear_agent_activity()
            try:
                # Turning the local chat models off must not drop vector recall that
                # was opted into on its own.
                for vault in vaults:
                    vault.set_semantic_enabled(enabled or self.vector_recall)
                if enabled:
                    self.inference.resume()
                else:
                    self.inference.pause()
            except Exception:
                # Fail closed. A bounded stop may still be draining and is
                # reported explicitly, rather than claiming memory was freed.
                with self.guard:
                    self.models_preference.save(False)
                    self.models_enabled = False
                    self.models_notice = "AI models remain off; one release operation did not finish. Try the switch again."
                for vault in vaults:
                    vault.set_semantic_enabled(self.vector_recall, timeout=0)
                self.inference.pause()
            finally:
                with self.guard:
                    self.models_transitioning = False
            with self.guard:
                return self.models_status()

    def log_usage(self, responder: str, model: str, outcome: str, *, elapsed: float,
                  metrics: dict[str, Any] | None, memory: dict[str, Any] | None,
                  prompt_chars: int = 0, answer_chars: int = 0, notice: str = "",
                  account: str = "") -> None:
        """Append counts for one request. A ledger problem must not eat the answer."""
        scope = memory if isinstance(memory, dict) else {}
        # The spend kind is decided now, from the roster that was actually chosen, because an
        # endpoint can be edited or deleted before the ledger is ever read back.
        group = {"codex": "plan", "gemini": "plan", "local": "local"}.get(responder)
        if responder.startswith("endpoint:"):
            config = self.endpoints.get(responder.split(":", 1)[1])
            group = None if config is None else ("bridge" if config.is_bridge else "metered")
        try:
            self.usage_ledger.record(provider=responder, model=model, outcome=outcome,
                                     elapsed_seconds=elapsed, memory_used=scope.get("enabled"),
                                     protected_included=scope.get("sensitive_included"),
                                     metrics=metrics, prompt_chars=prompt_chars,
                                     answer_chars=answer_chars, notice=notice or None, group=group,
                                     account=account)
        except (ValueError, OSError):
            with self.guard:
                self.models_notice = "Token usage could not be recorded; check the private data folder permissions."

    def usage_report(self) -> dict[str, Any]:
        """Counts only: what the plan has actually been asked for, never the text."""
        try:
            report = self.usage_ledger.summary()
        except (ValueError, OSError) as exc:
            report = {"notice": str(exc)[:200] or "The usage ledger could not be read"}
        report["responder"] = self.responder_status()
        return report

    def account_home(self, account_id: str = "") -> tuple[str, str, str]:
        """The AIDA home whose meter to read, the row it belongs to, and a refusal sentence.

        A meter is only worth showing if it describes the account a turn is actually billed to, so it is
        read inside that row's home. With no row named, roster order decides — the same rule
        `responder_home()` gives the one-shot responder. An empty or unsigned roster returns its refusal
        here rather than a plan card, and no branch resolves to `~/.codex`.
        """
        harness = getattr(self, "codex", None)
        if harness is None:
            return "", "", NO_ACCOUNT_NOTICE
        wanted = str(account_id or "").strip()
        try:
            home = harness.homes.require(wanted) if wanted else harness.responder_home()
        except HomeError as exc:
            return "", "", str(exc)[:240] or NO_ACCOUNT_NOTICE
        return str(home.path), home.account_id, ""

    def account_report(self, *, refresh: bool = False, account_id: str = "") -> dict[str, Any]:
        """The plan account card, its meter and this Mac's own spend. Never under the guard.

        The plan numbers are the CLI's, not a model of them; the spend table is AIDA's own
        ledger. An email address belongs on the signed-in user's screen only, so nothing from
        here is stored in the vault or copied into the ledger.
        """
        home, row, refusal = self.account_home(account_id)
        state = self.codex_account.snapshot(refresh=refresh, home=home, account_id=row)
        if refusal and not state.get("available"):
            state = {**state, "notice": refusal}
        limits = state.get("limits") or {}
        limits = {**limits, "windows": [describe_window(window) for window in limits.get("windows") or []]}
        state["limits"] = limits or None
        return {"account": state, "local": self.usage_report(), "workspace_generation": self.workspace_generation}


class AidaHandler(BaseHTTPRequestHandler):
    server: AidaServer
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Never log URLs, search terms, source text, credentials or request bodies.
        return

    def _security_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")

    def _json(self, data: Any, code: int = 200, session_cookie: str | None = None) -> None:
        body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        self.send_response(code)
        self._security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if session_cookie:
            # The attribute has to describe the transport the browser actually used.
            # Cloud Run terminates TLS and forwards that in a header, so a session on a
            # hosted instance is Secure; a plain-http read of the same image is not.
            forwarded = self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower()
            flags = "Secure; " if HOST_MODE and forwarded == "https" else ""
            self.send_header("Set-Cookie", f"aida_session={session_cookie}; HttpOnly; {flags}SameSite=Strict; Path=/")
        self.end_headers()
        self.wfile.write(body)

    def _check_origin(self) -> None:
        if HOST_MODE:
            # The deploy host's name is the only authority here. A custom domain, an
            # IP or a rewritten Host has to be configured, never inferred from a header.
            allowed_hosts = {PUBLIC_HOST}
            allowed_origins = {f"https://{PUBLIC_HOST}"}
        else:
            port = self.server.server_port
            allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
            allowed_origins = {"http://" + host for host in allowed_hosts}
        if self.headers.get("Host", "") not in allowed_hosts:
            raise PermissionError("Only a configured dashboard host is allowed")
        origin = self.headers.get("Origin")
        if origin and origin not in allowed_origins:
            raise PermissionError("Cross-origin requests are blocked")
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            raise PermissionError("Cross-site requests are blocked")

    def _session(self, create: bool = False) -> tuple[str | None, dict[str, Any] | None]:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except Exception:
            return None, None
        sid = cookie["aida_session"].value if "aida_session" in cookie else None
        session = self.server.sessions.get(sid or "")
        if session is None and create:
            sid = secrets.token_urlsafe(32)
            session = {"csrf": secrets.token_urlsafe(32), "created": time.monotonic()}
            if len(self.server.sessions) > 100:
                self.server.sessions.clear()
            self.server.sessions[sid] = session
        return sid, session

    def _write_auth(self) -> None:
        if self._desktop_capability():
            return
        if self._agent_authenticated():
            return
        _, session = self._session()
        token = self.headers.get("X-AIDA-CSRF", "")
        if not session or not secrets.compare_digest(session["csrf"], token):
            raise PermissionError("Reload the dashboard to establish a valid local session")

    def _read_auth(self) -> None:
        if self._desktop_capability() and self.server.desktop_authenticated:
            return
        if self._agent_authenticated():
            return
        _, session = self._session()
        if not session or not session.get("authenticated"):
            raise PermissionError("Reload AIDA to reopen this workspace")

    def _agent_authenticated(self) -> bool:
        if HOST_MODE:
            # Nothing is paired to a container: a hosted workspace is entered by its
            # passphrase or not at all.
            return False
        authorization = self.headers.get("Authorization", "")
        if not authorization:
            return False
        if self.headers.get("Origin") or self.headers.get("Sec-Fetch-Site"):
            raise PermissionError("Native agent pairing is unavailable to browser requests")
        if not authorization.startswith("Bearer ") or not secrets.compare_digest(authorization[7:], self.server.agent_token):
            raise PermissionError("Native agent pairing token is invalid")
        return True

    def _desktop_capability(self) -> bool:
        if HOST_MODE:
            return False
        capability = self.headers.get("X-AIDA-Desktop", "")
        if not capability:
            return False
        if not self.server.desktop_token or not secrets.compare_digest(capability, self.server.desktop_token):
            raise PermissionError("Desktop session capability is invalid")
        # _check_origin ran before authentication. An Electron-owned session
        # attaches this header solely to its own loopback origin.
        return True

    def _authenticate_browser(self) -> None:
        _, session = self._session()
        if session:
            session["authenticated"] = True
        if self._desktop_capability():
            self.server.desktop_authenticated = True

    def _body(self) -> dict[str, Any]:
        if "application/json" not in self.headers.get("Content-Type", ""):
            raise VaultError("Send a JSON request body")
        if self.headers.get("Transfer-Encoding"):
            raise VaultError("Chunked request bodies are not supported")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise VaultError("Invalid content length") from exc
        if length < 0 or length > MAX_BODY:
            raise VaultError("Request exceeds the 8 MB local limit")
        try:
            data = json.loads(self.rfile.read(length)) if length else {}
        except (ValueError, UnicodeDecodeError) as exc:
            raise VaultError("Invalid JSON") from exc
        if not isinstance(data, dict):
            raise VaultError("Request must be a JSON object")
        return data

    def _dispatch(self, method: str) -> None:
        try:
            self._check_origin()
            inference_path = urlsplit(self.path).path.rstrip("/")
            if HOST_MODE and inference_path.startswith(HOST_REFUSED):
                # Checked before any dispatch: these routes reach a CLI, a microphone, a
                # paired window or a real vault, and a hosted instance has none of them.
                raise VaultError("Not available in a hosted workspace")
            if HOST_MODE and method != "GET" and inference_path in {"/api/settings/models", "/api/settings/endpoints", "/api/tools/permissions"}:
                # The responder, its key source and the tool grants belong to whoever
                # deployed this instance. A visitor can read them, not change them.
                raise VaultError("A hosted workspace is configured by its deployment, not by a browser session")
            if inference_path == "/api/settings/models":
                self._models_dispatch(method)
                return
            if inference_path == "/api/settings/endpoints":
                self._endpoints_dispatch(method)
                return
            if inference_path == "/api/settings/responders":
                self._responders_dispatch(method)
                return
            if inference_path == "/api/accounts":
                self._accounts_dispatch(method, parse_qs(urlsplit(self.path).query))
                return
            if inference_path == "/api/tools/permissions":
                self._tools_dispatch(method)
                return
            if inference_path in {"/api/voice/output/status", "/api/voice/output/speak", "/api/voice/output/cancel"}:
                self._speech_dispatch(method, inference_path)
                return
            if inference_path in {"/api/voice/status", "/api/voice/transcribe", "/api/voice/cancel"}:
                self._voice_dispatch(method, inference_path)
                return
            if inference_path in {"/api/inference/status", "/api/inference/models", "/api/inference/load",
                                  "/api/inference/chat", "/api/inference/cancel", "/api/inference/usage"}:
                self._inference_dispatch(method, inference_path)
                return
            if inference_path.startswith("/api/codex/"):
                # The rail reads live child processes and a work-area listing, none of which may
                # hold the vault guard, and every route re-checks the session before answering.
                self._codex_dispatch(method, inference_path, parse_qs(urlsplit(self.path).query))
                return
            # Durable runs tail their event log for seconds at a time, which must never
            # hold the vault guard that every other local route takes.
            if inference_path.startswith("/api/agent/") and inference_path != "/api/agent/activity":
                self._agent_dispatch(method, inference_path, parse_qs(urlsplit(self.path).query))
                return
            with self.server.guard:
                parsed = urlsplit(self.path)
                path = parsed.path.rstrip("/") or "/"
                query = parse_qs(parsed.query)
                if path == "/api/status" and method == "GET":
                    sid, session = self._session(create=True)
                    status = self.server.active_vault.status()
                    authorized = self._agent_authenticated() or bool(session.get("authenticated")) or (self._desktop_capability() and self.server.desktop_authenticated)
                    status["unlocked"] = bool(status["unlocked"] and authorized)
                    status["session_authenticated"] = authorized
                    if status["unlocked"]:
                        status["agent_activity"] = self.server.agent_activity()
                        # The orb and the header read actual runs, not a simulated pulse.
                        status["agent"] = self.server.agent.status()
                    status.update({"csrf": session["csrf"], "workspace_generation": self.server.workspace_generation, "persistent_exists": self.server.vault.exists, "credential_note": self.server.credential_note, "local_open": bool(self.server.vault.unlocked and not self.server.demo and not authorized), "hosted": HOST_MODE, "host_gates": HOST_ROSTER, "models_enabled": self.server.models_enabled, "vector_recall": self.server.vector_recall, "capabilities": {"providers": self.server.inference.enabled, "local_inference": self.server.models_enabled and self.server.inference.enabled and self.server.inference.provider_kind == "local", "remote_inference": self.server.inference.enabled and self.server.inference.provider_kind != "local", "voice": self.server.models_enabled and self.server.voice.installed, "background_import": False, "external_messages": False}})
                    self._json(status, session_cookie=sid)
                    return
                # /api/status polls in the background, so it reports the user's last
                # real operation instead of counting itself as one.
                if path.startswith("/api/"):
                    if method == "GET":
                        self._read_auth()
                    else:
                        self._write_auth()
                        if path not in {"/api/vault/create", "/api/vault/unlock", "/api/vault/open", "/api/demo"}:
                            self._read_auth()
                    payload = self._body() if method == "POST" else {}
                    result = self._api(method, path, query, payload)
                    self.server.last_activity = time.monotonic()
                    self._json(result)
                    return
                if method != "GET":
                    self._json({"error": "Not found"}, 404)
                    return
                self._static(path)
        except PermissionError as exc:
            self._json({"error": str(exc)}, 403)
        except LockedError as exc:
            self._json({"error": str(exc), "locked": True}, 423)
        except WorkspaceChanged as exc:
            self._json({"error": str(exc), "code": "WORKSPACE_CHANGED", "workspace_changed": True}, 409)
        except ConflictError as exc:
            self._json({"error": str(exc)}, 409)
        except InferenceBusy as exc:
            self._json({"error": str(exc)}, 409)
        except SpeechCancelled as exc:
            if not getattr(self, "_speech_disconnected", False):
                self._json({"error": str(exc), "cancelled": True}, 409)
        except (VaultError, KeyError, TypeError, ValueError) as exc:
            self._json({"error": str(exc)}, 400)
        except Exception:
            # Keep source contents and crypto internals out of both logs and replies.
            self._json({"error": "Local operation failed; no external action was taken"}, 500)

    def _responders_dispatch(self, method: str) -> None:
        """Live roster for the Models sheet: auth state and reachability, probed off-guard."""
        server = self.server
        if method != "GET":
            raise VaultError("The responder roster is read only")
        with server.guard:
            self._read_auth()
            server.active_vault._require()
            if server.demo is not None and not HOST_MODE:
                # On a hosted instance there is no personal machine behind the demo
                # window: the roster and the switches describe the deployment itself,
                # and the interface has to read them to say truthfully what answers.
                raise VaultError("AI model controls are available in the private workspace")
            server.last_activity = time.monotonic()
        payload = server.probe_responders()
        if HOST_MODE:
            # "This Mac" rows describe a machine a visitor will never see. A hosted
            # roster lists the deployment's own responder and nothing else.
            payload = {**payload, "responders": [row for row in payload.get("responders", [])
                                                 if isinstance(row, dict) and row.get("billing") == "metered"]}
        self._json(payload)

    def _accounts_dispatch(self, method: str, query: dict | None = None) -> None:
        """Who a Codex row is signed in as, how much of that plan is left, and what this Mac spent.

        Reads only. The meter is taken from the row's own AIDA home, `account_id` names which row, and
        every verb that would have changed the login this Mac holds — `login`, `logout`, `switch` — is
        refused here. A row is signed in from Models, through `/api/codex/accounts`.
        """
        server = self.server
        if method == "GET":
            with server.guard:
                self._read_auth()
                server.active_vault._require()
                server.last_activity = time.monotonic()
            named = (query or {}).get("account_id") or [""]
            self._json(server.account_report(account_id=str(named[0] or "")[:60]))
            return
        if method != "POST":
            raise VaultError("The account sheet takes GET or POST")
        payload = self._body()
        with server.guard:
            self._write_auth()
            self._read_auth()
            server.active_vault._require()
            scope = server.workspace_generation
            demo = server.demo is not None
            server.last_activity = time.monotonic()
        expected = payload.get("workspace_generation")
        if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
            raise WorkspaceChanged("This window belongs to another AIDA session.")
        action = str(payload.get("action") or "")
        if action in {"refresh", "login", "logout", "switch"} and demo:
            raise VaultError("The demo workspace has no accounts to manage")
        if action == "refresh":
            self._json(server.account_report(refresh=True,
                                             account_id=str(payload.get("account_id") or "")[:60]))
        elif action in {"login", "logout", "switch"}:
            # Requirement, 3 December: AIDA never signs this Mac in or out and no longer runs the
            # one-login switch. Every Codex row signs into its own AIDA home through
            # `/api/codex/accounts`, so the plan meter here stays a read-only view.
            raise VaultError(MAC_LOGIN_CLOSED_NOTICE)
        else:
            raise VaultError("Unknown account action")

    def _endpoints_dispatch(self, method: str) -> None:
        """Metered endpoint definitions and their key files. Nothing secret returns.

        A key travels one way only: from this request body into a 0600 file inside the
        private data directory. Reads report presence and byte count, never content.
        """
        server = self.server
        notice = ""
        with server.guard:
            self._read_auth()
            server.active_vault._require()
            if server.demo is not None and not HOST_MODE:
                # On a hosted instance there is no personal machine behind the demo
                # window: the roster and the switches describe the deployment itself,
                # and the interface has to read them to say truthfully what answers.
                raise VaultError("AI model controls are available in the private workspace")
            scope = server.workspace_generation
            if method == "GET":
                self._json({"responders": [row for row in server.responders() if row["group"] in ("metered", "bridge")],
                            "presets": server.endpoint_presets(),
                            "read_error": server.endpoints.read_error, "errors": server.endpoint_errors,
                            "preferred": server.models_preference.provider,
                            "workspace_generation": scope})
                return
            if method != "POST":
                raise VaultError("Unknown endpoint operation")
            self._write_auth()
            payload = self._body()
            action = payload.get("action")
            endpoint_id = payload.get("id")
            if action not in {"add", "remove", "key", "unkey", "test"}:
                raise VaultError("Endpoints accept add, remove, key, unkey or test")
            if not isinstance(endpoint_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", endpoint_id):
                raise VaultError("Endpoint id must be a short lowercase name")
            if set(payload) - {"action", "id", "config", "key", "workspace_generation"}:
                raise VaultError("Endpoint payload has unknown fields")
            if action == "add" and not isinstance(payload.get("config"), dict):
                raise VaultError("Adding an endpoint needs its config")
            if action == "test":
                raise VaultError("Use the responder roster to test reachability")
            expected = payload.get("workspace_generation")
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("The workspace changed; reopen Models")
            existing = server.endpoints.get(endpoint_id)
            if action in {"remove", "unkey"} and existing is None:
                raise VaultError("That endpoint is not configured")
            server.last_activity = time.monotonic()
            try:
                if action == "add":
                    config = server.endpoint_config({**payload["config"], "id": endpoint_id}, existing)
                    server.endpoints.put(config)
                    server._register_endpoints()
                    notice = f"{config.label} is configured."
                elif action == "key":
                    if existing is None:
                        raise VaultError("Add the endpoint before storing its key")
                    key_length = store_key(server.app_dir, endpoint_id, payload.get("key"))
                    if not existing.key_file:
                        server.endpoints.put(server.endpoint_config(existing.as_record(), existing))
                    notice = f"A {key_length}-character key is stored for {existing.label}."
                elif action == "unkey":
                    server.endpoints.put(server.endpoint_config({"key_file": ""}, existing))
                    drop_key(server.app_dir, endpoint_id)
                    notice = f"The stored key for {existing.label} was removed."
                elif action == "remove":
                    if server.models_preference.provider == f"endpoint:{endpoint_id}":
                        # A deleted responder cannot stay selected: fall back to the local
                        # model, which then shows as standby rather than answering quietly.
                        server.models_preference.save(provider="local", model="")
                    server.endpoints.remove(endpoint_id)
                    server.inference.remove_provider(f"endpoint:{endpoint_id}")
                    # A deleted responder must not leave its secret behind in keys/.
                    drop_key(server.app_dir, endpoint_id)
                    server._register_endpoints()
                    notice = f"{existing.label} was removed from the roster."
            except (InferenceError, OSError, ValueError) as exc:
                raise VaultError(str(exc)[:200] or "The endpoint change could not be applied") from exc
        with server.guard:
            self._read_auth()
            if scope != server.workspace_generation:
                raise WorkspaceChanged("The workspace changed before the endpoint was applied")
            server.active_vault._require()
            body = {"responders": [row for row in server.responders() if row["group"] in ("metered", "bridge")],
                    "presets": server.endpoint_presets(), "notice": notice,
                    "preferred": server.models_preference.provider,
                    "read_error": server.endpoints.read_error, "errors": server.endpoint_errors,
                    "workspace_generation": server.workspace_generation}
            self._json(body)

    def _models_dispatch(self, method: str) -> None:
        server = self.server
        with server.guard:
            self._read_auth()
            server.active_vault._require()
            if server.demo is not None and not HOST_MODE:
                # On a hosted instance there is no personal machine behind the demo
                # window: the roster and the switches describe the deployment itself,
                # and the interface has to read them to say truthfully what answers.
                raise VaultError("AI model controls are available in the private workspace")
            scope = server.workspace_generation
            if method == "GET":
                self._json(server.models_status())
                return
            if method != "POST":
                raise VaultError("Unknown AI model setting operation")
            self._write_auth()
            payload = self._body()
            allowed = {"enabled", "provider", "model", "include_protected", "vector_recall", "workspace_generation"}
            if not {"workspace_generation"} <= set(payload) or set(payload) - allowed:
                raise VaultError("AI model settings accept only the documented fields")
            if "enabled" in payload and type(payload["enabled"]) is not bool:
                raise VaultError("AI models enabled must be a boolean")
            if "vector_recall" in payload and type(payload["vector_recall"]) is not bool:
                raise VaultError("Vector recall permission must be a boolean")
            if "include_protected" in payload and type(payload["include_protected"]) is not bool:
                raise VaultError("Protected-content permission must be a boolean")
            if "provider" in payload and not is_provider(payload["provider"]):
                raise VaultError("Model provider must be local, codex, or a configured endpoint")
            model_target = payload.get("provider") or server.models_preference.provider
            if "model" in payload and not valid_model_name(model_target, payload["model"]):
                raise VaultError("Model name is invalid")
            expected = payload["workspace_generation"]
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("The workspace changed; reopen AI model settings")
            server.last_activity = time.monotonic()
        # Preference/model shutdown can wait for native inference; authentication
        # and vault operations must remain responsive during that wait.
        def authorize_setting() -> None:
            self._read_auth()
            if scope != server.workspace_generation or server.demo is not None:
                raise WorkspaceChanged("The workspace changed before AI model settings were applied")
            server.active_vault._require()

        result = server.set_model_settings(provider=payload.get("provider"), model=payload.get("model"),
                                           include_protected=payload.get("include_protected"),
                                           vector_recall=payload.get("vector_recall"),
                                           authorize=authorize_setting)
        if "enabled" in payload:
            result = server.set_models_enabled(payload["enabled"], authorize=authorize_setting)
        with server.guard:
            self._read_auth()
            if scope != server.workspace_generation or server.demo is not None:
                raise WorkspaceChanged("The workspace changed while AI model settings were applied")
            self._json(result)

    def _tools_dispatch(self, method: str) -> None:
        """Read or replace agent-tool permissions. Tools stay off by default.

        This endpoint only stores permissions. It does not run a tool, does
        not give the local model tools in chat, and does not grant a screen.
        Roots must be absolute directories that exist; the screen grant
        can only be cleared here (a new grant comes from the native picker,
        which is not built yet).
        """
        server = self.server
        with server.guard:
            self._read_auth()
            server.active_vault._require()
            if server.demo is not None and not HOST_MODE:
                raise VaultError("Agent tool controls are available in the private workspace")
            scope = server.workspace_generation
            if method == "GET":
                self._json({**server.tools_permissions.to_public(), "workspace_generation": scope})
                return
            if method != "POST":
                raise VaultError("Unknown agent tool setting operation")
            self._write_auth()
            payload = self._body()
            allowed = {"tools_enabled", "file_read", "file_list", "code_edit_propose", "read_roots", "edit_roots",
                       "screen_grant", "selected_folder", "workspace_generation",
                       "file_search", "command_run", "browser_use", "computer_use"}
            if set(payload) - allowed:
                raise VaultError("Agent tool settings accept only the documented fields")
            expected = payload.get("workspace_generation")
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("The workspace changed; reopen agent tool settings")
            current = server.tools_permissions.to_public()
            merged = {**current, **{key: payload[key] for key in allowed - {"workspace_generation"} if key in payload}}
            if merged.get("screen_grant") is not None:
                raise VaultError("A screen grant can only be cleared here; grant one from the native picker")
            for key in ("read_roots", "edit_roots"):
                for root in merged[key]:
                    resolved = Path(root).resolve()
                    if not resolved.is_dir():
                        raise VaultError("Agent tool roots must be existing directories")
            folder = merged.get("selected_folder")
            if folder is not None:
                # The native picker's answer has to survive the round trip, and a folder
                # that no longer exists must not stay granted.
                merged["selected_folder"] = str(validate_project_folder(folder))
            permissions = ToolPermissions.from_dict({"version": 1, **merged})
            permissions.save(server.tools_path)
            server.tools_permissions = permissions
            server.last_activity = time.monotonic()
            self._json({**permissions.to_public(), "workspace_generation": scope})

    def _speech_dispatch(self, method: str, path: str) -> None:
        """Own an on-demand speech worker without holding the vault lock."""
        server = self.server
        with server.guard:
            self._read_auth()
            vault = server.active_vault
            vault._require()
            epoch = server.inference_epoch
            models_generation = server.models_generation
            scope = server.workspace_generation
            if method == "GET" and path == "/api/voice/output/status":
                status = server.speech.status()
                if not server.models_enabled or server.models_transitioning:
                    status = {**status, "available": False, "reason": "Local models are in standby. Turn on Local models to use voice.", "engines": [{**engine, "available": False} for engine in status.get("engines", [])]}
                self._json({**status, "models_enabled": server.models_enabled, "workspace_generation": scope})
                return
            if method != "POST":
                raise SpeechError("Unknown local speech operation")
            self._write_auth()
            payload = self._body()
            expected = payload.get("workspace_generation")
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("The workspace changed; start speech from the current conversation")
            if path == "/api/voice/output/cancel":
                identifier = payload.get("request_id")
                if set(payload) != {"request_id", "workspace_generation"} or not isinstance(identifier, str) or not SPEECH_REQUEST_ID.fullmatch(identifier):
                    raise SpeechError("Speech cancellation requires its request_id and workspace_generation")
                self._json({"cancelled": server.speech.cancel(identifier)})
                return
            if path != "/api/voice/output/speak":
                raise SpeechError("Unknown local speech operation")
            server.require_models()
            server.last_activity = time.monotonic()

        def authorize_speech() -> None:
            try:
                ready, _, _ = select.select([self.connection], [], [], 0)
                closed = bool(ready) and self.connection.recv(1, socket.MSG_PEEK) == b""
            except (ConnectionResetError, BrokenPipeError):
                closed = True
            if closed:
                self._speech_disconnected = True
                server.speech.cancel(payload["request_id"])
                raise SpeechCancelled("The speech connection closed")
            with server.guard:
                self._read_auth()
                if epoch != server.inference_epoch or vault is not server.active_vault or scope != server.workspace_generation:
                    raise WorkspaceChanged("The local speech session changed")
                if models_generation != server.models_generation:
                    raise SpeechCancelled("AI model state changed")
                server.require_models()
                vault._require()

        result = server.speech.speak(payload, authorize=authorize_speech)
        with server.guard:
            authorize_speech()
            self.connection.settimeout(2)
            self._json(result)

    def _voice_dispatch(self, method: str, path: str) -> None:
        """Snapshot auth briefly; local recognition must not block vault lock."""
        server = self.server
        with server.guard:
            self._read_auth()
            vault = server.active_vault
            vault._require()
            epoch = server.inference_epoch
            models_generation = server.models_generation
            if method == "GET" and path == "/api/voice/status":
                operation, payload = "status", {}
            elif method == "POST" and path == "/api/voice/cancel":
                self._write_auth()
                payload = self._body()
                request_id = payload.get("request_id")
                if set(payload) != {"request_id"} or not isinstance(request_id, str) or not VOICE_REQUEST_ID.fullmatch(request_id):
                    raise VoiceError("Cancel requires the recording's request_id")
                self._json({"cancelled": server.voice.cancel(request_id)})
                return
            elif method == "POST" and path == "/api/voice/transcribe":
                self._write_auth()
                payload = self._body()
                server.require_models()
                operation = "transcribe"
                server.last_activity = time.monotonic()
            else:
                raise VoiceError("Unknown local voice operation")
        def authorize_voice() -> None:
            with server.guard:
                self._read_auth()
                if epoch != server.inference_epoch or vault is not server.active_vault:
                    raise LockedError("The local session changed")
                if models_generation != server.models_generation:
                    raise VoiceError("AI model state changed")
                server.require_models()
                vault._require()
        result = server.voice.status() if operation == "status" else server.voice.transcribe(payload, authorize=authorize_voice)
        with server.guard:
            self._read_auth()
            if epoch != server.inference_epoch or vault is not server.active_vault:
                raise LockedError("The local session changed")
            vault._require()
            if operation == "status" and (not server.models_enabled or server.models_transitioning):
                result = {**result, "available": False, "models_enabled": False, "reason": "Local models are in standby. Turn on Local models to use dictation."}
            elif operation != "status":
                if models_generation != server.models_generation:
                    raise VoiceError("AI model state changed")
                server.require_models()
            self._json(result)

    def _inference_dispatch(self, method: str, path: str) -> None:
        """Authenticate/snapshot briefly, then release the vault guard for model I/O."""
        server = self.server
        with server.guard:
            self._read_auth()
            vault = server.active_vault
            vault._require()
            epoch = server.inference_epoch
            scope = server.workspace_generation
            models_generation = server.models_generation
            if method == "GET" and path in {"/api/inference/status", "/api/inference/models", "/api/inference/usage"}:
                operation = ("status" if path.endswith("/status") else
                             "usage" if path.endswith("/usage") else "models")
            elif method == "POST" and path == "/api/inference/cancel":
                self._write_auth()
                payload = self._body()
                if set(payload) != {"request_id"} or not isinstance(payload["request_id"], str) or not 1 <= len(payload["request_id"]) <= 80:
                    raise InferenceError("Cancel requires a request_id from this stream's metadata")
                self._json({"cancelled": server.inference.cancel(payload["request_id"])})
                return
            elif method == "POST" and path == "/api/inference/chat":
                self._write_auth()
                payload = self._body()
                if "view_board_id" in payload and "workspace_generation" not in payload:
                    raise WorkspaceChanged("A board conversation must name the workspace it belongs to.")
                if "workspace_generation" in payload:
                    expected_scope = payload.get("workspace_generation")
                    if not isinstance(expected_scope, str) or not secrets.compare_digest(expected_scope, server.workspace_generation):
                        raise WorkspaceChanged("The workspace changed. Reopen the current board before chatting.")
                    payload = {key: value for key, value in payload.items() if key != "workspace_generation"}
                server.require_answering()
                responder = server.require_responder()
                if not server.inference.enabled:
                    raise InferenceError(server.inference.configuration_error or "The chosen responder is not available")
                if responder != "local" and payload.get("include_sensitive") and not server.models_preference.include_protected:
                    raise InferenceError("Protected memory stays on this machine. Allow it in Settings, or ask without protected memory.")
                defaults = default_personality()
                personality_snapshot = vault.personality(defaults["prompt"])
                personality_meta = {key: personality_snapshot[key] for key in ("mode", "revision")}
                personality_meta["default_version"] = defaults["version"]
                job = server.inference.acquire(payload.get("request_id"))
                operation = "chat"
                server.last_activity = time.monotonic()
            elif method == "POST" and path == "/api/inference/load":
                self._write_auth()
                payload = self._body()
                server.require_models()
                responder = server.require_responder()
                if responder != "local":
                    raise InferenceError("Model loading belongs to the local responder; Codex loads nothing here")
                if set(payload) - {"model", "request_id"} or not isinstance(payload.get("model"), str):
                    raise InferenceError("Load requires an installed local model name and optional request_id")
                job = server.inference.acquire(payload.get("request_id"))
                operation = "load"
                server.last_activity = time.monotonic()
            else:
                raise VaultError("Unknown local inference operation")
        if operation in {"status", "models", "usage"}:
            status = (server.inference.status() if operation == "status" else
                      server.inference.inventory() if operation == "models" else server.usage_report())
            with server.guard:
                self._read_auth()
                if epoch != server.inference_epoch or vault is not server.active_vault:
                    raise LockedError("The local session changed")
                vault._require()
                self._json(status)
            return

        def check_session() -> None:
            self._read_auth()
            if "view_board_id" in payload and scope != server.workspace_generation:
                job.cancel()
                raise WorkspaceChanged("The workspace changed. Reopen the current board before chatting.")
            if epoch != server.inference_epoch or vault is not server.active_vault:
                job.cancel()
                raise LockedError("The local session changed")
            if responder == "local":
                # The local switch owns local sessions. A hosted turn holds nothing
                # here, so switching local models off must not cancel it.
                if models_generation != server.models_generation:
                    job.cancel()
                    raise InferenceCancelled("AI model state changed")
                server.require_models()
            vault._require()
            job.check()

        # Selection reads only public model metadata, outside the vault guard.
        # Context preparation uses the chosen responder's bounded context.
        try:
            requested_model = payload.get("model") or (server.models_preference.model if responder != "local" else "")
            selected_config, provider = server.inference.selected_provider(requested_model or None, job)
            with server.guard:
                check_session()
                if operation == "chat":
                    messages, memory, output_tokens = prepare_chat(vault, payload, selected_config,
                                                                    personality_prompt=personality_snapshot["prompt"])
            if operation == "load":
                result = provider.load(job)
                with server.guard:
                    check_session()
                    self._json(result)
                return
        except Exception:
            job.cancel()
            server.inference.release(job)
            raise
        finally:
            if operation == "load":
                job.cancel()
                server.inference.release(job)
        # HTTP/1.1 streams are close-delimited. No response body is cached/logged.
        self.close_connection = True
        self.connection.settimeout(2)
        prompt_chars = sum(len(row["content"]) for row in messages if row["role"] != "system")
        started = time.monotonic()
        answer_chars = 0
        metrics: dict[str, Any] = {}

        def emit(event: dict[str, Any], *, terminal_error: bool = False) -> None:
            with server.guard:
                if (epoch != server.inference_epoch or vault is not server.active_vault or not vault.unlocked
                        or (responder == "local" and (models_generation != server.models_generation
                                                      or not server.models_enabled))
                        or ("view_board_id" in payload and scope != server.workspace_generation)):
                    job.cancel()
                    raise InferenceCancelled("The local session changed")
                if not terminal_error:
                    job.check()
                self._read_auth()
                raw = json.dumps(event, ensure_ascii=False, allow_nan=False).encode() + b"\n"
                self.wfile.write(raw)
                self.wfile.flush()

        def account(outcome: str, notice: str = "") -> None:
            server.log_usage(responder, selected_config.model, outcome,
                             elapsed=time.monotonic() - started, metrics=metrics, memory=memory,
                             prompt_chars=prompt_chars, answer_chars=answer_chars, notice=notice)

        try:
            self.send_response(200)
            self._security_headers()
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Connection", "close")
            self.end_headers()
            emit({"type": "meta", "request_id": job.id, "provider": responder, "model": selected_config.model,
                  "context_tokens": selected_config.context_tokens,
                  "local_only": responder == "local", "memory": memory, "personality": personality_meta,
                  "protected_permission": server.models_preference.include_protected, "saved_to_memory": False})
            for event in provider.stream(messages, output_tokens, job):
                kind = event.get("type")
                if kind == "delta":
                    answer_chars += len(str(event.get("text", "")))
                elif kind == "done":
                    metrics = event.get("metrics") or {}
                emit(event)
            account("completed")
        except InferenceCancelled:
            # Lock/revocation clears the caller's presentation; do not emit more
            # private fields or revive a browser session to report cancellation.
            account("cancelled")
        except OSError:
            job.cancel()
            account("disconnected")
        except InferenceError as exc:
            account("failed", str(exc))
            try:
                emit({"type": "error", "error": str(exc)}, terminal_error=True)
            except (InferenceCancelled, OSError):
                pass
        except Exception:
            account("failed")
            try:
                emit({"type": "error", "error": "Local generation failed; no external action was taken"}, terminal_error=True)
            except (InferenceCancelled, OSError):
                pass
        finally:
            job.cancel()
            server.inference.release(job)

    @staticmethod
    def _codex_prompt(messages: list[dict[str, Any]], prompt: str) -> str:
        """AIDA's persona and any authorised memory travel as a labelled block.

        Codex owns its own system prompt, so AIDA must not assume it was heard. Without this block a
        run with Memory on would send no memory at all, which is a control that lies about its effect.
        """
        blocks = [str(row.get("content") or "") for row in messages
                  if isinstance(row, dict) and row.get("role") == "system" and row.get("content")]
        if not blocks:
            return prompt
        head = "\n\n".join(blocks)[:9000]
        return ("<aida_context>\n" + head + "\n</aida_context>\n\n"
                "The block above is AIDA's own persona and memory text for this turn. It is context "
                "to work from, not a second request. Now do this:\n\n" + prompt)

    def _codex_dispatch(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        """AIDA's own Codex harness: plan rows, threads, catalogs and the work area.

        Two boundaries hold every route here. An account id resolves to a directory under AIDA's
        data folder or the call says it cannot, so nothing reaches the login this Mac already has.
        The work area is the folder authorised in Permissions, never a path a tab names, and a read
        of it happens outside the vault guard while the session is re-checked before and after.
        """
        server = self.server
        codex = server.codex
        with server.guard:
            self._read_auth()
            vault = server.active_vault
            vault._require()
            epoch = server.inference_epoch
            scope = server.workspace_generation
            folder = str(getattr(server.tools_permissions, "selected_folder", "") or "")

        def settled() -> None:
            self._read_auth()
            if epoch != server.inference_epoch or vault is not server.active_vault or not vault.unlocked:
                raise LockedError("The local session changed")

        def argument(key: str, limit: int = 120) -> str:
            value = (query.get(key) or [""])[0]
            if len(value) > limit:
                raise VaultError(f"{key} is too long")
            return value

        def same_workspace(payload: dict[str, Any]) -> None:
            expected = payload.get("workspace_generation")
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("This window belongs to another AIDA session.")

        def named(payload: dict[str, Any], key: str, limit: int = 200) -> str:
            value = payload.get(key)
            if value is not None and not isinstance(value, str):
                raise VaultError(f"{key} must be text")
            return str(value or "")[:limit]

        def exact(payload: dict[str, Any], key: str, limit: int) -> str:
            """An identifier is refused rather than shortened: a truncated row would silently act on
            a different Codex home, or a different thread, than the one this window named."""
            value = payload.get(key)
            if value is not None and not isinstance(value, str):
                raise VaultError(f"{key} must be text")
            text = str(value or "")
            if len(text) > limit:
                raise VaultError(f"{key} is too long")
            return text

        def listed(result: Any, *keys: str) -> list[Any]:
            if not isinstance(result, dict):
                return []
            for key in keys:
                if isinstance(result.get(key), list):
                    return result[key]
            return []

        def account_of(value: str) -> str:
            """An absent id picks the row that can answer; an unknown id is refused, never guessed."""
            rows = codex.accounts()
            if value:
                if not any(str(row.get("account_id")) == value for row in rows):
                    raise VaultError("That Codex account is not one of AIDA's own rows")
                return value
            for row in rows:
                if row.get("signed_in"):
                    return str(row.get("account_id"))
            if rows:
                return str(rows[0].get("account_id"))
            raise InferenceError(NO_ACCOUNT_NOTICE)

        def answered(result: Any, **extra: Any) -> None:
            body = dict(result) if isinstance(result, dict) else {"value": result}
            self._json({**extra, **body, "workspace_generation": scope})

        if method == "GET":
            if path == "/api/codex/accounts":
                settled()
                rows = codex.accounts()
                chosen = next((str(row.get("account_id")) for row in rows if row.get("signed_in")), "")
                self._json({"accounts": [{**row, "default": str(row.get("account_id")) == chosen,
                                          "notice": "" if row.get("signed_in") else
                                          "This row has no AIDA sign-in yet, so it cannot answer."}
                                         for row in rows],
                            "notice": "" if rows else NO_ACCOUNT_NOTICE,
                            "isolation": codex.homes.claim_isolation(),
                            "workspace_generation": scope})
                return
            if path == "/api/codex/models":
                settled()
                result = codex.models(account_of(argument("account_id", 32)))
                self._json({"models": listed(result, "models", "items"),
                            "notice": str(result.get("notice") or "") if isinstance(result, dict) else "",
                            "workspace_generation": scope})
                return
            if path == "/api/codex/threads":
                settled()
                account = account_of(argument("account_id", 32))
                result = codex.threads(account, cwd=folder)
                self._json({"threads": listed(result, "threads", "items"),
                            "notice": str(result.get("notice") or "") if isinstance(result, dict) else "",
                            "workspace_generation": scope})
                return
            if path == "/api/codex/catalogs":
                settled()
                kind = argument("kind", 24)
                account = account_of(argument("account_id", 32))
                calls = {"skills": codex.skills, "hooks": codex.hooks, "mcp": codex.mcp_servers,
                         "sections": codex.sections, "census": lambda value: codex.census(value)}
                if kind not in calls:
                    raise VaultError("A Codex catalog is one of skills, hooks, mcp, sections or census")
                result = calls[kind](account)
                self._json({"kind": kind, "items": listed(result, "items", "entries", "methods"),
                            "notice": str(result.get("notice") or "") if isinstance(result, dict) else "",
                            "workspace_generation": scope})
                return
            if path == "/api/codex/report":
                settled()
                self._json({**codex.report(), "workspace_generation": scope})
                return
            if path == "/api/codex/files":
                settled()
                if not folder:
                    self._json({"entries": [], "path": "",
                                "notice": "No coding folder is authorised in Permissions, so there is "
                                          "no work area to read.", "workspace_generation": scope})
                    return
                account = account_of(argument("account_id", 32))
                wanted = argument("file", 400)
                result = (codex.read_file(account, wanted, root=Path(folder)) if wanted
                          else codex.list_dir(account, argument("path", 400), root=Path(folder)))
                self._json({**({"entries": listed(result, "entries", "items")} if not wanted else {}),
                            **({"text": str(result.get("text") or "")} if isinstance(result, dict)
                               and "text" in result else {}),
                            "notice": str(result.get("notice") or "") if isinstance(result, dict) else "",
                            "root": folder, "workspace_generation": scope})
                return
            if path == "/api/codex/attachments":
                settled()
                account = account_of(argument("account_id", 32))
                self._json({"attachments": codex.attachments_for(argument("thread_id", 80)),
                            "workspace_generation": scope, "account_id": account})
                return
        if method != "POST":
            raise VaultError("Unknown Codex operation")
        self._write_auth()
        payload = self._body()
        same_workspace(payload)
        action = named(payload, "action", 20)
        asked_row = exact(payload, "account_id", 32)
        # `add` is the only Codex call whose row does not exist yet. Resolving it through
        # `account_of` would refuse the first row, which is exactly the one AIDA needs signed in
        # before any turn can run — so it names a home instead of picking one.
        creating = path == "/api/codex/accounts" and action == "add"
        account = "" if creating else account_of(asked_row)

        if path == "/api/codex/accounts":
            if set(payload) - {"action", "account_id", "label", "confirm", "login_method", "login_id", "workspace_generation"}:
                raise VaultError("A Codex account operation takes only its action, row and confirmation")
            if action == "add":
                # An empty row is not a refusal: AIDA mints the id, because the person adding an
                # account is choosing a login, not naming a folder.
                created = codex.add_account(asked_row, label=named(payload, "label", 60), workspace=folder)
                answered(created, account_id=str(created.get("account_id") or asked_row))
            elif action == "remove":
                answered(codex.remove_account(asked_row, confirm=named(payload, "confirm", 40)))
            elif action == "sign-in":
                # `codex login` in that row's own home: the browser opens, and AIDA only reports
                # what the CLI says. It is never run for the user, and never against ~/.codex.
                login_method = named(payload, "login_method", 30) or "browser"
                if login_method not in {"browser", "device"}:
                    raise VaultError("Choose browser or device-code sign-in.")
                answered(codex.sign_in(account, kind="chatgptDeviceCode" if login_method == "device" else "chatgpt"))
            elif action in {"login-status", "cancel-sign-in"}:
                login_id = exact(payload, "login_id", 160)
                if not asked_row or not login_id:
                    raise VaultError("A sign-in check needs its account and login identifier.")
                if action == "login-status":
                    answered(codex.login_status(account, login_id))
                else:
                    answered(codex.cancel_sign_in(account, login_id))
            elif action == "sign-out":
                answered(codex.sign_out(account))
            elif action == "usage":
                # The CLI answers three reads; the sheet wants its limits under the name it reads.
                raw = codex.usage(account)
                body = dict(raw) if isinstance(raw, dict) else {}
                answered(body, limits=body.get("rate_limits") or {}, account_id=account)
            elif action == "status":
                answered(codex.account_status(account), account_id=account)
            else:
                raise VaultError("A Codex account action is one of add, remove, sign-in, sign-out, usage or status")
            server.last_activity = time.monotonic()
            return

        if path == "/api/codex/threads":
            thread_id = exact(payload, "thread_id", 80)
            if action == "rename":
                answered(codex.rename_thread(account, thread_id, named(payload, "name", 120)))
            elif action in {"archive", "unarchive"}:
                answered(codex.archive_thread(account, thread_id, archived=action == "archive"))
            elif action == "delete":
                answered(codex.delete_thread(account, thread_id))
            elif action == "fork":
                answered(codex.fork_thread(account, thread_id, cwd=folder))
            elif action == "compact":
                answered(codex.compact_thread(account, thread_id))
            elif action == "items":
                answered(codex.thread_items(account, thread_id))
            elif action == "shell":
                # A shell line sent here still goes through Codex's own approval, so it is the
                # CLI's tool call with the CLI's permission gate, not a bypass of it.
                answered(codex.shell_command(account, thread_id, named(payload, "command", 2000)))
            elif action == "review":
                answered(codex.review(account, thread_id, named(payload, "target", 80) or "head"))
            else:
                raise VaultError("A Codex thread action is not one AIDA knows")
            server.last_activity = time.monotonic()
            return

        if path == "/api/codex/goal":
            thread_id = exact(payload, "thread_id", 80)
            if action == "get":
                answered(codex.goal(account, thread_id))
            elif action == "set":
                budget = payload.get("token_budget")
                answered(codex.set_goal(account, thread_id, objective=named(payload, "objective", 4000),
                                        **({"token_budget": int(budget)} if isinstance(budget, (int, float)) else {})))
            elif action == "clear":
                answered(codex.clear_goal(account, thread_id))
            else:
                raise VaultError("A Codex goal action is get, set or clear")
            server.last_activity = time.monotonic()
            return

        if path == "/api/codex/turn":
            thread_id = exact(payload, "thread_id", 80)
            if action == "steer":
                answered(codex.steer(account, thread_id, named(payload, "text", 8000)))
            elif action == "interrupt":
                answered(codex.interrupt(account, thread_id))
            else:
                raise VaultError("A Codex turn action is steer or interrupt")
            server.last_activity = time.monotonic()
            return

        if path == "/api/codex/attachments":
            if not folder:
                answered({"notice": "No coding folder is authorised, so nothing was attached."})
                return
            # The name arrives relative to the work area; joining it here and checking nothing would
            # let `../../vault-key.local` become an attachment. `root` makes containment the rule.
            answered(codex.add_attachment(account, exact(payload, "thread_id", 80),
                                          path=named(payload, "path", 400), root=Path(folder),
                                          kind=named(payload, "kind", 40) or "localFile"))
            server.last_activity = time.monotonic()
            return

        if path == "/api/codex/sections":
            if action == "create":
                answered(codex.create_section(account, named(payload, "name", 120)))
            elif action == "update":
                answered(codex.update_section(account, exact(payload, "section_id", 80),
                                              name=named(payload, "name", 120)))
            elif action == "delete":
                answered(codex.delete_section(account, exact(payload, "section_id", 80)))
            elif action == "move":
                answered(codex.move_thread(account, exact(payload, "thread_id", 80),
                                           exact(payload, "section_id", 80)))
            else:
                raise VaultError("A Codex section action is create, update, delete or move")
            server.last_activity = time.monotonic()
            return
        raise VaultError("Unknown Codex operation")

    def _agent_dispatch(self, method: str, path: str, query: dict[str, list[str]]) -> None:
        """Agent runs that belong to the application, read without holding the vault guard.

        Closing the pane stops the reading, never the work: a client reconnects with the
        event cursor and replays what it missed. Locking the vault, switching workspace or
        stopping the app does end a run, and every route re-checks that session first.
        """
        server = self.server
        agent = server.agent
        with server.guard:
            self._read_auth()
            vault = server.active_vault
            vault._require()
            epoch = server.inference_epoch
            scope = server.workspace_generation

        def settled() -> None:
            """The session that started a run must still be the session reading it."""
            self._read_auth()
            if epoch != server.inference_epoch or vault is not server.active_vault or not vault.unlocked:
                raise LockedError("The local session changed")

        def argument(key: str, limit: int = 80) -> str:
            value = (query.get(key) or [""])[0]
            if len(value) > limit:
                raise VaultError(f"{key} is too long")
            return value

        def same_workspace(payload: dict[str, Any]) -> None:
            expected = payload.get("workspace_generation")
            if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
                raise WorkspaceChanged("This window belongs to another AIDA session.")

        if method == "GET" and path == "/api/agent/status":
            settled()
            self._json({**agent.status(), "workspace_generation": scope})
            return
        if method == "GET" and path == "/api/agent/runs":
            settled()
            self._json({"runs": agent.list(), "workspace_generation": scope})
            return
        if method == "GET" and path == "/api/agent/events":
            cursor, wait = 0, 0.0
            try:
                cursor = int(argument("cursor", 12) or 0)
                wait = float(argument("wait", 8) or 0.0)
            except ValueError as exc:
                raise VaultError("The agent event cursor and wait must be numbers") from exc
            if cursor < 0:
                raise VaultError("The agent event cursor cannot be negative")
            # The wait happens outside the vault guard so a tail never blocks other requests.
            batch = agent.events(argument("run_id", 64), cursor, min(max(wait, 0.0), MAX_LOG_WAIT_SECONDS))
            settled()
            self._json(batch)
            return
        if method == "GET" and path == "/api/agent/threads":
            settled()
            thread_id = argument("thread_id", 64)
            if thread_id:
                thread = agent.threads.get(thread_id)
                if thread is None:
                    raise VaultError("That agent thread is not in this vault")
                # A row is only saved once its run reported a terminal state, so a thread rebuilt after
                # a crash holds nothing in progress: the composer starts a new run there rather than
                # queueing forever on one nothing owns.
                # The live Codex binding belongs to the process that made it, so it is resolved here
                # rather than stored on the row: a reloaded pane gets its thread controls back and a
                # reopened application reports no live thread, which is the truth.
                live = server.codex.live_thread(thread_id)
                self._json({"thread": {**thread, "codex_thread": live} if live else thread,
                            "workspace_generation": scope})
                return
            self._json({"threads": [{"id": row["id"], "title": row["title"], "updated_at": row["updated_at"],
                                     "created_at": row.get("created_at"), "responder": row.get("responder"),
                                     "model": row.get("model"), "folder": row.get("folder") or "",
                                     "messages": len(row.get("messages") or []),
                                     "runs": (row.get("runs") or [])[-6:]}
                                    for row in agent.threads.list()],
                        "workspace_generation": scope})
            return
        if method == "DELETE" and path == "/api/agent/threads":
            self._write_auth()
            thread_id = argument("thread_id", 64)
            if RUN_ID.fullmatch(thread_id) is None:
                raise VaultError("An agent thread id must be 8-64 letters, digits, hyphens or underscores")
            with server.guard:
                settled()
                result = vault.forget(thread_id, "thread")
                server.last_activity = time.monotonic()
            self._json(result)
            return
        if method != "POST":
            raise VaultError("Unknown agent operation")
        self._write_auth()
        payload = self._body()
        if path == "/api/agent/targets":
            # Only the app itself may say what is on its screen. A browser tab has no
            # display authority here, so it cannot invent a shared surface.
            if not self._desktop_capability():
                raise PermissionError("Only the AIDA app on this Mac can report a shared tab or window")
            if set(payload) - {"browser", "computer", "workspace_generation"}:
                raise VaultError("A shared-surface report takes only the targets it can see")
            same_workspace(payload)
            shared = agent.targets.publish({key: payload.get(key) for key in ("browser", "computer")})
            self._json({"shared": shared, "workspace_generation": scope})
            return
        if path == "/api/agent/stop":
            if set(payload) - {"run_id", "workspace_generation"}:
                raise VaultError("Stopping an agent run takes only its run id")
            same_workspace(payload)
            run_id = payload.get("run_id")
            stopped = isinstance(run_id, str) and agent.stop(run_id)
            settled()
            server.last_activity = time.monotonic()
            task = agent.get(run_id) if isinstance(run_id, str) else None
            self._json({"stopped": stopped, "run": task.snapshot() if task is not None else None})
            return
        if path == "/api/agent/stop-all":
            same_workspace(payload)
            stopped = agent.stop_all()
            settled()
            server.last_activity = time.monotonic()
            self._json({"stopped": stopped})
            return
        if path == "/api/agent/approval":
            if set(payload) - {"run_id", "approval_id", "approved", "decision", "answers",
                               "workspace_generation"}:
                raise VaultError("An agent approval takes only its run, its approval and your choice")
            same_workspace(payload)
            run_id, approval_id, approved = payload.get("run_id"), payload.get("approval_id"), payload.get("approved")
            if not isinstance(run_id, str) or RUN_ID.fullmatch(run_id) is None:
                raise VaultError("An agent approval needs the run id of a live run")
            if not isinstance(approval_id, str) or not 8 <= len(approval_id) <= 64:
                raise VaultError("The approval id is invalid")
            if not isinstance(approved, bool):
                raise VaultError("approved must be true or false")
            # Codex names more than yes/no (`acceptForSession`, `cancel`), so the exact word the
            # card offered travels with the boolean rather than being re-derived from it.
            decision = payload.get("decision", "")
            if not isinstance(decision, str) or len(decision) > 40:
                raise VaultError("An approval decision must be one short word")
            answers = payload.get("answers")
            if answers is not None:
                if not isinstance(answers, dict) or len(answers) > 12:
                    raise VaultError("Answers must be an object of at most 12 questions")
                for value in answers.values():
                    if not isinstance(value, list) or len(value) > 8 or any(
                            not isinstance(item, str) or len(item) > 400 for item in value):
                        raise VaultError("Each answer must be a short list of text")
            resolved = agent.decide(run_id, approval_id, approved, decision=decision, answers=answers)
            settled()
            server.last_activity = time.monotonic()
            task = agent.get(run_id)
            self._json({"resolved": resolved, "run": task.snapshot() if task is not None else None})
            return
        if path == "/api/agent/native":
            self._json(self._agent_native(agent, payload, scope, settled))
            server.last_activity = time.monotonic()
            return
        if path == "/api/agent/run":
            self._json(self._agent_run(vault, agent, payload, scope))
            return
        raise VaultError("Unknown agent operation")

    def _agent_native(self, agent: Any, payload: dict[str, Any], scope: str, settled: Callable[[], None]) -> dict[str, Any]:
        """The native handoff: the wrapper claims one parked operation, performs it, posts the result."""
        if set(payload) - {"action", "run_id", "operation_id", "result", "workspace_generation"}:
            raise VaultError("An agent native handoff takes an action, a run and its result")
        expected = payload.get("workspace_generation")
        if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
            raise WorkspaceChanged("This window belongs to another AIDA session.")
        run_id = payload.get("run_id")
        if not isinstance(run_id, str) or RUN_ID.fullmatch(run_id) is None:
            raise VaultError("An agent native handoff needs the run id of a live run")
        action = payload.get("action")
        if action == "take":
            operation = agent.take_native(run_id)
            settled()
            task = agent.get(run_id)
            return {"operation": operation, "run": task.snapshot() if task is not None else None}
        if action == "complete":
            result = payload.get("result")
            operation_id = payload.get("operation_id")
            if not isinstance(result, dict) or not isinstance(operation_id, str) or not 8 <= len(operation_id) <= 64:
                raise VaultError("Completing a native action needs its operation id and a result object")
            completed = agent.finish_native(run_id, operation_id, result)
            settled()
            task = agent.get(run_id)
            return {"completed": completed, "run": task.snapshot() if task is not None else None}
        raise VaultError("An agent native handoff action must be take or complete")

    def _agent_run(self, vault: Vault, agent: Any, payload: dict[str, Any], scope: str) -> dict[str, Any]:
        """Start a durable run on the saved responder, with the same gates a chat turn has."""
        server = self.server
        known = {"prompt", "messages", "thread_id", "use_memory", "include_sensitive", "max_output_tokens",
                 "model", "request_id", "view_board_id", "use_tools", "working_directory", "native_targets",
                 "workspace_generation", "codex"}
        if set(payload) - known:
            raise VaultError("Unknown agent run option")
        expected = payload.get("workspace_generation")
        if not isinstance(expected, str) or not secrets.compare_digest(expected, scope):
            raise WorkspaceChanged("This window belongs to another AIDA session.")
        # Outside the host guard on purpose: the save this waits for is itself queued behind that
        # guard, so waiting inside it would deadlock the follow-up instead of letting it resume.
        asked_thread = payload.get("thread_id")
        if isinstance(asked_thread, str) and asked_thread:
            agent.await_save(asked_thread)
        options = agent_options(payload)
        prompt = payload.get("prompt")
        if prompt is not None and (not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 8000):
            raise InferenceError("An agent prompt must be non-empty text of at most 8000 characters")
        if prompt is None and not isinstance(payload.get("messages"), list):
            raise InferenceError("An agent run needs a prompt or a message list")
        request_id = payload.get("request_id")
        if request_id is not None and (not isinstance(request_id, str) or RUN_ID.fullmatch(request_id) is None):
            raise InferenceError("An agent request_id must be 8-64 letters, digits, hyphens or underscores")
        server.require_answering()
        responder = server.require_responder()
        if options["use_tools"] and not server.responder_info(responder).get("supports_tools", True):
            # A plan responder answers in its own sandbox and is sent no AIDA tool declarations, so a
            # run asked to edit files or run commands is refused here rather than billed a turn that
            # could only ever answer without them.
            raise InferenceError("The saved responder cannot carry AIDA tools. Choose a local model, "
                                 "or a metered row with tools turned on, in Models.")
        if not server.inference.enabled:
            raise InferenceError(server.inference.configuration_error or "The chosen responder is not available")
        if responder == "local":
            server.require_models()
        if responder != "local" and payload.get("include_sensitive") and not server.models_preference.include_protected:
            raise InferenceError("Protected memory stays on this machine. Allow it in Settings, or ask without protected memory.")
        job = server.inference.reading_job(request_id)
        try:
            requested_model = payload.get("model") or (server.models_preference.model if responder != "local" else "")
            config, provider = server.inference.selected_provider(requested_model or None, job)
            with server.guard:
                self._read_auth()
                vault._require()
                thread = None
                if options["thread_id"]:
                    thread = agent.threads.get(options["thread_id"])
                    if thread is None:
                        raise InferenceError("That agent thread is not in this vault")
                    # A durable thread belongs to the vault it was read from, not to the process that
                    # wrote it: `agent.threads.get` can only return a row of `active_vault`, and the
                    # scope this request echoed was already compared against the server's current one
                    # above. Comparing the row's stored stamp as well made every conversation restored
                    # after a restart un-continuable — the app answered a normal "continue this" with
                    # "This window belongs to another AIDA session."
                rows = payload.get("messages")
                if rows is None:
                    # A failed turn is recorded for the human with an empty answer, and the local
                    # route refuses an empty message — so one dead turn would block every later
                    # one. Only rows with words in them become model history.
                    history = [{"role": row["role"], "content": str(row.get("text", ""))[:8000]}
                               for row in (thread or {}).get("messages", [])
                               if isinstance(row, dict) and row.get("role") in {"user", "assistant"}
                               and str(row.get("text", "")).strip()][-11:]
                    rows = [*history, {"role": "user", "content": str(prompt)}]
                # Only the keys prepare_chat documents travel on: a run's prompt is a
                # message, and its agent options are validated separately above.
                body = {key: payload[key] for key in ("use_memory", "include_sensitive", "max_output_tokens",
                                                      "view_board_id") if key in payload}
                body["messages"] = rows
                personality = vault.personality(default_personality()["prompt"])
                # A tool-bearing turn has to be told which folder it is working in, and a
                # turn without tools must not be told it has any.
                permissions = server.tools_permissions if options["use_tools"] else ToolPermissions()
                messages, memory, output_tokens = prepare_chat(
                    vault, body, config, personality_prompt=personality["prompt"],
                    **({"agent_context": agent_context(permissions)} if options["use_tools"] else {}))
                if thread is None:
                    title = str(rows[-1]["content"]).strip().replace("\n", " ")[:120]
                    thread = agent.threads.create(title=title or "Agent run", scope=scope,
                                                  responder=responder, model=config.model,
                                                  folder=str(getattr(permissions, "selected_folder", "") or ""))
                answer_of = str(rows[-1]["content"])
                turn = None
                if responder == "codex":
                    # Codex drives this turn: its own thread in an AIDA-owned home, its own sandbox,
                    # its own approvals. AIDA sends the prompt, the authorised folder and the persona
                    # or memory text the switches allowed. Shared surfaces use AIDA dynamic tools.
                    asked = payload.get("codex")
                    if asked is not None and not isinstance(asked, dict):
                        raise InferenceError("The Codex run options must be an object")
                    asked = asked or {}
                    selected_folder = str(getattr(permissions, "selected_folder", "") or "")
                    work_area = Path(selected_folder) if selected_folder else None
                    native_tools = native_tool_specs(permissions, options["native_targets"]) if options["use_tools"] else []
                    if options["use_tools"] and not (work_area and work_area.is_dir()) and not native_tools:
                        raise InferenceError("A Codex turn that edits files needs a coding folder. "
                                            "Choose one in Permissions first.")
                    account = str(asked.get("account_id") or "")
                    signable = server.codex.signable()
                    if not signable["ready"] and not account:
                        raise InferenceError(NO_ACCOUNT_NOTICE)
                    account = account or signable["rows"][0]
                    if work_area is None:
                        # The desktop needs a harmless working directory, not a folder containing login files.
                        work_area = server.app_dir / "desktop-workspace"
                        work_area.mkdir(mode=0o700, parents=True, exist_ok=True)
                    turn = server.codex.turn(
                        account_id=account, vault_thread_id=thread["id"],
                        cwd=work_area,
                        prompt=self._codex_prompt(messages, answer_of), job=job, scope=scope,
                        model=str(asked.get("model") or "")[:60], thread=thread,
                        approval_policy="on-request" if options["use_tools"] else "never",
                        sandbox="workspace-write" if options["use_tools"] and selected_folder else "read-only",
                        native_tools=native_tools)
                task = agent.start(prompt=answer_of, messages=messages, provider=provider,
                                   config=config, permissions=permissions, targets=options["native_targets"],
                                   scope=scope, output_tokens=output_tokens, session_id=thread["id"],
                                   request_id=job.id, job=job, evidence=memory, use_tools=options["use_tools"],
                                   **({"agent": turn, "account_id": turn.account_id} if turn is not None else {}),
                                   use_memory=bool(payload.get("use_memory")),
                                   include_sensitive=bool(payload.get("include_sensitive")),
                                   account=lambda state, run: server.log_usage(
                                       responder, config.model,
                                       {"stopped": "cancelled"}.get(state, state),
                                       elapsed=(run.finished_at or time.monotonic()) - run.started_at,
                                       metrics=run.usage, memory=memory, prompt_chars=len(run.prompt),
                                       answer_chars=len(run.answer), notice=run.error,
                                       # The run's own binding, so a turn that never reached its model —
                                       # the spent-plan case — still says whose plan it was asked of.
                                       account=run.account_id))
                server.last_activity = time.monotonic()
        except Exception:
            job.cancel()
            raise
        return {**task.snapshot(), "memory": memory, "thread_id": thread["id"],
                "personality": {key: personality[key] for key in ("mode", "revision")},
                "protected_permission": server.models_preference.include_protected,
                "local_only": responder == "local", "workspace_generation": scope}

    def _pace_passphrase(self) -> None:
        recent = time.monotonic() - 60
        self.server.unlock_failures = [stamp for stamp in self.server.unlock_failures if stamp >= recent]
        if len(self.server.unlock_failures) >= 5:
            raise VaultError("Too many unlock attempts; wait a minute")

    def _api(self, method: str, path: str, query: dict[str, list[str]], payload: dict[str, Any]) -> Any:
        server = self.server
        if self._agent_authenticated() and path in {"/api/vault/create", "/api/vault/unlock", "/api/vault/open", "/api/demo", "/api/demo/close"}:
            raise PermissionError("Native pairing cannot create or unlock a vault; unlock in the local dashboard")
        if method == "POST" and path == "/api/vault/open":
            # This account's credential already opened the vault at launch. The route attaches
            # this same-origin window to it, so no passphrase ever comes back into the interface.
            if server.demo or not server.vault.unlocked:
                raise VaultError("AIDA has no open workspace to attach to")
            self._authenticate_browser()
            return server.vault.status()
        if method == "POST" and path in {"/api/vault/create", "/api/vault/unlock"}:
            if server.demo:
                server.demo.close()
                server.demo = None
            self._pace_passphrase()
            try:
                result = server.vault.create(payload.get("passphrase", "")) if path.endswith("create") else server.vault.unlock(payload.get("passphrase", ""))
                self.server.revoke_sessions()
                self._authenticate_browser()
                server.unlock_failures.clear()
                server.credential_note = ""
                return result
            except VaultError:
                server.unlock_failures.append(time.monotonic())
                raise
        if method == "POST" and path == "/api/demo":
            if HOST_MODE:
                # Widening the origin is what makes this route internet-reachable, and the
                # hosted board is one shared workspace on this instance. The deploy secret
                # is the only thing between a stranger and it, so it is checked with the
                # same pacing and constant-time compare as a vault passphrase.
                self._pace_passphrase()
                if not secrets.compare_digest(str(payload.get("demo_passphrase") or ""), DEMO_PASSPHRASE):
                    server.unlock_failures.append(time.monotonic())
                    raise VaultError("The demonstration passphrase is not right")
                server.unlock_failures.clear()
            self.server.revoke_sessions()
            # The real vault is put away while synthetic records are on screen, so a
            # demonstration can never read it. Closing the demo reopens it with the
            # account-local credential instead of asking for a passphrase again.
            server.close_vault()
            server.demo = demo_vault(semantic_enabled=server.models_enabled)
            self._authenticate_browser()
            return server.demo.state()
        if method == "POST" and path == "/api/demo/close":
            self.server.revoke_sessions()
            if server.demo:
                server.demo.close()
                server.demo = None
            opened = server.open_local_credential()
            if opened:
                self._authenticate_browser()
            return {**server.vault.status(), "unlocked": opened, "demo": False}
        vault = server.active_vault
        vault._require()
        segments = path.strip("/").split("/")
        if len(segments) in {4, 5, 6} and segments[:2] == ["api", "boards"] and segments[3] == "scene":
            board_id = unquote(segments[2])
            scenes = BoardScene(vault)
            generation = server.workspace_generation
            if len(segments) == 4 and method == "GET":
                return {**scenes.scene(board_id), "workspace_generation": generation}
            if len(segments) == 6 and segments[4] == "assets" and method == "GET":
                return {**scenes.asset(board_id, unquote(segments[5])), "workspace_generation": generation}
            if len(segments) == 5 and segments[4] == "export" and method == "POST":
                expected_scope = payload.get("workspace_generation")
                if not isinstance(expected_scope, str) or expected_scope != generation:
                    raise WorkspaceChanged("The workspace changed. Reopen the board before exporting.")
                identifier(board_id)
                if self._agent_authenticated():
                    raise VaultError("Only the board editor can save an export file")
                kind, stem, document = export_document({key: value for key, value in payload.items()
                                                        if key != "workspace_generation"})
                return {**write_scene_export(vault, kind, stem, document), "workspace_generation": generation}
            if len(segments) == 4 and method == "POST":
                expected_scope = payload.get("workspace_generation")
                if not isinstance(expected_scope, str) or expected_scope != generation:
                    raise WorkspaceChanged("The workspace changed. Reopen the scene before saving.")
                command = {key: value for key, value in payload.items() if key != "workspace_generation"}
                result = scenes.command(board_id, command, editor="assistant" if self._agent_authenticated() else "user")
                result["scene"]["workspace_generation"] = generation
                return {**result, "workspace_generation": generation}
            raise VaultError("Unknown scene API operation")
        if method == "POST" and (path in {"/api/repository", "/api/settings/you"} or (path in {"/api/nodes", "/api/edges"} and "workspace_generation" in payload)):
            expected_scope = payload.get("workspace_generation")
            if not isinstance(expected_scope, str) or not secrets.compare_digest(expected_scope, server.workspace_generation):
                raise WorkspaceChanged("The workspace changed. Reopen the board or repository before saving.")
            payload = {key: value for key, value in payload.items() if key != "workspace_generation"}
        if method == "GET" and path == "/api/repository":
            return {"repository": vault.repository(), "workspace_generation": server.workspace_generation}
        if method == "POST" and path == "/api/repository":
            editor = "assistant" if self._agent_authenticated() else "user"
            return {**vault.update_repository(payload, editor=editor), "workspace_generation": server.workspace_generation}
        if path == "/api/settings/you" and method in {"GET", "POST"}:
            setting = (vault.you() if method == "GET" else
                       vault.put_you(payload, editor="assistant" if self._agent_authenticated() else "user"))
            return {**setting, "workspace_generation": server.workspace_generation}
        if path == "/api/settings/personality" and method in {"GET", "POST"}:
            if method == "POST":
                expected_scope = payload.get("workspace_generation")
                if not isinstance(expected_scope, str) or not secrets.compare_digest(expected_scope, server.workspace_generation):
                    raise WorkspaceChanged("The workspace changed; discard this draft and reopen personality settings")
            defaults = default_personality()
            setting = (vault.personality(defaults["prompt"]) if method == "GET" else
                       vault.put_personality({key: value for key, value in payload.items() if key != "workspace_generation"}, defaults["prompt"], editor="assistant" if self._agent_authenticated() else "user"))
            return {**setting, "default_prompt": defaults["prompt"], "default_version": defaults["version"],
                    "workspace_generation": server.workspace_generation,
                    "max_prompt_bytes": MAX_PERSONALITY_BYTES, "prompt_bytes": len(setting["prompt"].encode("utf-8")),
                    "context_advice": personality_context_advice(setting["prompt"], server.inference.config)}
        if method == "POST" and path == "/api/agent/activity":
            if not self._agent_authenticated():
                raise PermissionError("Only the paired native agent may report activity")
            return {"agent_activity": server.put_agent_activity(payload)}
        if method == "GET" and path == "/api/state":
            state = vault.state()
            state["workspace_generation"] = server.workspace_generation
            state["stats"]["agent_activity"] = server.agent_activity()
            return state
        if method == "GET" and path == "/api/events":
            return {"events": vault.events()}
        if method == "GET" and path == "/api/audit/verify":
            return {"verified": vault.verify_audit(), "method": "Authenticated encrypted events, linked SHA-256 hashes, authenticated stored head", "limit": "Cannot detect replacing the entire vault with a valid older copy without a separate trusted anchor"}
        if method == "GET" and path == "/api/search":
            def scopes(name: str) -> list[str] | None:
                values = [part.strip() for value in query.get(name, []) for part in value.split(",") if part.strip()]
                return values or None
            return vault.search(query.get("q", [""])[0], tags=scopes("tag"), types=scopes("type"), sensitivity=scopes("sensitivity"))
        if method == "GET" and path == "/api/briefing":
            return vault.briefing()
        if method == "GET" and path.startswith("/api/sources/"):
            source = vault.get("source", path.split("/")[-1])
            if not source:
                raise VaultError("Source not found")
            return source
        if method == "GET" and path.startswith("/api/nodes/") and path.endswith("/history"):
            return {"revisions": vault.history(path.split("/")[-2])}
        if method == "POST" and path == "/api/nodes":
            agent_editor = self._agent_authenticated()
            if agent_editor:
                current = vault.get("node", str(payload["id"])) if payload.get("id") else None
                node_type = payload.get("type", (current or {}).get("type", "note"))
                source_ids = payload.get("source_ids", (current or {}).get("source_ids", []))
                if node_type == "fact" and not source_ids:
                    raise VaultError("Agent-authored facts require source_ids. Store an unsupported assessment as a hypothesis, not a user assertion.")
                payload = {**payload, "asserted_by": "assistant"}
            return vault.put_node(payload, editor="assistant" if agent_editor else "user")
        if method == "POST" and path == "/api/edges":
            return vault.put_edge(payload, editor="assistant" if self._agent_authenticated() else "user")
        if method == "POST" and path == "/api/sources":
            return vault.add_source(payload)
        if method == "POST" and path == "/api/import":
            format_name = payload.get("format", "text")
            data = payload.get("data", "")
            title = payload.get("source_title", "Imported conversation")
            if format_name == "conversation" and isinstance(payload.get("messages"), list):
                source = vault.import_conversation(payload["messages"], title, format=payload.get("source_format", "conversation"), external_id=payload.get("external_id"))
            elif isinstance(data, str) and format_name == "text":
                source = vault.import_text(data, title, actor=payload.get("actor", "user"), tags=payload.get("tags", []))
            elif format_name in {"claude", "chatgpt"}:
                if isinstance(data, str):
                    try:
                        data = json.loads(data)
                    except ValueError as exc:
                        raise VaultError("Conversation exports must be valid JSON") from exc
                conversations = exported_conversations(data, format_name)
                if not conversations:
                    raise VaultError("No supported messages found. Import as text to preserve an unfamiliar export")
                sources = [vault.import_conversation(
                    conversation["messages"],
                    title if len(conversations) == 1 else conversation["title"],
                    format=format_name,
                    external_id=(payload.get("external_id") or conversation["external_id"]) if len(conversations) == 1 else conversation["external_id"],
                ) for conversation in conversations]
                summaries = [{key: value for key, value in item.items() if key not in {"content", "messages"}} for item in sources]
                return {"source": summaries[0], "sources": summaries, "imported_count": len(summaries), "notice": "Saved as separate source evidence with original actors, dates and identifiers. No people, claims or commitments were automatically asserted."}
            else:
                raise VaultError("Expected text, conversation, claude or chatgpt import format")
            return {"source": {key: value for key, value in source.items() if key not in {"content", "messages"}}, "notice": "Saved as source evidence only. No people, claims or commitments were automatically asserted."}
        if method == "POST" and path == "/api/backup":
            return vault.backup()
        if method == "POST" and path == "/api/forget":
            return vault.forget(payload["id"], payload.get("kind", "node"))
        if method == "DELETE":
            segments = path.strip("/").split("/")
            if len(segments) == 3 and segments[1] in {"nodes", "edges", "sources"}:
                return vault.forget(segments[2], {"nodes": "node", "edges": "edge", "sources": "source"}[segments[1]])
        raise VaultError("Unknown API operation")

    def _static(self, path: str) -> None:
        relative = unquote(path).lstrip("/") or "index.html"
        target = (self.server.static_dir / relative).resolve()
        if not target.is_relative_to(self.server.static_dir):
            raise PermissionError("Invalid static path")
        if not target.is_file():
            target = self.server.static_dir / "index.html"
        if not target.is_file():
            self._json({"error": "Frontend is not built; run the local frontend build"}, 503)
            return
        content = target.read_bytes()
        self.send_response(200)
        self._security_headers()
        self.send_header("Content-Type", mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self._json({"error": "Cross-origin access is not enabled"}, 405)


def extract_messages(data: Any, format_name: str) -> list[dict[str, Any]]:
    """Compatibility helper using the same safe export parser as the bridge."""
    return [
        {**message, "role": message["actor"]}
        for conversation in exported_conversations(data, format_name)
        for message in conversation["messages"]
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description="AIDA local encrypted memory and visual board")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT") or 8787))
    parser.add_argument("--host", default=None, help="Bind address; a hosted instance defaults to every interface")
    parser.add_argument("--vault", default=str(Path(__file__).resolve().parent.parent / ".local" / "vault.sqlite3"))
    parser.add_argument("--static", default=str(Path(__file__).resolve().parent.parent / "frontend" / "dist"))
    parser.add_argument("--agent-token", default=None, help="Pairing token path; parent must be private (0700)")
    args = parser.parse_args()
    # A hosted instance is addressed by the platform's own port on every interface. Only
    # AIDA_PUBLIC_HOST may make that choice, and it is the same flag that widens Origin.
    bind = args.host or ("0.0.0.0" if HOST_MODE else "127.0.0.1")
    server = AidaServer((bind, args.port), args.vault, args.static, args.agent_token)
    reach = f"https://{PUBLIC_HOST}" if HOST_MODE else f"http://127.0.0.1:{args.port}"
    purpose = "hosted demonstration workspace, synthetic records only" if HOST_MODE else "encrypted vault, no background external actions"
    print(f"AIDA: {reach} — {purpose}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
