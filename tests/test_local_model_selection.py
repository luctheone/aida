"""Installed-local model choices and warm operations, using fictional metadata."""
from dataclasses import replace
from io import BytesIO
import json
import threading
import unittest
from unittest.mock import Mock, patch

from backend.local_inference import (Generation, InferenceCancelled, InferenceError,
    InferenceRuntime, LocalModelConfig, OllamaProvider, prepare_chat)


class Response(BytesIO):
    status = 200


class Wire:
    def __init__(self):
        self.calls = []
        self.closed = 0
        self.tags = [{"name": "small:4b", "size": 123, "details": {"family": "qwen", "parameter_size": "4B", "quantization_level": "Q4_K_M"}},
                     {"name": "hosted:alias"}, {"name": "embedding:latest"}]
        self.metadata = {"small:4b": {"capabilities": ["completion"], "model_info": {"qwen.context_length": 4096}},
                         "hosted:alias": {"capabilities": ["completion"], "remote_host": "https://forbidden.invalid"},
                         "embedding:latest": {"capabilities": ["embedding"]}}
        self.load_response = {"done": True, "done_reason": "load", "response": "", "load_duration": 123}
        self.block_path = None
        self.entered = threading.Event()
        self.unblock = threading.Event()

    def connection(self, _timeout):
        wire = self
        class Connection:
            def __init__(self):
                self.sock = Mock()
                self.sock.shutdown.side_effect = lambda *_args: wire.unblock.set()
            def connect(self): pass
            def request(self, method, path, body=None, headers=None):
                self.path = path
                self.payload = json.loads(body) if body else None
                wire.calls.append((method, path, self.payload))
            def getresponse(self):
                if self.path == wire.block_path:
                    wire.entered.set()
                    wire.unblock.wait(2)
                if self.path == "/api/tags": data = {"models": wire.tags}
                elif self.path == "/api/ps": data = {"models": [{"name": "small:4b"}]}
                elif self.path == "/api/show": data = wire.metadata[self.payload["model"]]
                elif self.path == "/api/generate": data = wire.load_response
                elif self.path == "/api/chat":
                    return Response(b'{"message":{"content":"Fictional answer"},"done":true}\n')
                else: raise AssertionError("Unexpected provider endpoint " + self.path)
                return Response(json.dumps(data).encode())
            def close(self): wire.closed += 1
        return Connection()

    def provider(self):
        provider = OllamaProvider(LocalModelConfig())
        provider._connection = self.connection
        return provider


