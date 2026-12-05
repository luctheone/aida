"""Public application model preference; never contains vault or prompt content."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
import stat
import uuid

PROVIDERS = ("local", "codex", "gemini")
# A metered endpoint is chosen by id, so the saved responder can name any of them.
ENDPOINT_PROVIDER = re.compile(r"[a-z]{1,32}\Z")
ENDPOINT_PREFIX = re.compile(r"endpoint:[a-z0-9][a-z0-9._-]{0,31}\Z")
MODEL_NAME = re.compile(r"[A-Za-z0-9._:-]{0,80}\Z")
# Vendor catalog ids such as "anthropic/claude-4.5-sonnet" contain a slash, which a
# local Ollama tag or a Codex slug never does. The slash is only admitted alongside an
# endpoint responder, and this string is never used as a path.
ENDPOINT_MODEL_NAME = re.compile(r"[A-Za-z0-9._:/-]{0,120}\Z")


def is_provider(value: object) -> bool:
    if not isinstance(value, str):
        return False
    return value in PROVIDERS or bool(ENDPOINT_PREFIX.match(value))


def valid_model_name(provider: object, model: object) -> bool:
    if not isinstance(model, str):
        return False
    pattern = ENDPOINT_MODEL_NAME if isinstance(provider, str) and provider.startswith("endpoint:") else MODEL_NAME
    return bool(pattern.match(model))


class ModelPreference:
    """Which responder answers AIDA chat, plus two durable privacy gates.

    `provider` is honoured exactly as chosen: there is no automatic routing
    between the local model and Codex in either direction. `model` is the
    responder's own model slug, or empty for that responder's default.
    `include_protected` is the durable settings gate that decides whether
    sensitive/restricted vault text may be sent to a hosted provider at all.
    It starts open; keeping protected material local is an explicit choice.
    `vector_recall` is independent of `enabled`: it runs the on-device embedding
    worker for search ranking after the local chat models have been switched off,
    so a hosted responder can use vector recall without loading a chat model.
    """

    def __init__(self, path: Path) -> None:
        self.path = path
        self.enabled = False
        self.provider = "local"
        self.model = ""
        self.vector_recall = False
        # Hosted access to protected memory is a control the user holds, not an
        # always-off safeguard: a missing preference reads as permitted. An explicitly
        # stored false wins, and an unreadable preference narrows the scope instead.
        self.include_protected = True
        self.read_error = False
        try:
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except FileNotFoundError:
            return
        except OSError:
            self.read_error, self.include_protected = True, False
            return
        try:
            with os.fdopen(descriptor, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or info.st_size > 4096:
                    raise ValueError("Invalid preference file")
                value = json.loads(source.read(4097))
            if not isinstance(value, dict) or type(value.get("version")) is not int or type(value.get("enabled")) is not bool:
                raise ValueError("Invalid preference")
            if value["version"] == 1:
                if set(value) != {"version", "enabled"}:
                    raise ValueError("Invalid preference")
            elif value["version"] == 2:
                if set(value) != {"version", "enabled", "provider", "include_protected"}:
                    raise ValueError("Invalid preference")
                if value.get("provider") not in PROVIDERS or type(value.get("include_protected")) is not bool:
                    raise ValueError("Invalid preference")
                self.provider = value["provider"]
                self.include_protected = value["include_protected"]
            elif value["version"] in (3, 4, 5):
                expected = {"version", "enabled", "provider", "model", "include_protected"}
                if value["version"] >= 4:
                    expected.add("vector_recall")
                if set(value) != expected:
                    raise ValueError("Invalid preference")
                # Version 5 widened the saved responder to any metered endpoint.
                saved_provider = value.get("provider")
                if not (is_provider(saved_provider) if value["version"] == 5 else saved_provider in PROVIDERS):
                    raise ValueError("Invalid preference")
                if type(value.get("include_protected")) is not bool:
                    raise ValueError("Invalid preference")
                if not valid_model_name(saved_provider, value.get("model")):
                    raise ValueError("Invalid preference")
                if value["version"] >= 4 and type(value.get("vector_recall")) is not bool:
                    raise ValueError("Invalid preference")
                self.provider = saved_provider
                self.model = value["model"]
                self.include_protected = value["include_protected"]
                self.vector_recall = bool(value.get("vector_recall", False))
            else:
                raise ValueError("Invalid preference")
            self.enabled = value["enabled"]
        except (OSError, ValueError, TypeError):
            # Never widen scope on a preference that could not be read.
            self.read_error, self.include_protected = True, False

    def snapshot(self) -> dict[str, object]:
        return {"enabled": self.enabled, "provider": self.provider, "model": self.model,
                "include_protected": self.include_protected, "vector_recall": self.vector_recall}

    def save(self, enabled: bool | None = None, provider: str | None = None,
             include_protected: bool | None = None, model: str | None = None,
             vector_recall: bool | None = None) -> None:
        if enabled is not None and type(enabled) is not bool:
            raise ValueError("AI models enabled must be a boolean")
        if provider is not None and not is_provider(provider):
            raise ValueError("Model provider must be local, codex, or a configured endpoint")
        if model is not None and not valid_model_name(provider if provider is not None else self.provider, model):
            raise ValueError("Model name is invalid")
        if include_protected is not None and type(include_protected) is not bool:
            raise ValueError("Protected-content permission must be a boolean")
        if vector_recall is not None and type(vector_recall) is not bool:
            raise ValueError("Vector recall permission must be a boolean")
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        parent = self.path.parent.stat()
        if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) & 0o077:
            raise ValueError("Model preference directory must be owned by you and mode 0700")
        if self.path.is_symlink():
            raise ValueError("Model preference must not be a symbolic link")
        payload = {"version": 5, "enabled": self.enabled if enabled is None else enabled,
                   "provider": self.provider if provider is None else provider,
                   "model": self.model if model is None else model,
                   "include_protected": self.include_protected if include_protected is None else include_protected,
                   "vector_recall": self.vector_recall if vector_recall is None else vector_recall}
        temporary = self.path.with_name(self.path.name + "." + uuid.uuid4().hex + ".tmp")
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w") as target:
                json.dump(payload, target)
                target.write("\n")
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary, self.path)
        finally:
            temporary.unlink(missing_ok=True)
        self.enabled, self.provider, self.model = (
            payload["enabled"], payload["provider"], payload["model"])
        self.include_protected, self.read_error = payload["include_protected"], False
        self.vector_recall = payload["vector_recall"]
