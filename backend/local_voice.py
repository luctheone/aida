"""Bounded, explicitly requested on-device speech transcription. No microphone I/O."""
from __future__ import annotations

from array import array
import base64
import binascii
from io import BytesIO
import json
import hashlib
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Callable
import wave

MAX_SECONDS = 60
MAX_AUDIO_BYTES = 2_000_000
SAMPLE_RATE = 16_000
MAX_TEXT = 16_000
REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{8,80}\Z")
MODEL_SHA256 = "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002"


class VoiceError(ValueError):
    pass


class VoiceCancelled(VoiceError):
    pass


def validate_audio(payload: dict[str, Any]) -> tuple[bytes, str]:
    """Validate and canonicalize PCM; reject path/command/model overrides."""
    if set(payload) - {"audio_base64", "request_id", "locale"}:
        raise VoiceError("Voice accepts only audio_base64, request_id and locale")
    request_id = payload.get("request_id")
    if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
        raise VoiceError("Voice requires a valid request_id")
    if payload.get("locale", "en-US") != "en-US":
        raise VoiceError("This local voice adapter currently supports English (en-US)")
    encoded = payload.get("audio_base64")
    if not isinstance(encoded, str) or len(encoded) > (MAX_AUDIO_BYTES + 2) // 3 * 4:
        raise VoiceError("Audio exceeds the local 60-second recording limit")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise VoiceError("Audio must be a base64 PCM WAV recording") from exc
    if len(data) > MAX_AUDIO_BYTES:
        raise VoiceError("Audio exceeds the local recording size limit")
    try:
        with wave.open(BytesIO(data), "rb") as recording:
            frames = recording.getnframes()
            if (recording.getnchannels(), recording.getsampwidth(), recording.getframerate(), recording.getcomptype()) != (1, 2, SAMPLE_RATE, "NONE"):
                raise VoiceError("Record mono 16 kHz, 16-bit PCM WAV audio")
            if not SAMPLE_RATE // 4 <= frames <= SAMPLE_RATE * MAX_SECONDS:
                raise VoiceError("Record between 0.25 and 60 seconds of speech")
            pcm = recording.readframes(frames)
            if len(pcm) != frames * 2:
                raise VoiceError("The audio recording is incomplete")
    except (wave.Error, EOFError) as exc:
        raise VoiceError("Audio must be a complete PCM WAV recording") from exc
    samples = array("h", pcm)
    if sys.byteorder != "little":
        samples.byteswap()
    if max(map(abs, samples), default=0) < 32:
        raise VoiceError("The recording was silent. Check your microphone and try again")
    # Metadata and unrecognized RIFF chunks are discarded, not copied to disk.
    canonical = BytesIO()
    with wave.open(canonical, "wb") as recording:
        recording.setnchannels(1)
        recording.setsampwidth(2)
        recording.setframerate(SAMPLE_RATE)
        recording.writeframes(pcm)
    return canonical.getvalue(), request_id


def helper_path() -> Path:
    root = Path(__file__).resolve().parents[1]
    packaged = root / "desktop" / "aida-speech"
    development = root / "desktop" / "build" / "voice" / "aida-speech"
    return packaged if packaged.is_file() else development


def helper_environment() -> dict[str, str]:
    return {key: os.environ[key] for key in ("HOME", "TMPDIR", "LANG", "LC_ALL", "__CF_USER_TEXT_ENCODING") if key in os.environ}


