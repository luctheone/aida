"""Explicit, bounded local expressive speech. A worker exits after each utterance."""
from __future__ import annotations

import base64
from io import BytesIO
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import threading
import time
from typing import Any, Callable
import unicodedata
import wave

MAX_TEXT = 1800
MAX_SECONDS = 90
MAX_WAV_BYTES = 44 + 44100 * 2 * MAX_SECONDS
DEADLINE = 150
REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{8,80}\Z")
MODEL_NAME = "Qwen3-TTS 1.7B VoiceDesign · 4-bit"
FAST_MODEL_NAME = "Supertonic3 · local CPU"
ENGINES = {"supertonic3", "qwen3"}
VOICE_INSTRUCTION = (
    "An adult female voice speaking natural American English, with a lower-mid "
    "register, clear diction and a relaxed conversational pace. Speak with warm "
    "confidence, dry amusement, affectionate teasing and a smile behind the "
    "words. Understated and conversational, with natural pauses."
)


class SpeechError(ValueError):
    pass


class SpeechCancelled(SpeechError):
    pass


def runtime_directory() -> Path:
    """Public local voice dependencies, independent of the app/signature/vault."""
    return Path.home() / "Library/Application Support/AIDA/voice-output"


def validate_speech(payload: dict[str, Any]) -> tuple[str, str]:
    if set(payload) - {"text", "request_id", "workspace_generation", "engine"} or not {"text", "request_id", "workspace_generation"} <= set(payload):
        raise SpeechError("Speech accepts text, request_id, workspace_generation and optional engine")
    if not isinstance(payload.get("engine", "supertonic3"), str) or payload.get("engine", "supertonic3") not in ENGINES:
        raise SpeechError("Choose an installed local speech engine")
    text, identifier = payload.get("text"), payload.get("request_id")
    if not isinstance(identifier, str) or not REQUEST_ID.fullmatch(identifier):
        raise SpeechError("Speech requires a valid request_id")
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
        raise SpeechError(f"Expressive speech accepts 1–{MAX_TEXT} characters")
    if any(unicodedata.category(char).startswith("C") and char not in "\n\t\r" for char in text):
        raise SpeechError("Speech text contains unsupported control characters")
    return text.strip(), identifier


def validate_wav(raw: bytes) -> tuple[bytes, float]:
    if not raw or len(raw) > MAX_WAV_BYTES:
        raise SpeechError("Expressive speech exceeded its audio limit")
    try:
        with wave.open(BytesIO(raw), "rb") as audio:
            frames = audio.getnframes()
            rate = audio.getframerate()
            if (audio.getnchannels(), audio.getsampwidth(), audio.getcomptype()) != (1, 2, "NONE") or rate not in {24000, 44100}:
                raise SpeechError("The speech worker returned an unsupported audio format")
            if not rate // 10 <= frames <= rate * MAX_SECONDS:
                raise SpeechError("The speech worker returned an invalid audio length")
            pcm = audio.readframes(frames)
            if len(pcm) != frames * 2:
                raise SpeechError("The speech worker returned incomplete audio")
    except (wave.Error, EOFError) as exc:
        raise SpeechError("The speech worker returned invalid audio") from exc
    # Keep only canonical PCM, never a helper-supplied file path/RIFF metadata.
    target = BytesIO()
    with wave.open(target, "wb") as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(rate)
        audio.writeframes(pcm)
    return target.getvalue(), frames / rate