class InstalledModelTests(unittest.TestCase):
    def test_inventory_separates_installed_loaded_local_and_chat_capability(self):
        wire = Wire()
        inventory = wire.provider().inventory()
        self.assertTrue(inventory['reachable'])
        self.assertTrue(inventory['inventory_complete'])
        local, hosted, embedding = inventory['models']
        self.assertTrue(local['selectable']); self.assertTrue(local['loaded'])
        self.assertEqual(local['context_tokens'], 4096)
        self.assertEqual(local['size_bytes'], 123)
        self.assertFalse(hosted['selectable']); self.assertFalse(hosted['local_model_verified'])
        self.assertTrue(embedding['local_model_verified']); self.assertFalse(embedding['selectable'])
        self.assertNotIn('forbidden.invalid', json.dumps(inventory))
        self.assertTrue(all(path in {'/api/tags', '/api/ps', '/api/show'} for _, path, _ in wire.calls))
        self.assertEqual(wire.closed, len(wire.calls))

    def test_invalid_or_unbounded_inventory_fails_closed(self):
        for rows in [[{'name': 'x'}, {'name': 'x'}], [{'name': 'bad name'}], [{'name': f'x:{i}'} for i in range(65)], 'wrong']:
            wire = Wire(); wire.tags = rows
            result = wire.provider().inventory()
            self.assertFalse(result['inventory_complete']); self.assertEqual(result['models'], [])
            self.assertEqual([path for _, path, _ in wire.calls], ['/api/tags'])

    def test_selected_model_must_be_installed_local_and_text_capable(self):
        for name in ['absent:4b', 'hosted:alias', 'embedding:latest']:
            wire = Wire()
            with self.subTest(name=name), self.assertRaises(InferenceError):
                wire.provider().select(name, Generation())
            self.assertFalse(any(path in {'/api/chat', '/api/generate', '/api/pull'} for _, path, _ in wire.calls))

    def test_declared_invalid_or_too_small_context_is_not_silently_ignored(self):
        for limit in [2048, 0, True, '4096']:
            wire = Wire(); wire.metadata['small:4b']['model_info']['qwen.context_length'] = limit
            with self.subTest(limit=limit), self.assertRaises(InferenceError):
                wire.provider().select('small:4b', Generation())

    def test_selected_context_and_chat_are_per_request_and_bounded(self):
        wire = Wire(); original = wire.provider()
        selected = original.select('small:4b', Generation())
        selected._connection = wire.connection
        self.assertEqual(original.config.context_tokens, 8192)
        self.assertEqual(selected.config.context_tokens, 4096)
        self.assertEqual(original.config.model, LocalModelConfig().model)
        payload = {'model': 'small:4b', 'messages': [{'role': 'user', 'content': 'Fictional greeting'}]}
        messages, _, budget = prepare_chat(None, payload, selected.config)
        list(selected.stream(messages, budget, Generation()))
        chat = next(body for _, path, body in wire.calls if path == '/api/chat')
        self.assertEqual(chat['model'], 'small:4b')
        self.assertEqual(chat['options']['num_ctx'], 4096)
        with self.assertRaisesRegex(InferenceError, 'context budget'):
            prepare_chat(None, {**payload, 'messages': [{'role': 'user', 'content': 'x' * 3000}]}, selected.config)

    def test_load_is_empty_bounded_and_does_not_download_or_unload(self):
        wire = Wire(); selected = wire.provider().select('small:4b', Generation())
        selected._connection = wire.connection
        result = selected.load(Generation('fictional-load-uuid'))
        self.assertTrue(result['loaded']); self.assertEqual(result['request_id'], 'fictional-load-uuid')
        self.assertFalse(result['saved_to_memory'])
        generated = next(body for _, path, body in wire.calls if path == '/api/generate')
        self.assertNotIn('prompt', generated); self.assertNotIn('messages', generated)
        self.assertEqual(generated['keep_alive'], '5m')
        self.assertIs(generated['stream'], False)
        self.assertEqual(generated['options']['num_ctx'], 4096)
        self.assertTrue(all(path in {'/api/tags', '/api/show', '/api/generate'} for _, path, _ in wire.calls))

    def test_changed_cloud_alias_is_rejected_before_load(self):
        wire = Wire(); selected = wire.provider().select('small:4b', Generation())
        selected._connection = wire.connection
        wire.metadata['small:4b'] = {'remote_model': 'hosted'}
        with self.assertRaisesRegex(InferenceError, 'cloud-backed'):
            selected.load(Generation())
        self.assertFalse(any(path == '/api/generate' for _, path, _ in wire.calls))

    def test_load_cancellation_and_metadata_deadline_own_socket(self):
        wire = Wire(); provider = wire.provider()
        selected = provider.select('small:4b', Generation()); selected._connection = wire.connection
        wire.block_path = '/api/generate'
        job = Generation(); errors = []
        def run():
            try: selected.load(job)
            except InferenceError as error: errors.append(error)
        thread = threading.Thread(target=run); thread.start()
        self.assertTrue(wire.entered.wait(1)); job.cancel(); thread.join(1)
        self.assertFalse(thread.is_alive()); self.assertIsInstance(errors[0], InferenceCancelled)
        wire = Wire(); wire.block_path = '/api/tags'
        real_timer = threading.Timer
        with patch('backend.local_inference.threading.Timer', side_effect=lambda _timeout, fn: real_timer(.02, fn)):
            inventory = wire.provider().inventory()
        self.assertFalse(inventory['inventory_complete']); self.assertIn('time budget', inventory['notice'])
        self.assertTrue(wire.unblock.is_set())

    def test_load_rejects_unexpected_generated_text(self):
        wire = Wire(); selected = wire.provider().select('small:4b', Generation()); selected._connection = wire.connection
        wire.load_response['response'] = 'Should not be generated or forwarded'
        with self.assertRaisesRegex(InferenceError, 'empty load'):
            selected.load(Generation())

    def test_early_cancel_and_invalid_request_ids(self):
        runtime = InferenceRuntime()
        runtime.cancel('known-load-uuid')
        with self.assertRaises(InferenceCancelled): runtime.acquire('known-load-uuid')
        for invalid in ['tiny', 'bad id with spaces', 123]:
            with self.assertRaises(InferenceError): runtime.acquire(invalid)
        job = runtime.acquire('fresh-load-uuid')
        self.assertEqual(job.id, 'fresh-load-uuid'); runtime.release(job)


if __name__ == '__main__':
    unittest.main()
