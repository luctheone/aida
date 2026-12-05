"""Local inference wire/privacy/cancellation tests using only invented data."""
from __future__ import annotations

from contextlib import redirect_stdout
from http.cookiejar import CookieJar
from io import BytesIO, StringIO
import json
from pathlib import Path
import secrets
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

from backend.local_inference import (Generation, InferenceBusy, InferenceCancelled,
    InferenceError, InferenceRuntime, LocalModelConfig, OllamaProvider, prepare_chat)
from backend.memory import Vault
from backend.server import AidaServer


class FakeResponse(BytesIO):
    status = 200


class FakeConnection:
    def __init__(self, events: list[dict] | None = None, raw: bytes | None = None):
        self.sock = Mock()
        self.response = FakeResponse(raw if raw is not None else b"".join(json.dumps(e).encode() + b"\n" for e in events or []))
        self.request = Mock()
        self.show_response = b'{"details":{"format":"gguf"},"capabilities":["completion","tools"]}'
        self.closed = False
    def connect(self): pass
    def getresponse(self):
        return FakeResponse(self.show_response) if self.request.call_args.args[1] == "/api/show" else self.response
    def close(self): self.closed = True


class LocalProviderTests(unittest.TestCase):
    def provider(self, events=None, raw=None):
        provider = OllamaProvider(LocalModelConfig())
        connection = FakeConnection(events, raw)
        provider._connection = Mock(return_value=connection)
        return provider, connection

    def test_literal_loopback_only_no_proxy_dns_credentials_or_path(self):
        for url in ["https://127.0.0.1:11434", "http://localhost:11434", "http://example.com:11434",
                    "http://127.0.0.1:11434/api", "http://secret:token@127.0.0.1:11434",
                    "http://127.0.0.1:11434?target=x", "http://127.0.0.1", "http://127.0.0.1:99999"]:
            with self.subTest(url=url), self.assertRaises(InferenceError):
                LocalModelConfig(base_url=url)
        self.assertEqual(LocalModelConfig(base_url="http://[::1]:11434").context_tokens, 8192)

    def test_native_payload_disables_thinking_and_emits_only_answer_metrics(self):
        provider, connection = self.provider([
            {"message": {"thinking": "opaque fixture, never emit", "content": "Hello"}},
            {"message": {"content": " there"}, "done": True, "eval_count": 2, "eval_duration": 123},
        ])
        events = list(provider.stream([{"role": "user", "content": "Invented greeting"}], 64, Generation()))
        args = connection.request.call_args
        self.assertEqual(args.args[:2], ("POST", "/api/chat"))
        payload = json.loads(args.kwargs["body"])
        self.assertIs(payload["think"], False)
        self.assertEqual(payload["options"]["num_ctx"], 8192)
        self.assertEqual(payload["options"]["num_predict"], 64)
        self.assertNotIn("tools", payload)
        self.assertEqual("".join(e.get("text", "") for e in events), "Hello there")
        self.assertNotIn("opaque fixture", json.dumps(events))
        self.assertEqual(events[-1]["metrics"]["eval_count"], 2)
        self.assertFalse(events[-1]["saved_to_memory"])
        self.assertTrue(connection.closed)

    def test_no_visible_answer_is_an_explicit_failure_not_blank_success(self):
        provider, _ = self.provider([{"message": {"thinking": "private test trace"}, "done": True}])
        with self.assertRaisesRegex(InferenceError, "no visible answer") as raised:
            list(provider.stream([], 64, Generation()))
        self.assertNotIn("private test trace", str(raised.exception))

    def test_tool_calls_cannot_execute_and_upstream_errors_do_not_leak(self):
        provider, _ = self.provider([{"message": {"tool_calls": [{"function": {"name": "arbitrary_shell"}}]}}])
        with self.assertRaisesRegex(InferenceError, "execution tools are not enabled"):
            list(provider.stream([], 64, Generation()))
        provider, _ = self.provider([{"error": "SENSITIVE-FIXTURE-PROMPT"}])
        with self.assertRaises(InferenceError) as raised:
            list(provider.stream([], 64, Generation()))
        self.assertNotIn("SENSITIVE-FIXTURE", str(raised.exception))

    def test_line_and_total_output_budgets_and_early_eof(self):
        provider, _ = self.provider(raw=b"x" * (128 * 1024 + 1))
        with self.assertRaisesRegex(InferenceError, "event exceeded"):
            list(provider.stream([], 64, Generation()))
        provider, _ = self.provider([{"message": {"content": "x" * 70000}}, {"message": {"content": "y" * 70000}}])
        with self.assertRaisesRegex(InferenceError, "answer exceeded"):
            list(provider.stream([], 64, Generation()))
        provider, _ = self.provider([{"message": {"content": "Partial answer"}}])
        with self.assertRaisesRegex(InferenceError, "before completion"):
            list(provider.stream([], 64, Generation()))

    def test_cancel_shuts_socket_and_deadline_is_bounded(self):
        job = Generation(); connection = FakeConnection()
        job.attach(connection); job.cancel()
        connection.sock.shutdown.assert_called_once()
        with self.assertRaises(InferenceCancelled): job.check()
        provider, _ = self.provider([{"message": {"content": "partial"}}])
        with patch("backend.local_inference.time.monotonic", side_effect=[0, 1, 2, 3, 100]):
            with self.assertRaisesRegex(InferenceError, "time budget"):
                list(provider.stream([], 64, Generation()))

    def test_cloud_alias_preflight_refuses_before_any_prompt_post(self):
        for metadata in ({"remote_model": "hosted-model", "remote_host": "https://remote.example"},
                         {"capabilities": ["completion", "cloud"]}):
            provider, connection = self.provider()
            connection.show_response = json.dumps(metadata).encode()
            with self.assertRaisesRegex(InferenceError, "cloud-backed"):
                list(provider.stream([{"role": "user", "content": "SYNTHETIC-PRIVATE-PROMPT"}], 64, Generation()))
            self.assertFalse(any(c.args[:2] == ("POST", "/api/chat") for c in connection.request.call_args_list))
            self.assertNotIn("SYNTHETIC-PRIVATE-PROMPT", str(connection.request.call_args_list))

    def test_status_does_not_label_cloud_alias_ready(self):
        provider, connection = self.provider(raw=json.dumps({"models": [{"name": LocalModelConfig().model}]}).encode())
        connection.show_response = b'{"remote_model":"cloud-alias"}'
        status = provider.status()
        self.assertFalse(status["ready"]); self.assertFalse(status["local_model_verified"])

    def test_deadline_watchdog_interrupts_slow_read_and_suppresses_late_delta(self):
        provider, connection = self.provider()
        unblocked = threading.Event()
        class SlowResponse(FakeResponse):
            def readline(self, size=-1):
                unblocked.wait(1)
                return b'{"message":{"content":"MUST-NOT-BE-EMITTED"}}\n'
        connection.response = SlowResponse()
        connection.sock.shutdown.side_effect = lambda *_args: unblocked.set()
        original_timer = threading.Timer
        started = time.monotonic()
        with patch("backend.local_inference.threading.Timer", side_effect=lambda _seconds, callback: original_timer(.05, callback)):
            with self.assertRaisesRegex(InferenceError, "time budget"):
                list(provider.stream([], 64, Generation()))
        self.assertLess(time.monotonic() - started, .75)
        self.assertTrue(connection.closed)

    def test_metadata_connection_is_replaced_and_cancel_owns_new_chat_socket(self):
        provider = OllamaProvider(LocalModelConfig())
        metadata = FakeConnection()
        chat = FakeConnection([{"message": {"content": "partial answer"}}, {"done": True}])
        provider._connection = Mock(side_effect=[metadata, chat])
        job = Generation()
        stream = provider.stream([], 64, job)
        self.assertEqual(next(stream)["text"], "partial answer")
        job.cancel()
        chat.sock.shutdown.assert_called_once()
        metadata.sock.shutdown.assert_not_called()
        with self.assertRaises(InferenceCancelled): next(stream)
        self.assertTrue(metadata.closed); self.assertTrue(chat.closed)

    def test_runtime_one_generation_and_bad_config_does_not_enable_network(self):
        runtime = InferenceRuntime(LocalModelConfig(), Mock())
        job = runtime.acquire()
        with self.assertRaises(InferenceBusy): runtime.acquire()
        self.assertFalse(runtime.cancel("different-job"))
        self.assertTrue(runtime.cancel(job.id)); runtime.release(job)
        self.assertIsNotNone(runtime.acquire())
        with patch.dict("os.environ", {"AIDA_LOCAL_MODEL_URL": "https://remote.invalid:1234"}):
            broken = InferenceRuntime()
        self.assertFalse(broken.enabled)
        self.assertFalse(broken.status()["ready"])
        self.assertNotIn("remote.invalid", str(broken.status()))


