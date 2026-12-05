"""Local voice safety/transport checks using synthetic PCM and disposable vaults."""
from __future__ import annotations

import base64
from io import BytesIO
import hashlib
from http.cookiejar import CookieJar
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener
import wave

from backend.local_voice import VoiceCancelled, VoiceError, VoiceRuntime, validate_audio
from backend.server import AidaServer


def recording(seconds: float = .5, *, silent: bool = False, rate: int = 16000) -> dict:
    target = BytesIO()
    with wave.open(target, "wb") as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(rate)
        audio.writeframes(b"".join(struct.pack("<h", 0 if silent else int(2500 * math.sin(i * .1))) for i in range(int(rate * seconds))))
    return {"audio_base64": base64.b64encode(target.getvalue()).decode(), "request_id": "voice-fixture-123", "locale": "en-US"}


class VoiceValidationTests(unittest.TestCase):
    def test_accepts_bounded_pcm_and_canonicalizes_header(self):
        raw, identifier = validate_audio(recording())
        self.assertEqual(identifier, "voice-fixture-123")
        with wave.open(BytesIO(raw), "rb") as audio:
            self.assertEqual((audio.getnchannels(), audio.getframerate(), audio.getsampwidth(), audio.getnframes()), (1, 16000, 2, 8000))

    def test_rejects_paths_locale_override_malformed_and_long_audio(self):
        invalid = [{**recording(), "path": "/private/example"}, {**recording(), "locale": "auto"}, {**recording(), "request_id": "../private"}, {**recording(), "audio_base64": "%%%"}, recording(.1), recording(60.1), recording(.5, rate=8000)]
        for payload in invalid:
            with self.subTest(keys=list(payload)), self.assertRaises(VoiceError):
                validate_audio(payload)

    def test_silence_never_reaches_a_helper_or_creates_a_file(self):
        with self.assertRaisesRegex(VoiceError, "silent"):
            VoiceRuntime(helper=Path("/not-installed"), whisper=Path("/not-installed")).transcribe(recording(silent=True))

    def test_missing_helper_has_truthful_unavailable_status(self):
        runtime = VoiceRuntime(helper=Path("/not-installed"), whisper=Path("/not-installed"))
        self.assertFalse(runtime.status()["available"])
        self.assertTrue(runtime.status()["local_only"])

    def test_an_unreadable_public_model_does_not_break_vault_capability_status(self):
        with tempfile.TemporaryDirectory() as directory:
            binary=Path(directory)/"fake-cli";binary.write_text("fixture");binary.chmod(0o755)
            model=Path(directory)/"model.bin";model.write_bytes(b"fixture")
            runtime=VoiceRuntime(helper=Path("/not-installed"),whisper=binary,model=model)
            with patch("backend.local_voice.Path.open",side_effect=PermissionError("fixture")):
                self.assertFalse(runtime.whisper_available)
                self.assertFalse(runtime.status()["available"])

    def test_cancel_before_audio_decode_completes_prevents_a_future_spawn(self):
        runtime=VoiceRuntime(helper=Path("/not-installed"),whisper=Path("/not-installed"))
        runtime.cancel("voice-fixture-123")
        # installed is checked before reservation; a fake helper keeps this test
        # independent of real models and proves the cancellation tombstone.
        with tempfile.TemporaryDirectory() as directory:
            helper=Path(directory)/"must-not-run";helper.write_text("#!/bin/sh\nexit 99\n");helper.chmod(0o755)
            runtime.helper=helper
            with self.assertRaises(VoiceCancelled):runtime.transcribe(recording())


