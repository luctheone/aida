"""Model standby and exact scoped Ollama unload, using fictional wire data."""
from io import BytesIO
import json
import threading
import unittest
from unittest.mock import Mock, patch

from backend.local_inference import (Generation, InferenceCancelled, InferenceError,
                                     InferenceRuntime, LocalModelConfig, OllamaProvider)


class Response(BytesIO):
    status = 200


class PowerWire:
    def __init__(self):
        self.calls = []
        self.tags = [{"name": "small:4b", "digest": "a" * 64}, {"name": "unrelated:8b", "digest": "b" * 64}]
        self.metadata = {"capabilities": ["completion"], "model_info": {"qwen.context_length": 8192}}
        self.running = {"unrelated:8b": {"name": "unrelated:8b", "digest": "b" * 64, "size": 456, "size_vram": 234}}
        self.block_path = None
        self.entered = threading.Event()
        self.unblock = threading.Event()
        self.after_show = None
        self.retain_after_release = False
        self.release_response = {"done": True, "response": ""}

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
                if path in {"/api/chat", "/api/generate"}:
                    name = self.payload["model"]
                    if self.payload.get("keep_alive") == 0:
                        if not wire.retain_after_release: wire.running.pop(name, None)
                    else:
                        row = next(row for row in wire.tags if row["name"] == name)
                        wire.running[name] = {**row, "size": 123, "size_vram": 100}
            def getresponse(self):
                if self.path == wire.block_path:
                    wire.entered.set(); wire.unblock.wait(2)
                if self.path == "/api/tags": data = {"models": wire.tags}
                elif self.path == "/api/ps": data = {"models": list(wire.running.values())}
                elif self.path == "/api/show":
                    data = wire.metadata
                    if wire.after_show is not None:
                        action, wire.after_show = wire.after_show, None
                        action()
                elif self.path == "/api/generate":
                    data = wire.release_response if self.payload.get("keep_alive") == 0 else {"done": True, "response": ""}
                elif self.path == "/api/chat": return Response(b'{"message":{"content":"Public fixture answer"},"done":true}\n')
                else: raise AssertionError(self.path)
                return Response(json.dumps(data).encode())
            def close(self): pass
        return Connection()