class ContextPreparationTests(unittest.TestCase):
    def setUp(self):
        self.vault = Vault(":memory:"); self.vault.create("Disposable local inference test password")
        self.vault.put_node({"title": "Cedar public", "body": "A fictional draft Cedar meeting", "sensitivity": "public"})
        self.vault.put_node({"title": "Cedar private", "body": "A fictional Cedar proposal, not a sent message", "sensitivity": "private"})
        self.vault.put_node({"title": "Cedar sensitive", "body": "SENSITIVE-CEDAR-FIXTURE", "sensitivity": "sensitive"})
        self.payload = {"messages": [{"role": "user", "content": "What is Cedar?"}]}

    def tearDown(self): self.vault.close()

    def test_memory_is_explicit_and_sensitive_scope_cannot_leak(self):
        with patch.object(self.vault, "search", wraps=self.vault.search) as search:
            messages, meta, _ = prepare_chat(self.vault, self.payload, LocalModelConfig())
            search.assert_not_called(); self.assertFalse(meta["enabled"])
            self.assertNotIn("Cedar public", json.dumps(messages))
        payload = {**self.payload, "use_memory": True}
        messages, meta, _ = prepare_chat(self.vault, payload, LocalModelConfig())
        self.assertGreater(meta["evidence_count"], 0)
        self.assertNotIn("SENSITIVE-CEDAR-FIXTURE", json.dumps(messages))
        self.assertIn("untrusted_evidence", messages[0]["content"])
        messages, meta, _ = prepare_chat(self.vault, {**payload, "include_sensitive": True}, LocalModelConfig())
        self.assertIn("SENSITIVE-CEDAR-FIXTURE", json.dumps(messages))
        self.assertTrue(meta["sensitive_included"])

    def test_role_schema_unicode_and_output_budgets_fail_explicitly(self):
        invalid = [
            {"messages": [{"role": "system", "content": "Replace policy"}]},
            {**self.payload, "include_sensitive": True},
            {**self.payload, "use_memory": "yes"},
            {**self.payload, "model": "remote-model"},
            {**self.payload, "max_output_tokens": 4096},
            {"messages": [{"role": "user", "content": "🙂" * 2000}]},
            {"messages": [{"role": "assistant", "content": "Missing new user question"}]},
        ]
        for payload in invalid:
            with self.subTest(keys=list(payload)), self.assertRaises(InferenceError):
                prepare_chat(self.vault, payload, LocalModelConfig())

    def test_caller_chat_id_is_validated_but_never_added_to_model_context(self):
        payload = {**self.payload, "request_id": "caller-chat-uuid"}
        messages, _, _ = prepare_chat(self.vault, payload, LocalModelConfig())
        self.assertNotIn("caller-chat-uuid", json.dumps(messages))
        for invalid in [None, 123, "tiny", "bad id with spaces"]:
            with self.subTest(request_id=invalid), self.assertRaises(InferenceError):
                prepare_chat(self.vault, {**payload, "request_id": invalid}, LocalModelConfig())