class VoiceProcessTests(unittest.TestCase):
    def helper(self, directory: str, body: str) -> tuple[VoiceRuntime, Path]:
        path = Path(directory) / "fake-speech"
        path.write_text(f"#!{sys.executable}\n" + body)
        path.chmod(0o755)
        return VoiceRuntime(helper=path, whisper=Path("/not-installed")), Path(directory)

    def test_helper_receives_private_wav_and_temporary_audio_is_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = str(Path(directory) / "temporary-path.txt")
            runtime, _ = self.helper(directory, f"import sys,json,os\nfrom pathlib import Path\np=Path(sys.argv[2])\nassert p.stat().st_mode & 0o777 == 0o600\nPath({marker!r}).write_text(str(p))\nprint(json.dumps({{'text':'A synthetic transcript','local_only':True}}))\n")
            response = runtime.transcribe(recording())
            self.assertEqual(response["text"], "A synthetic transcript")
            self.assertFalse(response["saved_to_memory"])
            self.assertFalse(Path(Path(marker).read_text()).exists())

    def test_cancel_only_matches_active_identifier_and_kills_helper(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime, _ = self.helper(directory, "import time\ntime.sleep(20)\n")
            outcome = []
            def recognize():
                try: runtime.transcribe(recording())
                except VoiceError as exc: outcome.append(exc)
            thread = threading.Thread(target=recognize); thread.start()
            deadline = time.monotonic()+3
            while runtime.process is None and time.monotonic()<deadline: time.sleep(.01)
            self.assertIsNotNone(runtime.process)
            self.assertFalse(runtime.cancel("another-recording"))
            self.assertTrue(runtime.cancel("voice-fixture-123"))
            thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertIsInstance(outcome[0], VoiceCancelled)
            self.assertIsNone(runtime.request_id)


class FakeVoice:
    installed = True
    def __init__(self): self.started=threading.Event(); self.finish=threading.Event(); self.cancelled=False; self.block=False
    def status(self): return {"available":True,"local_only":True}
    def cancel(self, identifier=None): self.cancelled=True; self.finish.set(); return True
    def transcribe(self, payload, authorize=None):
        if authorize: authorize()
        validate_audio(payload); self.started.set()
        if self.block: self.finish.wait(3)
        return {"text":"PRIVATE-FIXTURE-TRANSCRIPT","local_only":True,"saved_to_memory":False}


class VoiceHTTPTests(unittest.TestCase):
    def setUp(self):
        self.directory=tempfile.TemporaryDirectory(); data=Path(self.directory.name)
        self.server=AidaServer(("127.0.0.1",0),data/"vault.sqlite3",data, data/"agent.token")
        self.fake=FakeVoice(); self.server.voice=self.fake
        self.server.set_models_enabled(True)
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.base=f"http://127.0.0.1:{self.server.server_port}"
        self.opener=build_opener(ProxyHandler({}),HTTPCookieProcessor(CookieJar()))
        self.csrf=self.call("/api/status")["csrf"]
        self.call("/api/vault/create",{"passphrase":"disposable-voice-test-passphrase"})
        self.fake.finish.clear();self.fake.cancelled=False
    def tearDown(self):
        self.server.shutdown(); self.server.server_close();self.thread.join(2);self.directory.cleanup()
    def call(self, route, body=None, *, opener=None, csrf=True):
        headers={"Content-Type":"application/json"}
        if csrf and hasattr(self,"csrf"): headers["X-AIDA-CSRF"]=self.csrf
        request=Request(self.base+route,data=json.dumps(body).encode() if body is not None else None,headers=headers)
        with (opener or self.opener).open(request,timeout=5) as response:return json.loads(response.read())
    def test_auth_and_csrf_required_before_audio_is_processed(self):
        anonymous=build_opener(ProxyHandler({}))
        for route,body in [("/api/voice/status",None),("/api/voice/transcribe",recording())]:
            with self.assertRaises(HTTPError) as denied:self.call(route,body,opener=anonymous)
            self.assertEqual(denied.exception.code,403)
        with self.assertRaises(HTTPError) as denied:self.call("/api/voice/transcribe",recording(),csrf=False)
        self.assertEqual(denied.exception.code,403)
        self.assertFalse(self.fake.started.is_set())
    def test_transcript_is_read_only_and_not_saved_into_the_vault(self):
        vault=Path(self.directory.name)/"vault.sqlite3";before=hashlib.sha256(vault.read_bytes()).digest()
        self.assertTrue(self.call("/api/voice/status")["available"])
        self.assertEqual(self.call("/api/voice/transcribe",recording())["text"],"PRIVATE-FIXTURE-TRANSCRIPT")
        self.assertEqual(hashlib.sha256(vault.read_bytes()).digest(),before)
        self.assertEqual(self.call("/api/state")["nodes"],[])
    def test_lock_cancels_work_and_suppresses_a_late_transcript(self):
        self.fake.block=True;outcome=[]
        def recognize():
            try:outcome.append(self.call("/api/voice/transcribe",recording()))
            except HTTPError as exc:outcome.append(json.loads(exc.read()))
        worker=threading.Thread(target=recognize);worker.start();self.assertTrue(self.fake.started.wait(2))
        self.server.close_vault()
        worker.join(3)
        self.assertTrue(self.fake.cancelled)
        self.assertNotIn("PRIVATE-FIXTURE-TRANSCRIPT",json.dumps(outcome))


if __name__ == "__main__": unittest.main()
