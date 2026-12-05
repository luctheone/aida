"""Speech worker boundaries and HTTP scope using synthetic audio/private fixtures."""
from __future__ import annotations

import base64
import hashlib
from http.cookiejar import CookieJar
import http.client
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, ProxyHandler, Request
import wave

from backend.local_tts import SpeechCancelled, SpeechError, SpeechRuntime, validate_speech, validate_wav
from backend.fast_tts_worker import checked_duration
from backend.server import AidaServer


def wav(rate: int = 24000) -> bytes:
    target = BytesIO()
    with wave.open(target, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(rate)
        audio.writeframes(b'\x10\x01' * (rate // 2))
    return target.getvalue()


def payload(text='A fictional local reply.') -> dict:
    return {'text': text, 'request_id': 'speech-fixture-123', 'workspace_generation': 'fixture-scope'}


class SpeechWorkerTests(unittest.TestCase):
    def worker(self, directory: str, body: str, **kwargs) -> SpeechRuntime:
        path = Path(directory) / 'worker.py'
        path.write_text(body)
        return SpeechRuntime(command=[sys.executable, '-I', '-B', str(path)], **kwargs)

    def test_text_and_worker_audio_are_strictly_bounded(self):
        self.assertEqual(validate_speech(payload())[0], 'A fictional local reply.')
        for invalid in ({**payload(), 'path': '/private/file'}, payload(' '), payload('x' * 1801),
                        payload('x\x00'), {**payload(), 'request_id': '../private'},
                        {**payload(), 'engine': 'https://remote-voice'}, {**payload(), 'engine': []}):
            with self.subTest(invalid=list(invalid)), self.assertRaises(SpeechError):
                validate_speech(invalid)
        raw, seconds = validate_wav(wav())
        self.assertEqual(seconds, .5)
        self.assertEqual(raw, wav())
        self.assertEqual(validate_wav(wav(44100)), (wav(44100), .5))
        for invalid in (b'', b'not WAV', wav()[:-1]):
            with self.assertRaises(SpeechError): validate_wav(invalid)

    def test_fast_duration_is_bounded_before_audio_allocation(self):
        self.assertEqual(checked_duration(90), 90)
        self.assertAlmostEqual(checked_duration(2, 3), 5.3)
        for seconds, used in ((float('nan'), 0), (float('inf'), 0), (-1, 0), (0, 0),
                              (90.01, 0), (1, 89), (1, float('nan')), (1, -1)):
            with self.subTest(seconds=seconds, used=used), self.assertRaises(ValueError):
                checked_duration(seconds, used)

    def test_worker_receives_text_over_stdin_and_no_arbitrary_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            body = "import sys,json,os,base64\np=json.load(sys.stdin)\nassert p['text']=='A fictional local reply.'\nassert len(sys.argv)==1\nassert 'PYTHONPATH' not in os.environ\nassert os.environ['HF_HUB_OFFLINE']=='1'\nsys.stdout.buffer.write(base64.b64decode(" + repr(base64.b64encode(wav()).decode()) + "))\n"
            runtime = self.worker(directory, body)
            result = runtime.speak(payload(), authorize=lambda: None)
            self.assertEqual(base64.b64decode(result['audio_base64']), wav())
            self.assertFalse(result['saved_to_memory'])
            self.assertIsNone(runtime.process)
            self.assertFalse(runtime.status()['loaded'])

    def test_explicit_engine_selection_preserves_qwen_and_default_is_fast(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.worker(directory, "import sys,base64\nsys.stdin.read()\nsys.stdout.buffer.write(base64.b64decode(" + repr(base64.b64encode(wav()).decode()) + "))\n")
            self.assertEqual(runtime.speak(payload(), authorize=lambda: None)['engine'], 'supertonic3-onnx')
            self.assertEqual(runtime.speak({**payload(), 'engine': 'qwen3'}, authorize=lambda: None)['engine'], 'qwen3-tts-mlx')
            status = runtime.status()
            self.assertEqual(status['default_engine'], 'supertonic3')
            self.assertEqual({item['id'] for item in status['engines']}, {'supertonic3', 'qwen3'})

    def test_early_stop_tombstone_prevents_worker_start(self):
        runtime = SpeechRuntime(command=['must-not-run'])
        self.assertFalse(runtime.cancel('speech-fixture-123'))
        with self.assertRaises(SpeechCancelled): runtime.speak(payload(), authorize=lambda: None)
        self.assertIsNone(runtime.process)

    def test_stop_only_cancels_matching_utterance_and_releases_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.worker(directory, 'import time\ntime.sleep(20)\n')
            failures = []
            def run():
                try: runtime.speak(payload(), authorize=lambda: None)
                except SpeechError as error: failures.append(error)
            thread = threading.Thread(target=run); thread.start()
            deadline = time.monotonic() + 3
            while runtime.process is None and time.monotonic() < deadline: time.sleep(.01)
            self.assertIsNotNone(runtime.process)
            self.assertFalse(runtime.cancel('another-utterance'))
            self.assertTrue(runtime.cancel('speech-fixture-123'))
            thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertIsInstance(failures[0], SpeechCancelled)
            self.assertIsNone(runtime.request_id)
            self.assertIsNone(runtime.process)

    def test_deadline_kills_worker_instead_of_leaving_model_resident(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.worker(directory, 'import time\ntime.sleep(20)\n', deadline=.3)
            with self.assertRaisesRegex(SpeechError, 'time limit'):
                runtime.speak(payload(), authorize=lambda: None)
            self.assertIsNone(runtime.process)
            self.assertIsNone(runtime.request_id)


class FakeSpeech:
    def __init__(self):
        self.started = threading.Event(); self.finish = threading.Event()
        self.cancelled = False; self.block = False
    def status(self): return {'available': True, 'local_only': True, 'loaded': False}
    def cancel(self, identifier=None): self.cancelled = True; self.finish.set(); return True
    def speak(self, data, authorize):
        validate_speech(data); authorize(); self.started.set()
        if self.block: self.finish.wait(3)
        authorize()
        return {'audio_base64': 'PRIVATE_AUDIO_SENTINEL', 'local_only': True, 'saved_to_memory': False}


class SpeechHTTPTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(); data = Path(self.directory.name)
        self.server = AidaServer(('127.0.0.1', 0), data/'vault.sqlite3', data, data/'agent.token')
        self.fake = FakeSpeech(); self.server.speech = self.fake
        self.server.set_models_enabled(True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'
        self.cookies = CookieJar()
        self.opener = build_opener(ProxyHandler({}), HTTPCookieProcessor(self.cookies))
        self.csrf = self.call('/api/status')['csrf']
        self.call('/api/vault/create', {'passphrase': 'disposable-tts-test-passphrase'})
        self.scope = self.call('/api/status')['workspace_generation']
        self.fake.cancelled = False; self.fake.finish.clear()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(2); self.directory.cleanup()

    def call(self, route, body=None, *, opener=None, csrf=True):
        headers = {'Content-Type': 'application/json'}
        if csrf and hasattr(self, 'csrf'): headers['X-AIDA-CSRF'] = self.csrf
        request = Request(self.base+route, data=json.dumps(body).encode() if body is not None else None, headers=headers)
        with (opener or self.opener).open(request, timeout=5) as response: return json.loads(response.read())

    def speech_payload(self): return {**payload(), 'workspace_generation': self.scope}

    def test_auth_csrf_and_workspace_are_checked_before_worker(self):
        anonymous = build_opener(ProxyHandler({}))
        for route, body in [('/api/voice/output/status', None), ('/api/voice/output/speak', self.speech_payload())]:
            with self.assertRaises(HTTPError) as denied: self.call(route, body, opener=anonymous)
            self.assertEqual(denied.exception.code, 403)
        with self.assertRaises(HTTPError) as denied: self.call('/api/voice/output/speak', self.speech_payload(), csrf=False)
        self.assertEqual(denied.exception.code, 403)
        with self.assertRaises(HTTPError) as denied: self.call('/api/voice/output/speak', payload())
        self.assertEqual(denied.exception.code, 409)
        self.assertFalse(self.fake.started.is_set())

    def test_speech_does_not_persist_text_or_audio(self):
        vault = Path(self.directory.name)/'vault.sqlite3'; before = hashlib.sha256(vault.read_bytes()).digest()
        self.assertEqual(self.call('/api/voice/output/status')['workspace_generation'], self.scope)
        self.assertEqual(self.call('/api/voice/output/speak', self.speech_payload())['audio_base64'], 'PRIVATE_AUDIO_SENTINEL')
        self.assertEqual(hashlib.sha256(vault.read_bytes()).digest(), before)
        self.assertEqual(self.call('/api/state')['nodes'], [])

    def test_same_cookie_scope_switch_rejects_old_reply(self):
        self.call('/api/demo', {})
        with self.assertRaises(HTTPError) as denied: self.call('/api/voice/output/speak', self.speech_payload())
        self.assertEqual(denied.exception.code, 409)
        self.assertFalse(self.fake.started.is_set())

    def test_lock_cancels_and_suppresses_late_audio(self):
        self.fake.block = True; results = []
        def speak():
            try: results.append(self.call('/api/voice/output/speak', self.speech_payload()))
            except HTTPError as error: results.append(json.loads(error.read()))
        thread = threading.Thread(target=speak); thread.start()
        self.assertTrue(self.fake.started.wait(2))
        self.server.close_vault()
        thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertTrue(self.fake.cancelled)
        self.assertNotIn('PRIVATE_AUDIO_SENTINEL', json.dumps(results))

    def test_disconnected_client_releases_the_owned_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            helper = Path(directory)/'blocked.py'; helper.write_text('import time\ntime.sleep(20)\n')
            runtime = SpeechRuntime(command=[sys.executable, '-I', '-B', str(helper)])
            self.server.speech = runtime
            client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
            headers = {'Content-Type': 'application/json', 'X-AIDA-CSRF': self.csrf,
                       'Cookie': '; '.join(f'{cookie.name}={cookie.value}' for cookie in self.cookies)}
            client.request('POST', '/api/voice/output/speak', json.dumps(self.speech_payload()), headers)
            deadline = time.monotonic()+3
            while runtime.process is None and time.monotonic()<deadline: time.sleep(.01)
            self.assertIsNotNone(runtime.process)
            client.close()
            deadline = time.monotonic()+3
            while runtime.request_id is not None and time.monotonic()<deadline: time.sleep(.01)
            self.assertIsNone(runtime.request_id)
            self.assertIsNone(runtime.process)


if __name__ == '__main__': unittest.main()