class SpeechRuntime:
    def __init__(self, directory: Path | None = None, *, command: list[str] | None = None,
                 deadline: float = DEADLINE) -> None:
        self.directory = directory or runtime_directory()
        self.command = command
        self.deadline = min(DEADLINE, max(.1, deadline))
        self.guard = threading.RLock()
        self.process: subprocess.Popen[bytes] | None = None
        self.request_id: str | None = None
        self.cancelled = threading.Event()
        self.cancelled_ids: dict[str, float] = {}

    @property
    def installed(self) -> bool:
        return self.engine_available("supertonic3")

    def fast_python(self) -> Path:
        packaged = Path(__file__).resolve().parents[1] / "python/bin/python3.12"
        if packaged.is_file():
            return packaged
        # Development reuses the already installed, self-contained CPU runtime;
        # the fast model requires no additional Python environment or packages.
        return Path.home() / "Applications/AIDA.app/Contents/Resources/aida-runtime/python/bin/python3.12"

    def engine_available(self, engine: str) -> bool:
        if self.command is not None:
            return True
        root = self.directory
        if engine == "supertonic3":
            return (platform.system() == "Darwin" and (root / "fast/installation.json").is_file()
                    and os.access(self.fast_python(), os.X_OK)
                    and all((root / "fast/onnx" / name).is_file() for name in
                            ("duration_predictor.onnx", "text_encoder.onnx", "vector_estimator.onnx", "vocoder.onnx"))
                    and (root / "fast/voice_styles/F1.json").is_file())
        return (platform.system() == "Darwin" and platform.machine() == "arm64"
                and (root / "installation.json").is_file()
                and os.access(root / "python/bin/python3.12", os.X_OK)
                and (root / "model/model.safetensors").is_file()
                and (root / "model/speech_tokenizer/model.safetensors").is_file())

    def status(self) -> dict[str, Any]:
        with self.guard:
            process, busy = self.process, self.request_id is not None
        available = self.installed
        return {"available": available, "local_only": True,
                "engine": "supertonic3-onnx", "default_engine": "supertonic3", "model": FAST_MODEL_NAME,
                "voice": "Warm & lively", "max_text_chars": MAX_TEXT,
                "engines": [{"id": "supertonic3", "engine": "supertonic3-onnx", "available": available,
                             "label": "Warm & lively · fast", "model": FAST_MODEL_NAME, "sample_rate": 44100},
                            {"id": "qwen3", "engine": "qwen3-tts-mlx", "available": self.engine_available("qwen3"),
                             "label": "Warm & playful · slower", "model": MODEL_NAME, "sample_rate": 24000}],
                "max_audio_seconds": MAX_SECONDS, "busy": busy,
                "loaded": process is not None and process.poll() is None,
                "memory_policy": "Loaded per utterance; released on completion or Stop",
                **({} if available else {"reason": "The expressive voice runtime is not installed. Choose System voice or install it locally."})}

    def cancel(self, request_id: str | None = None) -> bool:
        with self.guard:
            if request_id is not None:
                self.cancelled_ids[request_id] = time.monotonic() + 180
                if len(self.cancelled_ids) > 128:
                    self.cancelled_ids.pop(next(iter(self.cancelled_ids)))
            if self.request_id is None or (request_id is not None and request_id != self.request_id):
                return False
            self.cancelled.set()
            if self.process is not None and self.process.poll() is None:
                try: self.process.terminate()
                except OSError: pass
            return True

    def speak(self, payload: dict[str, Any], *, authorize: Callable[[], None]) -> dict[str, Any]:
        text, identifier = validate_speech(payload)
        engine = payload.get("engine", "supertonic3")
        if not self.engine_available(engine):
            raise SpeechError("The selected local voice is unavailable. Choose another installed voice.")
        with self.guard:
            self.cancelled_ids = {key: expiry for key, expiry in self.cancelled_ids.items() if expiry > time.monotonic()}
            if identifier in self.cancelled_ids:
                raise SpeechCancelled("Speech was cancelled before it started")
            if self.request_id is not None:
                raise SpeechError("Another expressive utterance is running; stop it first")
            self.request_id = identifier
            self.cancelled.clear()
        began = time.monotonic()
        try:
            authorize()
            command = self.command or ([str(self.fast_python()), "-I", "-B",
                                       str(Path(__file__).with_name("fast_tts_worker.py")),
                                       "--model", str(self.directory / "fast")] if engine == "supertonic3" else
                                      [str(self.directory / "python/bin/python3.12"), "-I", "-B",
                                       str(Path(__file__).with_name("tts_worker.py")),
                                       "--model", str(self.directory / "model")])
            environment = {key: os.environ[key] for key in
                           ("HOME", "TMPDIR", "LANG", "LC_ALL", "__CF_USER_TEXT_ENCODING") if key in os.environ}
            environment.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                               HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                               DO_NOT_TRACK="1", TOKENIZERS_PARALLELISM="false")
            with self.guard:
                if self.cancelled.is_set():
                    raise SpeechCancelled("Speech was cancelled")
                self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                stderr=subprocess.DEVNULL, env=environment)
                process = self.process
            # Text travels over an owned pipe, not process arguments, environment,
            # temporary files, model logs or memory records.
            worker_input = json.dumps({"text": text, "instruction": VOICE_INSTRUCTION,
                                       "max_seconds": MAX_SECONDS, "max_tokens": 1125}, ensure_ascii=False).encode()
            pending_input: bytes | None = worker_input
            while True:
                if self.cancelled.is_set():
                    raise SpeechCancelled("Speech was cancelled")
                authorize()
                if time.monotonic() - began > self.deadline:
                    raise SpeechError("Expressive voice reached its time limit; try a shorter reply")
                try:
                    output, _ = process.communicate(input=pending_input, timeout=.2)
                    break
                except subprocess.TimeoutExpired:
                    pending_input = None
            if self.cancelled.is_set():
                raise SpeechCancelled("Speech was cancelled")
            authorize()
            if process.returncode:
                raise SpeechError("Expressive voice could not finish. Try a shorter reply or select System voice.")
            audio, duration = validate_wav(output)
            with wave.open(BytesIO(audio), "rb") as recording:
                rate = recording.getframerate()
            return {"request_id": identifier, "audio_base64": base64.b64encode(audio).decode(),
                    "mime_type": "audio/wav", "sample_rate": rate, "audio_seconds": duration,
                    "local_only": True, "saved_to_memory": False,
                    "engine": "supertonic3-onnx" if engine == "supertonic3" else "qwen3-tts-mlx"}
        finally:
            with self.guard:
                try:
                    if self.process is not None and self.process.poll() is None:
                        self.process.kill()
                        self.process.wait(timeout=3)
                finally:
                    if self.process is not None:
                        for pipe in (self.process.stdin, self.process.stdout, self.process.stderr):
                            if pipe is not None:
                                pipe.close()
                    self.process = None
                    self.request_id = None