class VoiceRuntime:
    def __init__(self, helper: Path | None = None, *, whisper: Path | None = None, model: Path | None = None) -> None:
        root = Path(__file__).resolve().parents[1]
        self.helper = helper or helper_path()
        bundled = root / "desktop/whisper/bin/whisper-cli"
        self.whisper = whisper or (bundled if bundled.is_file() else root / "desktop/build/voice/whisper/bin/whisper-cli")
        bundled_model = root / "models/voice/ggml-base.en.bin"
        self.model = model or (bundled_model if bundled_model.is_file() else root / ".local/models/voice/ggml-base.en.bin")
        self._model_stamp: tuple[int, int] | None = None
        self._model_valid = False
        self.guard = threading.RLock()
        self.process: subprocess.Popen[str] | None = None
        self.request_id: str | None = None
        self.cancelled = threading.Event()
        self.cancelled_ids: dict[str, float] = {}

    @property
    def installed(self) -> bool:
        return platform.system() == "Darwin" and (self.whisper_available or self.helper.is_file() and os.access(self.helper, os.X_OK))

    @property
    def whisper_available(self) -> bool:
        if not self.whisper.is_file() or not os.access(self.whisper, os.X_OK) or not self.model.is_file():
            return False
        try:
            metadata = self.model.stat()
            stamp = (metadata.st_mtime_ns, metadata.st_size)
            if stamp != self._model_stamp:
                digest = hashlib.sha256()
                with self.model.open("rb") as source:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        digest.update(chunk)
                self._model_valid = digest.hexdigest() == MODEL_SHA256
                self._model_stamp = stamp
            return self._model_valid
        except OSError:
            return False

    def status(self) -> dict[str, Any]:
        result: dict[str, Any] = {"available": False, "local_only": True, "engine": "macos-on-device", "locale": "en-US", "max_seconds": MAX_SECONDS, "max_audio_bytes": MAX_AUDIO_BYTES}
        if platform.system() == "Darwin" and self.whisper_available:
            return {**result, "available": True, "engine": "whisper.cpp", "model": "base.en", "device": "cpu", "on_device_supported": True, "permission": "microphone-on-user-gesture"}
        if not self.installed:
            return {**result, "reason": "The local macOS speech helper is not installed"}
        try:
            process = subprocess.run([str(self.helper), "--status"], capture_output=True, text=True, timeout=8, env=helper_environment(), check=False)
            metadata = json.loads(process.stdout)
            if process.returncode or metadata.get("local_only") is not True:
                raise VoiceError("Local speech status is unavailable")
            result.update({key: metadata[key] for key in ("available", "on_device_supported", "permission") if key in metadata})
            if not result["available"]:
                result["reason"] = "Enable on-device English Dictation and allow AIDA Speech Recognition in macOS settings"
        except (OSError, ValueError, subprocess.TimeoutExpired):
            result["reason"] = "Local speech status is unavailable"
        return result

    def cancel(self, request_id: str | None = None) -> bool:
        with self.guard:
            if request_id is not None:
                self.cancelled_ids[request_id] = time.monotonic()+120
                if len(self.cancelled_ids)>128:
                    self.cancelled_ids.pop(next(iter(self.cancelled_ids)))
            if self.request_id is None or (request_id is not None and request_id != self.request_id):
                return False
            self.cancelled.set()
            if self.process is not None and self.process.poll() is None:
                try:
                    self.process.terminate()
                except OSError:
                    pass
            return True

    def transcribe(self, payload: dict[str, Any], *, authorize: Callable[[], None] | None = None) -> dict[str, Any]:
        audio, request_id = validate_audio(payload)
        if not self.installed:
            raise VoiceError("The local macOS speech helper is unavailable")
        with self.guard:
            self.cancelled_ids = {identifier: expiry for identifier, expiry in self.cancelled_ids.items() if expiry>time.monotonic()}
            if request_id in self.cancelled_ids:
                raise VoiceCancelled("Local transcription was cancelled")
            if self.request_id is not None:
                raise VoiceError("Another local transcription is already running")
            self.request_id = request_id
            self.cancelled.clear()
        temporary: str | None = None
        try:
            if authorize is not None:
                authorize()
            descriptor, temporary = tempfile.mkstemp(prefix="aida-voice-", suffix=".wav")
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "wb") as output:
                output.write(audio)
            with self.guard:
                if self.cancelled.is_set():
                    raise VoiceCancelled("Local transcription was cancelled")
                whisper = self.whisper_available
                # CPU keeps voice independent of a shared, memory-constrained
                # GPU running Ollama/the orb. It is a 148 MB English model.
                command = ([str(self.whisper), "-m", str(self.model), "-f", temporary, "-l", "en", "-nt", "-np", "-sns", "-nf", "-ng", "-t", "4", "-bs", "1", "-bo", "1"] if whisper else [str(self.helper), "--transcribe", temporary])
                environment = helper_environment()
                self.process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=environment)
                process = self.process
            try:
                stdout, _ = process.communicate(timeout=60)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
                raise VoiceError("Local transcription reached its time limit")
            if self.cancelled.is_set():
                raise VoiceCancelled("Local transcription was cancelled")
            if len(stdout) > 64_000:
                raise VoiceError("Local transcription exceeded its response limit")
            try:
                response = {"text": stdout.strip(), "local_only": True} if whisper else json.loads(stdout)
            except ValueError as exc:
                raise VoiceError("Local speech recognition did not return a valid result") from exc
            if process.returncode or response.get("local_only") is not True:
                error = response.get("error")
                raise VoiceError(error if isinstance(error, str) and len(error) < 300 else "Local speech recognition could not complete")
            text = response.get("text")
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
                raise VoiceError("No speech was recognized. Try recording again")
            return {"text": text.strip(), "request_id": request_id, "local_only": True, "saved_to_memory": False}
        finally:
            with self.guard:
                if self.process is not None and self.process.poll() is None:
                    self.process.kill()
                    self.process.wait(timeout=2)
                self.process = None
                self.request_id = None
            try:
                if temporary is not None:
                    os.unlink(temporary)
            except FileNotFoundError:
                pass