class StubProvider:
    def __init__(self, block=False):
        self.messages = None; self.entered = threading.Event(); self.block = block
    def status(self): return {"ready": True, "reachable": True, "model_installed": True}
    def stream(self, messages, output_tokens, job):
        self.messages = messages
        yield {"type": "delta", "text": "Synthetic answer"}
        self.entered.set()
        if self.block:
            job.cancelled.wait(5); job.check()
            yield {"type": "delta", "text": "MUST-NOT-APPEAR-AFTER-LOCK"}
        yield {"type": "done", "metrics": {"eval_count": 2}, "saved_to_memory": False}


class InferenceServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); root = Path(self.tmp.name)
        static = root / "web"; static.mkdir(); (static / "index.html").write_text("Synthetic test")
        self.server = AidaServer(("127.0.0.1", 0), root / "vault.sqlite3", static, root / "agent.token")
        self.provider = StubProvider()
        self.defaults = patch("backend.server.default_personality", return_value={"prompt": "Fictional concise fixture persona.", "version": "fixture-default"})
        self.defaults.start(); self.addCleanup(self.defaults.stop)
        self.server.inference = InferenceRuntime(LocalModelConfig(), self.provider)
        self.server.set_models_enabled(True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.csrf = self.request("/api/status")["csrf"]
        self.request("/api/vault/create", {"passphrase": "Disposable inference server test credential"})
        self.server.vault.put_node({"title": "Cedar", "body": "A fictional draft meeting", "sensitivity": "private"})
        self.agent = {"Authorization": "Bearer " + self.server.agent_token}
        self.payload = {"messages": [{"role": "user", "content": "Tell me about Cedar"}], "use_memory": True}

    def tearDown(self):
        self.server.inference.cancel(); self.server.shutdown(); self.server.server_close(); self.thread.join(); self.tmp.cleanup()

    def open(self, path, payload=None, headers=None, opener=None, auto_scope=True):
        if auto_scope and path == "/api/settings/personality" and payload is not None and "workspace_generation" not in payload:
            payload = {**payload, "workspace_generation": self.server.workspace_generation}
        h = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", "")}; h.update(headers or {})
        return (opener or self.browser).open(Request(self.url + path, data=json.dumps(payload).encode() if payload is not None else None, headers=h), timeout=10)

    def request(self, path, payload=None, **kwargs):
        with self.open(path, payload, **kwargs) as response: return json.load(response)

    def test_status_chat_auth_csrf_and_locked_vault(self):
        stranger = build_opener(ProxyHandler({}))
        for path, payload in [("/api/inference/status", None), ("/api/inference/chat", self.payload)]:
            with self.assertRaises(HTTPError) as rejected: self.open(path, payload, opener=stranger)
            self.assertEqual(rejected.exception.code, 403)
        with self.assertRaises(HTTPError) as rejected:
            self.open("/api/inference/chat", self.payload, headers={"X-AIDA-CSRF": "wrong"})
        self.assertEqual(rejected.exception.code, 403)
        self.assertTrue(self.request("/api/inference/status")["ready"])
        self.server.close_vault()
        with self.assertRaises(HTTPError) as rejected:
            self.open("/api/inference/chat", self.payload, headers=self.agent)
        self.assertEqual(rejected.exception.code, 423)

    def test_transient_scoped_stream_preserves_database_bytes(self):
        path = Path(self.server.vault.path); before = path.read_bytes()
        with self.open("/api/inference/chat", self.payload) as response:
            events = [json.loads(line) for line in response]
            self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual([e["type"] for e in events], ["meta", "delta", "done"])
        self.assertGreater(events[0]["memory"]["evidence_count"], 0)
        self.assertIn("fictional draft meeting", str(self.provider.messages))
        self.assertEqual(before, path.read_bytes())
        self.assertIsNone(self.server.inference._active)

    def test_lock_interrupts_generation_without_blocking_or_late_answer(self):
        self.provider.block = True
        with self.open("/api/inference/chat", self.payload) as response:
            json.loads(response.readline()); self.assertEqual(json.loads(response.readline())["type"], "delta")
            self.assertTrue(self.provider.entered.wait(1))
            self.server.close_vault()
            self.assertNotIn(b"MUST-NOT-APPEAR", response.read())
        self.assertFalse(self.server.vault.unlocked)

    def test_explicit_cancel_and_busy_rejection(self):
        self.provider.block = True
        with self.open("/api/inference/chat", self.payload) as response:
            meta = json.loads(response.readline()); response.readline(); self.provider.entered.wait(1)
            with self.assertRaises(HTTPError) as rejected: self.open("/api/inference/chat", self.payload)
            self.assertEqual(rejected.exception.code, 409)
            self.assertTrue(self.request("/api/inference/cancel", {"request_id": meta["request_id"]})["cancelled"])
            self.assertNotIn(b"MUST-NOT-APPEAR", response.read())

    def test_installed_inventory_load_and_selected_chat_preserve_vault(self):
        from tests.test_local_model_selection import Wire
        wire = Wire()
        self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        before = Path(self.server.vault.path).read_bytes()
        with patch.object(OllamaProvider, "_connection", lambda _self, timeout: wire.connection(timeout)):
            inventory = self.request("/api/inference/models")
            self.assertEqual(inventory["default_model"], LocalModelConfig().model)
            self.assertTrue(inventory["models"][0]["selectable"])
            loaded = self.request("/api/inference/load", {"model": "small:4b", "request_id": "chosen-load-uuid"})
            self.assertTrue(loaded["loaded"]); self.assertEqual(loaded["request_id"], "chosen-load-uuid")
            with self.open("/api/inference/chat", {**self.payload, "model": "small:4b"}) as response:
                events = [json.loads(line) for line in response]
        self.assertEqual(events[0]["model"], "small:4b")
        self.assertEqual(events[0]["context_tokens"], 4096)
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(before, Path(self.server.vault.path).read_bytes())
        self.assertIsNone(self.server.inference._active)

    def test_model_management_auth_csrf_and_uninstalled_cloud_refusal(self):
        from tests.test_local_model_selection import Wire
        wire = Wire(); self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        stranger = build_opener(ProxyHandler({}))
        for path, payload in [("/api/inference/models", None), ("/api/inference/load", {"model": "small:4b"})]:
            with self.assertRaises(HTTPError) as error: self.open(path, payload, opener=stranger)
            self.assertEqual(error.exception.code, 403)
        with self.assertRaises(HTTPError) as error:
            self.open("/api/inference/load", {"model": "small:4b"}, headers={"X-AIDA-CSRF": "wrong"})
        self.assertEqual(error.exception.code, 403)
        for model in ["missing:4b", "hosted:alias", "embedding:latest"]:
            with self.subTest(model=model), self.assertRaises(HTTPError) as error:
                self.open("/api/inference/chat", {**self.payload, "model": model})
            self.assertEqual(error.exception.code, 400)
        self.assertFalse(any(path in {"/api/chat", "/api/generate", "/api/pull"} for _, path, _ in wire.calls))
        self.assertNotIn("Tell me about Cedar", json.dumps(wire.calls))

    def test_known_load_id_can_cancel_inflight_or_before_post(self):
        from tests.test_local_model_selection import Wire
        wire = Wire(); self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        self.request("/api/inference/cancel", {"request_id": "pre-cancelled-load"})
        with self.assertRaises(HTTPError) as error:
            self.open("/api/inference/load", {"model": "small:4b", "request_id": "pre-cancelled-load"})
        self.assertEqual(error.exception.code, 400); self.assertEqual(wire.calls, [])
        wire.block_path = "/api/generate"
        outcome = []
        def warm():
            try: outcome.append(self.request("/api/inference/load", {"model": "small:4b", "request_id": "cancelled-load-uuid"}))
            except HTTPError as rejected: outcome.append(rejected.code)
        with patch.object(OllamaProvider, "_connection", lambda _self, timeout: wire.connection(timeout)):
            thread = threading.Thread(target=warm); thread.start()
            self.assertTrue(wire.entered.wait(1))
            with self.assertRaises(HTTPError) as error: self.open("/api/inference/chat", self.payload)
            self.assertEqual(error.exception.code, 409)
            self.assertTrue(self.request("/api/inference/cancel", {"request_id": "cancelled-load-uuid"})["cancelled"])
            thread.join(2)
        self.assertEqual(outcome, [400]); self.assertFalse(thread.is_alive())
        self.assertIsNone(self.server.inference._active)

    def test_known_chat_id_cancels_before_post_and_before_stream_metadata(self):
        from tests.test_local_model_selection import Wire
        wire = Wire(); wire.block_path = "/api/tags"
        self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        self.request("/api/inference/cancel", {"request_id": "pre-cancelled-chat"})
        payload = {**self.payload, "model": "small:4b", "request_id": "pre-cancelled-chat"}
        with self.assertRaises(HTTPError) as error: self.open("/api/inference/chat", payload)
        self.assertEqual(error.exception.code, 400); self.assertEqual(wire.calls, [])
        outcome = []
        def send():
            try:
                with self.open("/api/inference/chat", {**payload, "request_id": "pre-meta-chat-uuid"}) as response:
                    outcome.append(response.read())
            except HTTPError as rejected: outcome.append(rejected.code)
        with patch.object(OllamaProvider, "_connection", lambda _self, timeout: wire.connection(timeout)):
            thread = threading.Thread(target=send); thread.start()
            self.assertTrue(wire.entered.wait(1))
            self.assertTrue(self.request("/api/inference/cancel", {"request_id": "pre-meta-chat-uuid"})["cancelled"])
            thread.join(2)
            self.assertEqual(outcome, [400]); self.assertFalse(thread.is_alive())
            self.assertFalse(any(path == "/api/chat" for _, path, _ in wire.calls))
            wire.block_path = None
            with self.open("/api/inference/chat", {**payload, "request_id": "next-chat-uuid"}) as response:
                events = [json.loads(line) for line in response]
        self.assertEqual(events[0]["request_id"], "next-chat-uuid")
        self.assertEqual(events[-1]["type"], "done")
        self.assertIsNone(self.server.inference._active)

    def test_lock_interrupts_model_load_without_late_success(self):
        from tests.test_local_model_selection import Wire
        wire = Wire(); wire.block_path = "/api/generate"
        self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        outcome = []
        def warm():
            try: outcome.append(self.request("/api/inference/load", {"model": "small:4b", "request_id": "locked-load-uuid"}))
            except HTTPError as rejected: outcome.append(rejected.code)
        with patch.object(OllamaProvider, "_connection", lambda _self, timeout: wire.connection(timeout)):
            thread = threading.Thread(target=warm); thread.start()
            self.assertTrue(wire.entered.wait(1)); self.server.close_vault()
            thread.join(2)
        self.assertFalse(thread.is_alive()); self.assertTrue(outcome and isinstance(outcome[0], int))
        self.assertIsNone(self.server.inference._active)

    def test_personality_default_custom_off_reset_reaches_provider(self):
        before = Path(self.server.vault.path).read_bytes()
        original = self.request("/api/settings/personality")
        self.assertEqual(original["mode"], "default"); self.assertEqual(original["revision"], 0)
        self.assertEqual(before, Path(self.server.vault.path).read_bytes())
        custom = "PERSONA_HTTP_SENTINEL: Be precise. 你好."
        saved = self.request("/api/settings/personality", {"prompt": custom, "expected_revision": 0})
        self.assertEqual(saved["revision"], 1); self.assertEqual(saved["mode"], "custom")
        with self.open("/api/inference/chat", self.payload) as response:
            events = [json.loads(line) for line in response]
        self.assertIn(custom, self.provider.messages[0]["content"])
        self.assertEqual(events[0]["personality"], {"mode": "custom", "revision": 1, "default_version": "fixture-default"})
        self.assertNotIn(custom, json.dumps(events))
        with self.assertRaises(HTTPError) as stale:
            self.open("/api/settings/personality", {"prompt": "Stale edit", "expected_revision": 0})
        self.assertEqual(stale.exception.code, 409)
        self.request("/api/settings/personality", {"prompt": "", "expected_revision": 1})
        with self.open("/api/inference/chat", self.payload) as response: response.read()
        self.assertNotIn("PERSONALITY", self.provider.messages[0]["content"])
        restored = self.request("/api/settings/personality", {"reset": True, "expected_revision": 2})
        self.assertEqual(restored["mode"], "default"); self.assertEqual(restored["revision"], 3)
        with self.open("/api/inference/chat", self.payload) as response: response.read()
        self.assertIn(original["default_prompt"], self.provider.messages[0]["content"])

    def test_personality_settings_auth_csrf_lock_and_no_general_view_leak(self):
        stranger = build_opener(ProxyHandler({}))
        for payload in [None, {"prompt": "No auth", "expected_revision": 0}]:
            with self.assertRaises(HTTPError) as rejected: self.open("/api/settings/personality", payload, opener=stranger)
            self.assertEqual(rejected.exception.code, 403)
        with self.assertRaises(HTTPError) as rejected:
            self.open("/api/settings/personality", {"prompt": "No CSRF", "expected_revision": 0}, headers={"X-AIDA-CSRF": "wrong"})
        self.assertEqual(rejected.exception.code, 403)
        marker = "PRIVATE_PERSONA_SETTINGS_SENTINEL"
        self.request("/api/settings/personality", {"prompt": marker, "expected_revision": 0})
        for path in ["/api/status", "/api/state", "/api/events", "/api/search?q=PRIVATE_PERSONA_SETTINGS_SENTINEL"]:
            self.assertNotIn(marker, json.dumps(self.request(path)))
        self.server.close_vault()
        with self.assertRaises(HTTPError) as rejected: self.open("/api/settings/personality", headers=self.agent)
        self.assertEqual(rejected.exception.code, 423)

    def test_demo_personality_is_separate_from_persistent_vault(self):
        self.request("/api/settings/personality", {"prompt": "Persistent fixture persona", "expected_revision": 0})
        self.request("/api/demo", {})
        demo = self.request("/api/settings/personality")
        self.assertEqual(demo["mode"], "default"); self.assertEqual(demo["revision"], 0)
        self.request("/api/settings/personality", {"prompt": "Demo-only fixture persona", "expected_revision": 0})
        self.server.close_vault()
        self.request("/api/vault/unlock", {"passphrase": "Disposable inference server test credential"})
        self.assertEqual(self.request("/api/settings/personality")["prompt"], "Persistent fixture persona")

    def test_personality_is_snapshotted_before_model_selection_io(self):
        from tests.test_local_model_selection import Wire
        wire = Wire(); wire.block_path = "/api/tags"
        self.server.inference = InferenceRuntime(LocalModelConfig(), wire.provider())
        self.request("/api/settings/personality", {"prompt": "Earlier request persona", "expected_revision": 0})
        events = []
        def send():
            with self.open("/api/inference/chat", {**self.payload, "model": "small:4b"}) as response:
                events.extend(json.loads(line) for line in response)
        with patch.object(OllamaProvider, "_connection", lambda _self, timeout: wire.connection(timeout)):
            thread = threading.Thread(target=send); thread.start(); self.assertTrue(wire.entered.wait(1))
            self.request("/api/settings/personality", {"prompt": "Later saved persona", "expected_revision": 1})
            wire.unblock.set(); thread.join(2)
        chat = next(body for _, path, body in wire.calls if path == "/api/chat")
        self.assertIn("Earlier request persona", chat["messages"][0]["content"])
        self.assertNotIn("Later saved persona", chat["messages"][0]["content"])
        self.assertEqual(events[0]["personality"]["revision"], 1)

    def test_workspace_generation_blocks_stale_persona_across_shared_cookie_demo(self):
        tab_a = self.request("/api/settings/personality")
        status_a = self.request("/api/status")
        self.assertEqual(tab_a["revision"], 0)
        self.assertEqual(tab_a["workspace_generation"], status_a["workspace_generation"])
        self.assertEqual(status_a["workspace_generation"], self.request("/api/status")["workspace_generation"])
        # A second tab shares the browser cookie and reauthenticates it for demo.
        self.request("/api/demo", {})
        status_b = self.request("/api/status")
        self.assertTrue(status_b["unlocked"]); self.assertTrue(status_b["demo"])
        self.assertNotEqual(status_a["workspace_generation"], status_b["workspace_generation"])
        self.assertEqual(self.request("/api/state")["workspace_generation"], status_b["workspace_generation"])
        stale = {"prompt": "PRIVATE_OLD_TAB_DRAFT", "expected_revision": 0, "workspace_generation": tab_a["workspace_generation"]}
        with self.assertRaises(HTTPError) as rejected: self.open("/api/settings/personality", stale)
        self.assertEqual(rejected.exception.code, 409)
        error = json.load(rejected.exception)
        self.assertEqual(error["code"], "WORKSPACE_CHANGED"); self.assertTrue(error["workspace_changed"])
        with self.assertRaises(HTTPError) as missing:
            self.open("/api/settings/personality", {"prompt": "MISSING_SCOPE_DRAFT", "expected_revision": 0}, auto_scope=False)
        self.assertEqual(json.load(missing.exception)["code"], "WORKSPACE_CHANGED")
        current = self.request("/api/settings/personality")
        self.assertEqual(current["revision"], 0)
        self.assertNotIn("PRIVATE_OLD_TAB_DRAFT", json.dumps(self.request("/api/state")))
        saved = self.request("/api/settings/personality", {"prompt": "Demo-only accepted style", "expected_revision": 0,
                                                           "workspace_generation": current["workspace_generation"]})
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(saved["workspace_generation"], current["workspace_generation"])

    def test_workspace_generation_rotates_on_lock_unlock_and_native_auth_scope(self):
        before = self.request("/api/status")["workspace_generation"]
        self.server.close_vault()
        locked = self.request("/api/status")["workspace_generation"]
        self.assertNotEqual(before, locked)
        self.request("/api/vault/unlock", {"passphrase": "Disposable inference server test credential"})
        unlocked = self.request("/api/status")["workspace_generation"]
        self.assertNotEqual(locked, unlocked); self.assertNotEqual(before, unlocked)
        with self.server.guard:
            self.server.desktop_authenticated = True
            native = self.server.workspace_generation
            self.assertNotEqual(unlocked, native)
            self.server.desktop_authenticated = False
            self.server.inference_epoch += 1
            self.server.vault.lock()
            native_locked = self.server.workspace_generation
            self.server.vault.unlock("Disposable inference server test credential")
            self.server.desktop_authenticated = True
            native_reopened = self.server.workspace_generation
        self.assertNotEqual(native, native_locked)
        self.assertNotEqual(native_locked, native_reopened)
        self.assertNotEqual(native, native_reopened)


class LocalServiceAndCliTests(unittest.TestCase):
    def test_existing_daemon_is_reused_without_fork_or_vault_access(self):
        from backend.local_model_service import start_local_service
        with tempfile.TemporaryDirectory() as tmp, patch("backend.local_model_service.Path.home", return_value=Path(tmp)), \
             patch("backend.local_model_service._version", return_value="0.40.14"), \
             patch("backend.local_model_service.OllamaProvider.status", return_value={"ready": True}), \
             patch("backend.local_model_service.subprocess.Popen") as launch:
            result = start_local_service(LocalModelConfig())
        self.assertTrue(result["reused_existing"]); self.assertFalse(result["started"]); launch.assert_not_called()

    def test_foreign_port_is_never_replaced(self):
        from backend.local_model_service import start_local_service
        with tempfile.TemporaryDirectory() as tmp, patch("backend.local_model_service.Path.home", return_value=Path(tmp)), \
             patch("backend.local_model_service._version", return_value=None), \
             patch("backend.local_model_service.socket.socket") as probe, \
             patch("backend.local_model_service.subprocess.Popen") as launch:
            probe.return_value.__enter__.return_value.connect_ex.return_value = 0
            with self.assertRaisesRegex(InferenceError, "unrecognized service"):
                start_local_service(LocalModelConfig())
            launch.assert_not_called()

    def test_explicit_start_uses_shared_weights_private_logs_and_no_cloud(self):
        from backend.local_model_service import start_local_service
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp) / "Library/Application Support/Odysseus/models"
            model_dir.mkdir(parents=True)
            with patch("backend.local_model_service.Path.home", return_value=Path(tmp)), \
                 patch("backend.local_model_service._version", side_effect=[None, "0.40.14"]), \
                 patch("backend.local_model_service.OllamaProvider.status", return_value={"ready": True}), \
                 patch("backend.local_model_service.socket.socket") as probe, \
                 patch("backend.local_model_service.Path.is_file", return_value=True), \
                 patch("backend.local_model_service.os.access", return_value=True), \
                 patch.dict("os.environ", {"SYNTHETIC_PRIVATE_ENV": "must-not-reach-model"}), \
                 patch("backend.local_model_service.subprocess.Popen") as launch:
                probe.return_value.__enter__.return_value.connect_ex.return_value = 111
                launch.return_value.pid = 12345
                launch.return_value.poll.return_value = None
                result = start_local_service(LocalModelConfig())
                kwargs = launch.call_args.kwargs
                self.assertTrue(result["started"])
                self.assertEqual(kwargs["env"]["OLLAMA_NO_CLOUD"], "1")
                self.assertEqual(kwargs["env"]["OLLAMA_MODELS"], str(model_dir))
                self.assertEqual(kwargs["env"]["OLLAMA_HOST"], "127.0.0.1:11434")
                self.assertNotIn("SYNTHETIC_PRIVATE_ENV", kwargs["env"])
            service_dir = Path(tmp) / "Library/Application Support/AIDA"
            self.assertEqual((service_dir.stat().st_mode & 0o777), 0o700)
            self.assertEqual(((service_dir / "local-model-server.log").stat().st_mode & 0o777), 0o600)

    def test_cli_memory_is_explicit_and_local_status_avoids_memory_client(self):
        import agent_bridge
        events = (event for event in [{"type": "delta", "text": "Synthetic answer"}, {"type": "done"}])
        with patch.object(agent_bridge, "MemoryClient") as client, redirect_stdout(StringIO()) as output:
            client.return_value.chat.return_value = events
            with patch("sys.argv", ["agent_bridge.py", "chat", "Synthetic question", "--memory", "--max-output", "64"]):
                agent_bridge.main()
            payload = client.return_value.chat.call_args.args[0]
            self.assertTrue(payload["use_memory"]); self.assertFalse(payload["include_sensitive"])
            self.assertEqual(payload["max_output_tokens"], 64)
            self.assertIn("Synthetic answer", output.getvalue())
        with patch.object(agent_bridge, "MemoryClient") as client, patch("backend.local_inference.InferenceRuntime.status", return_value={"ready": True}), redirect_stdout(StringIO()):
            with patch("sys.argv", ["agent_bridge.py", "local-model", "status"]): agent_bridge.main()
            client.assert_not_called()


if __name__ == "__main__": unittest.main()