class ModelPowerTests(unittest.TestCase):
    def setUp(self):
        self.wire = PowerWire()
        self.patch = patch.object(OllamaProvider, "_connection", lambda _provider, timeout: self.wire.connection(timeout))
        self.patch.start(); self.addCleanup(self.patch.stop)
        self.runtime = InferenceRuntime(LocalModelConfig(model="small:4b"))

    def load(self):
        job = self.runtime.acquire()
        try: return self.runtime.provider.load(job)
        finally: self.runtime.release(job)

    def test_default_pause_and_resume_are_passive_and_dont_adopt_resident_models(self):
        state = self.runtime.pause()
        self.assertFalse(state["enabled"]); self.assertTrue(state["controlled"])
        self.assertEqual(state["controlled_models"], [])
        self.assertEqual(self.wire.calls, [])
        self.assertIn("unrelated:8b", self.wire.running)
        with self.assertRaises(InferenceError): self.runtime.acquire()
        self.assertTrue(self.runtime.resume()["enabled"])
        self.assertEqual(self.wire.calls, [])

    def test_off_inventory_and_status_never_load(self):
        self.runtime.pause()
        self.assertFalse(self.runtime.status()["ready"])
        inventory = self.runtime.inventory()
        self.assertFalse(inventory["enabled"])
        unrelated = inventory["models"][1]
        self.assertTrue(unrelated["loaded"])
        self.assertEqual(unrelated["resident_size_bytes"], 456)
        self.assertFalse(unrelated["controlled_by_aida"])
        self.assertTrue(all(path in {"/api/tags", "/api/show", "/api/ps"} for _, path, _ in self.wire.calls))

    def test_pause_releases_only_exact_used_model_with_empty_keepalive_zero(self):
        self.load()
        result = self.runtime.pause()["last_unload"]
        self.assertEqual(result["unloaded"], ["small:4b"])
        self.assertTrue(result["completed"])
        self.assertEqual(set(self.wire.running), {"unrelated:8b"})
        releases = [payload for _, path, payload in self.wire.calls if path == "/api/generate" and payload.get("keep_alive") == 0]
        self.assertEqual(releases, [{"model": "small:4b", "stream": False, "keep_alive": 0}])
        before = len(self.wire.calls)
        self.runtime.pause()
        self.assertFalse(any(path == "/api/generate" for _, path, _ in self.wire.calls[before:]))

    def test_chat_is_tracked_and_selected_provider_shares_gate(self):
        job = self.runtime.acquire()
        _, selected = self.runtime.selected_provider("small:4b", job)
        self.assertEqual(list(selected.stream([], 32, job))[-1]["type"], "done")
        self.runtime.release(job)
        self.assertEqual(self.runtime.power_status()["controlled_models"], ["small:4b"])
        self.runtime.pause(); self.runtime.resume()
        before = len(self.wire.calls)
        with self.assertRaises(InferenceCancelled): list(selected.stream([], 32, job))
        self.assertEqual(len(self.wire.calls), before)

    def test_changed_or_unverifiable_identity_and_cloud_metadata_never_unload(self):
        for mutation in ["digest", "cloud", "missing_digest", "resident_digest"]:
            with self.subTest(mutation=mutation):
                self.wire = PowerWire()
                self.runtime = InferenceRuntime(LocalModelConfig(model="small:4b"))
                if mutation == "missing_digest": self.wire.tags[0].pop("digest")
                self.load()
                if mutation == "digest": self.wire.tags[0]["digest"] = "c" * 64
                if mutation == "cloud": self.wire.metadata["remote_model"] = "hosted"
                if mutation == "resident_digest": self.wire.running["small:4b"]["digest"] = "c" * 64
                before = len(self.wire.calls)
                result = self.runtime.pause()["last_unload"]
                self.assertFalse(result["completed"])
                self.assertFalse(any(path == "/api/generate" for _, path, _ in self.wire.calls[before:]))
                self.assertIn("small:4b", self.wire.running)

    def test_shared_model_still_resident_is_not_claimed_released(self):
        self.load(); self.wire.retain_after_release = True
        result = self.runtime.pause()["last_unload"]
        self.assertFalse(result["completed"]); self.assertEqual(result["unloaded"], [])
        self.assertIn("another local application", result["skipped"][0]["notice"])
        self.assertIn("small:4b", self.wire.running)

    def test_unload_is_deadline_bounded_and_never_forwards_upstream_text(self):
        self.load(); self.wire.block_path = "/api/ps"
        real_timer = threading.Timer
        with patch("backend.local_inference.threading.Timer", side_effect=lambda _seconds, callback: real_timer(.02, callback)):
            result = self.runtime.pause()["last_unload"]
        self.assertFalse(result["completed"])
        self.assertIn("time budget", result["errors"][0]["notice"])
        self.assertTrue(self.wire.unblock.is_set())
        self.wire.block_path = None
        self.wire.release_response = {"done": True, "response": "MUST-NOT-LEAK-UPSTREAM-TEXT"}
        result = self.runtime.pause()["last_unload"]
        self.assertFalse(result["completed"])
        self.assertNotIn("MUST-NOT-LEAK", json.dumps(result))

    def test_pause_during_metadata_cancels_before_any_model_loading_post(self):
        self.wire.block_path = "/api/show"
        job = self.runtime.acquire()
        errors = []
        def run():
            try: self.runtime.provider.load(job)
            except InferenceError as exc: errors.append(exc)
            finally: self.runtime.release(job)
        thread = threading.Thread(target=run); thread.start()
        self.assertTrue(self.wire.entered.wait(1))
        state = self.runtime.pause(); thread.join(1)
        self.assertFalse(thread.is_alive())
        self.assertIsInstance(errors[0], InferenceCancelled)
        self.assertFalse(state["enabled"])
        self.assertFalse(any(path in {"/api/chat", "/api/generate"} for _, path, _ in self.wire.calls))

    def test_pause_during_generation_cancels_socket_then_releases_model(self):
        self.wire.block_path = "/api/generate"
        job = self.runtime.acquire(); errors = []
        def run():
            try: self.runtime.provider.load(job)
            except InferenceError as exc: errors.append(exc)
            finally: self.runtime.release(job)
        thread = threading.Thread(target=run); thread.start()
        self.assertTrue(self.wire.entered.wait(1))
        state = self.runtime.pause(); thread.join(1)
        self.assertFalse(thread.is_alive()); self.assertTrue(job.cancelled.is_set())
        self.assertTrue(state["last_unload"]["cancelled_request"])
        self.assertEqual(state["last_unload"]["unloaded"], ["small:4b"])
        self.assertIsInstance(errors[0], InferenceCancelled)

    def test_off_after_metadata_and_old_job_after_resume_cannot_load(self):
        # Exercise the gap after a successful show response and before POST.
        job = self.runtime.acquire(); self.wire.after_show = lambda: self.runtime.pause()
        with self.assertRaises(InferenceCancelled): self.runtime.provider.load(job)
        self.runtime.release(job); self.runtime.resume()
        with self.assertRaises(InferenceCancelled): self.runtime.provider.load(job)
        self.assertFalse(any(path in {"/api/chat", "/api/generate"} for _, path, _ in self.wire.calls))


if __name__ == "__main__":
    unittest.main()
