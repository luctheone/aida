"""The metered endpoint responder is tested against a loopback fake, never a vendor.

Nothing here contacts OpenRouter or Google, and no real key exists in the fixture.
The fake server records the Authorization header it was sent so the tests can prove
the key reaches only that origin and never appears in an event, a notice or a file.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from backend.endpoint_provider import (EndpointConfig, EndpointProvider, EndpointRegistry, PRESETS,
                                       drop_key, resolve_key, store_key, valid_key_text)
from backend.local_inference import Generation, InferenceError

SSE_ANSWER = (
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'
    'data: {"choices":[{"delta":{"content":"lo there"}}]}\n\n'
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
    '"usage":{"prompt_tokens":120,"completion_tokens":7,"cost":0.0031,'
    '"prompt_tokens_details":{"cached_tokens":40}}}\n\n'
    "data: [DONE]\n\n"
)
CATALOG = json.dumps({"data": [
    {"id": "anthropic/claude-4.5-sonnet", "name": "Claude 4.5 Sonnet"},
    {"id": "openai/gpt-5-mini", "name": "GPT-5 mini"},
    {"id": "gemini-2.5-flash", "name": "Gemini 2.5 Flash"},
]})


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:
        return

    def _send(self, status: int, body: str, ctype: str = "application/json") -> None:
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        self.server.seen.append(("GET", self.path, self.headers.get("Authorization")))
        if self.path == self.server.base_path + "/models":
            status, body = self.server.plan.get("models", (200, CATALOG))
            self._send(status, body)
        else:
            self._send(404, json.dumps({"error": {"message": "unknown path"}}))

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        self.server.seen.append(("POST", self.path, self.headers.get("Authorization"), raw))
        status, body, ctype = self.server.plan.get("chat", (200, SSE_ANSWER, "text/event-stream"))
        self._send(status, body, ctype)


class FakeEndpoint:
    def __enter__(self) -> "FakeEndpoint":
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.daemon_threads = True
        self.server.seen = []
        self.server.plan = {}
        self.server.base_path = "/v1"
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *exc_info) -> None:
        self.server.shutdown()
        self.server.server_close()

    def config(self, **overrides) -> EndpointConfig:
        payload = {"id": "loopback", "label": "Loopback", "provider": "test",
                   "base_url": f"http://127.0.0.1:{self.port}/v1", "key_env": "AIDA_FAKE_KEY",
                   "model": "openai/gpt-5-mini"}
        payload.update(overrides)
        return EndpointConfig(**payload)


def events(provider: EndpointProvider, messages=None, **kwargs) -> list[dict]:
    job = Generation()
    rows = list(provider.stream(messages or [{"role": "user", "content": "hi"}],
                                kwargs.pop("output_tokens", 200), job, **kwargs))
    return rows


def sse(*rows) -> str:
    return "".join("data: " + json.dumps(row) + "\n\n" for row in rows) + "data: [DONE]\n\n"


TOOLS = [{"type": "function", "function": {"name": "file_read", "description": "Read a file",
          "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}]
# A real host splits a call across events: the name arrives once and the arguments
# stream in pieces, so the fixture is written the same way.
PNG = "iVBORw0KGgo="  # base64 of the eight-byte PNG signature: enough for a header check
TOOL_CALL_STREAM = sse(
    {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_9",
                                            "function": {"name": "file_read",
                                                         "arguments": '{"path": "a'}}]}}]},
    {"choices": [{"delta": {"tool_calls": [{"index": 0,
                                            "function": {"arguments": '.py"}'}}]}}]},
    {"choices": [{"delta": {}, "finish_reason": "tool_calls"}],
     "usage": {"prompt_tokens": 50, "completion_tokens": 4}},
)


class KeyedTest(unittest.TestCase):
    """Every streamed test runs with one fake key present in the environment."""

    def setUp(self) -> None:
        super().setUp()
        holder = patch.dict(os.environ, {"AIDA_FAKE_KEY": "super-secret-key"})
        holder.start()
        self.addCleanup(holder.stop)


class OriginTests(unittest.TestCase):
    def config(self, **overrides) -> dict:
        payload = {"id": "a", "label": "A", "key_env": "A_TEST_KEY",
                   "base_url": "https://api.example.com/v1"}
        payload.update(overrides)
        return payload

    def test_https_is_required_off_loopback(self) -> None:
        with self.assertRaises((InferenceError, ValueError)):
            EndpointConfig(**self.config(base_url="http://api.example.com/v1"))

    def test_plain_http_is_allowed_only_on_loopback(self) -> None:
        self.assertFalse(EndpointConfig(**self.config(base_url="http://127.0.0.1:9/v1")).secure)
        self.assertFalse(EndpointConfig(**self.config(base_url="http://localhost:9/v1")).secure)
        with self.assertRaises((InferenceError, ValueError)):
            EndpointConfig(**self.config(base_url="http://192.168.0.9/v1"))

    def test_url_carries_no_credential_and_no_completion_path(self) -> None:
        for base in ("https://user:secret@api.example.com/v1", "https://api.example.com/v1/chat/completions",
                     "https://api.example.com/v1?token=abc", "not a url"):
            with self.subTest(base=base), self.assertRaises((InferenceError, ValueError)):
                EndpointConfig(**self.config(base_url=base))

    def test_data_policy_is_a_closed_set(self) -> None:
        with self.assertRaises((InferenceError, ValueError)):
            EndpointConfig(**self.config(data_policy="trust-me"))

    def test_an_endpoint_must_name_where_its_key_lives(self) -> None:
        with self.assertRaises((InferenceError, ValueError)):
            EndpointConfig(**self.config(key_env="", key_file=""))


class BridgeTests(KeyedTest):
    """A bridge is machinery on this Mac in front of accounts it holds: loopback only, and no key AIDA must be given."""

    def config(self, **overrides) -> dict:
        payload = {"id": "cliproxy", "label": "CLIProxyAPI bridge", "provider": "cliproxy",
                   "billing": "bridge", "data_policy": "bridge", "key_env": "", "key_file": "",
                   "base_url": "http://127.0.0.1:8317/v1"}
        payload.update(overrides)
        return payload

    def test_a_bridge_must_point_at_this_mac(self) -> None:
        for base_url in ("https://proxy.example.com/v1", "http://192.168.0.9:8317/v1"):
            with self.subTest(base_url=base_url), self.assertRaises((InferenceError, ValueError)):
                EndpointConfig(**self.config(base_url=base_url))

    def test_a_bridge_needs_no_key_source_while_a_vendor_does(self) -> None:
        config = EndpointConfig(**self.config())
        self.assertFalse(config.key_required)
        self.assertTrue(config.loopback)
        with self.assertRaises((InferenceError, ValueError)):
            EndpointConfig(**{**self.config(), "billing": "metered", "data_policy": "paid"})

    def test_a_keyless_bridge_sends_no_authorization(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(fake.config(billing="bridge", data_policy="bridge",
                                                    key_env="", key_file=""))
            rows = events(provider, output_tokens=64)
        self.assertEqual("".join(row.get("text", "") for row in rows if row["type"] == "delta"), "Hello there")
        self.assertEqual([row[2] for row in fake.server.seen if row[0] == "POST"][-1], None)

    def test_a_bridge_still_uses_a_key_it_was_given(self) -> None:
        with FakeEndpoint() as fake:
            events(EndpointProvider(fake.config(billing="bridge", data_policy="bridge")))
        self.assertEqual([row[2] for row in fake.server.seen if row[0] == "POST"][-1], "Bearer super-secret-key")

    def test_a_silent_bridge_names_the_address_that_did_not_answer(self) -> None:
        provider = EndpointProvider(EndpointConfig(**self.config(base_url="http://127.0.0.1:9/v1")))
        state = provider.status()
        self.assertFalse(state["ready"])
        self.assertIs(state["key_required"], False)
        self.assertIn("not answering on 127.0.0.1:9", state["notice"])

    def test_a_dead_bridge_says_the_port_is_cold_instead_of_blaming_a_dropdown(self) -> None:
        provider = EndpointProvider(EndpointConfig(**self.config(base_url="http://127.0.0.1:9/v1")))
        with self.assertRaises(InferenceError) as caught:
            list(provider.stream([{"role": "user", "content": "Any news?"}], 64, Generation()))
        self.assertIn("not answering on 127.0.0.1:9", str(caught.exception))
        self.assertNotIn("no model selected", str(caught.exception))

    def test_the_bridge_preset_says_what_aida_cannot_see(self) -> None:
        preset = next(row for row in PRESETS if row["billing"] == "bridge")
        self.assertIn("127.0.0.1", preset["base_url"])
        self.assertEqual(preset["data_policy"], "bridge")
        self.assertIn("bound to this Mac", preset["warning"])


class KeyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.data = Path(self.dir.name)

    def tearDown(self) -> None:
        self.dir.cleanup()

    def test_environment_then_file(self) -> None:
        config = EndpointConfig(id="a", label="A", base_url="https://api.example.com/v1", key_env="AIDA_TEST_KEY")
        with patch.dict(os.environ, {"AIDA_TEST_KEY": "  super-secret-key  "}):
            self.assertEqual(resolve_key(config), "super-secret-key")
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(resolve_key(config))

    def test_stored_file_is_owner_only_and_path_is_private(self) -> None:
        length = store_key(self.data, "a", "another-secret-key")
        path = self.data / "keys" / "a.key"
        self.assertEqual(length, len("another-secret-key"))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
        config = EndpointConfig(id="a", label="A", base_url="https://api.example.com/v1", key_file=str(path))
        self.assertEqual(resolve_key(config), "another-secret-key")
        self.assertTrue(drop_key(self.data, "a"))
        self.assertFalse(drop_key(self.data, "a"))

    def test_loose_permissions_are_refused_not_used(self) -> None:
        path = self.data / "open.key"
        path.write_text("another-secret-key\n")
        path.chmod(0o644)
        config = EndpointConfig(id="a", label="A", base_url="https://api.example.com/v1", key_file=str(path))
        self.assertIsNone(resolve_key(config))
        link = self.data / "link.key"
        link.symlink_to(path)
        linked = EndpointConfig(id="a", label="A", base_url="https://api.example.com/v1", key_file=str(link))
        self.assertIsNone(resolve_key(linked))

    def test_key_shape_is_checked_before_any_write(self) -> None:
        for bad in ("short", "x" * 600, "line\nbreak"):
            with self.subTest(bad=bad[:12]), self.assertRaises((InferenceError, ValueError)):
                valid_key_text(bad)
        self.assertFalse((self.data / "keys").exists())


class RegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.data = Path(self.dir.name)

    def tearDown(self) -> None:
        self.dir.cleanup()

    def test_round_trip_keeps_the_file_private(self) -> None:
        registry = EndpointRegistry(self.data)
        registry.put(EndpointConfig(id="openrouter", label="OpenRouter", key_env="OPENROUTER_API_KEY",
                                    base_url="https://openrouter.ai/api/v1", model_filter="anthropic/"))
        self.assertEqual(stat.S_IMODE(registry.path.stat().st_mode), 0o600)
        reloaded = EndpointRegistry(self.data)
        self.assertEqual([item.id for item in reloaded.items], ["openrouter"])
        self.assertEqual(reloaded.get("openrouter").model_filter, "anthropic/")
        self.assertTrue(reloaded.remove("openrouter"))
        self.assertFalse(reloaded.remove("openrouter"))
        self.assertEqual(EndpointRegistry(self.data).items, [])

    def test_damaged_file_reads_as_an_error_and_offers_no_endpoints(self) -> None:
        (self.data / "endpoints.json").write_text('{"version": 1, "endpoints": [{"id"')
        (self.data / "endpoints.json").chmod(0o600)
        registry = EndpointRegistry(self.data)
        self.assertTrue(registry.read_error)
        self.assertEqual(registry.items, [])

    def test_a_record_cannot_smuggle_unknown_fields(self) -> None:
        registry = EndpointRegistry(self.data)
        registry.path.write_text(json.dumps({"version": 1, "endpoints": [
            {"id": "a", "label": "A", "base_url": "https://api.example.com/v1", "shell": "rm -rf"}]}))
        self.assertTrue(EndpointRegistry(self.data).read_error)


class StreamTests(KeyedTest):
    def test_delta_usage_and_cost(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(fake.config())
            rows = events(provider)
            types = [row["type"] for row in rows]
            self.assertIn("delta", types)
            self.assertEqual("".join(row.get("text", "") for row in rows if row["type"] == "delta"), "Hello there")
            done = rows[-1]
            self.assertEqual(done["type"], "done")
            self.assertEqual(done["metrics"], {"input_tokens": 120, "output_tokens": 7,
                                               "cached_input_tokens": 40, "cost_credits": 0.0031})
            self.assertTrue(done["streamed"])
            self.assertEqual(done["endpoint"], "loopback")
            self.assertEqual(done["data_policy"], "unknown")
            method, path, auth, body = fake.server.seen[-1]
            self.assertEqual((method, path), ("POST", "/v1/chat/completions"))
            self.assertEqual(auth, "Bearer super-secret-key")
            sent = json.loads(body)
            self.assertEqual(sent["model"], "openai/gpt-5-mini")
            self.assertTrue(sent["stream"])

    def test_key_never_reappears_in_an_event(self) -> None:
        with patch.dict(os.environ, {"AIDA_FAKE_KEY": "super-secret-key"}):
            with FakeEndpoint() as fake:
                fake.server.plan["chat"] = (402, json.dumps({"error": {"message": "insufficient credits"}}),
                                            "application/json")
                provider = EndpointProvider(fake.config())
                with self.assertRaises(InferenceError) as caught:
                    events(provider)
        self.assertNotIn("super-secret-key", str(caught.exception))
        self.assertIn("out of credits", str(caught.exception))

    def test_truncation_is_reported_as_a_notice(self) -> None:
        body = ('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
                'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n')
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, body, "text/event-stream")
            rows = events(EndpointProvider(fake.config()))
        self.assertIn("notice", [row["type"] for row in rows])

    def test_auth_rate_limit_and_unreachable_are_plain_sentences(self) -> None:
        cases = {401: "rejected", 403: "not allowed", 429: "rate limited", 404: "not found"}
        with FakeEndpoint() as fake:
            for status, phrase in cases.items():
                fake.server.plan["chat"] = (status, json.dumps({"error": {"message": "nope"}}), "application/json")
                with self.subTest(status=status), self.assertRaises(InferenceError) as caught:
                    events(EndpointProvider(fake.config()))
                self.assertIn(phrase, str(caught.exception))

    def test_tools_and_images_are_refused_until_the_row_declares_them(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(fake.config())
            self.assertEqual(provider.agent_capabilities(Generation()), set())
            with self.assertRaises(InferenceError) as caught:
                events(provider, tools=TOOLS)
            self.assertIn("does not carry AIDA tools", str(caught.exception))
            with self.assertRaises(InferenceError):
                events(provider, messages=[{"role": "user", "content": "look", "images": [PNG]}])
            with self.assertRaises(InferenceError):
                events(provider, messages=[{"role": "tool", "tool_name": "file_read", "content": "result"}])
            # Refused while building the request, so no prompt ever left the process.
            self.assertEqual([row for row in fake.server.seen if row[0] == "POST"], [])


class AgentStreamTests(KeyedTest):
    """Agent mode over an OpenAI-shaped host: declarations out, calls back, ids paired."""

    def config(self, fake, **overrides) -> EndpointConfig:
        payload = {"agent_tools": True, "agent_vision": True}
        payload.update(overrides)
        return fake.config(**payload)

    def test_the_tool_declarations_are_sent_with_the_request(self) -> None:
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, TOOL_CALL_STREAM, "text/event-stream")
            rows = events(EndpointProvider(self.config(fake)), tools=TOOLS)
            sent = json.loads(fake.server.seen[-1][3])
            self.assertEqual([row["function"]["name"] for row in sent["tools"]], ["file_read"])
            self.assertEqual(sent["tool_choice"], "auto")
            calls = next(row for row in rows if row["type"] == "tool_calls")
            self.assertEqual(calls["calls"], [{"type": "function", "id": "call_9",
                                               "function": {"name": "file_read",
                                                            "arguments": {"path": "a.py"}}}])
            self.assertEqual(rows[-1]["type"], "done")

    def test_an_agent_history_round_trips_as_call_and_result_pairs(self) -> None:
        with FakeEndpoint() as fake:
            history = [{"role": "system", "content": "policy"},
                       {"role": "user", "content": "read it"},
                       {"role": "assistant", "content": "", "tool_calls": [
                           {"type": "function", "id": "call_9",
                            "function": {"name": "file_read", "arguments": {"path": "a.py"}}}]},
                       {"role": "tool", "tool_name": "file_read", "content": '{"ok":true}'}]
            events(EndpointProvider(self.config(fake)), messages=history, tools=TOOLS)
            sent = json.loads(fake.server.seen[-1][3])["messages"]
            self.assertEqual([row["role"] for row in sent], ["system", "user", "assistant", "tool"])
            self.assertEqual(sent[2]["tool_calls"][0]["id"], "call_9")
            self.assertEqual(sent[2]["tool_calls"][0]["function"]["arguments"], '{"path": "a.py"}')
            self.assertEqual(sent[3]["tool_call_id"], "call_9")

    def test_a_screenshot_rides_as_a_vision_part_after_its_tool_result(self) -> None:
        with FakeEndpoint() as fake:
            history = [{"role": "user", "content": "look"},
                       {"role": "assistant", "content": "", "tool_calls": [
                           {"type": "function", "id": "shot",
                            "function": {"name": "computer_screenshot", "arguments": {}}}]},
                       {"role": "tool", "tool_name": "computer_screenshot", "content": '{"ok":true}',
                        "images": [PNG]}]
            events(EndpointProvider(self.config(fake)), messages=history, tools=TOOLS)
            sent = json.loads(fake.server.seen[-1][3])["messages"]
            self.assertEqual(sent[-1]["role"], "user")
            self.assertEqual(sent[-1]["content"][0]["type"], "text")
            self.assertTrue(sent[-1]["content"][1]["image_url"]["url"].startswith("data:image/png;base64,"))

    def test_vision_and_tools_are_declared_independently(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(self.config(fake, agent_vision=False))
            self.assertEqual(provider.agent_capabilities(Generation()), {"tools"})
            history = [{"role": "user", "content": "look"},
                       {"role": "assistant", "content": "", "tool_calls": [
                           {"type": "function", "function": {"name": "computer_screenshot", "arguments": {}}}]},
                       {"role": "tool", "tool_name": "computer_screenshot", "content": "ok", "images": [PNG]}]
            with self.assertRaises(InferenceError) as caught:
                events(provider, messages=history, tools=TOOLS)
            self.assertIn("image input", str(caught.exception))
            self.assertEqual([row for row in fake.server.seen if row[0] == "POST"], [])

    def test_a_call_that_arrives_without_agent_mode_never_runs(self) -> None:
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, TOOL_CALL_STREAM, "text/event-stream")
            with self.assertRaises(InferenceError) as caught:
                events(EndpointProvider(self.config(fake)))
            self.assertIn("Agent mode was off", str(caught.exception))

    def test_arguments_that_are_not_json_never_reach_a_tool(self) -> None:
        broken = sse({"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "x", "function": {"name": "file_read", "arguments": '{"path": '}}]}}]},
            {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]})
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, broken, "text/event-stream")
            with self.assertRaises(InferenceError) as caught:
                events(EndpointProvider(self.config(fake)), tools=TOOLS)
        self.assertIn("not valid JSON", str(caught.exception))

    def test_too_many_calls_in_one_response_are_refused(self) -> None:
        many = sse(*[{"choices": [{"delta": {"tool_calls": [
            {"index": index, "id": f"c{index}", "function": {"name": "file_read", "arguments": "{}"}}]}}]}
            for index in range(6)] + [{"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}])
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, many, "text/event-stream")
            with self.assertRaises(InferenceError) as caught:
                events(EndpointProvider(self.config(fake)), tools=TOOLS)
        self.assertIn("too many tools", str(caught.exception))

    def test_a_reply_is_required(self) -> None:
        with FakeEndpoint() as fake:
            fake.server.plan["chat"] = (200, 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
                                        "text/event-stream")
            with self.assertRaises(InferenceError) as caught:
                events(EndpointProvider(fake.config()))
        self.assertIn("no answer text", str(caught.exception))

    def test_missing_key_stops_before_the_network(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            with FakeEndpoint() as fake:
                provider = EndpointProvider(fake.config())
                self.assertFalse(provider.key_present())
                with self.assertRaises(InferenceError) as caught:
                    events(provider)
        self.assertIn("no API key", str(caught.exception))
        self.assertEqual(fake.server.seen, [])


class DiscoveryTests(KeyedTest):
    def test_catalog_filters_by_declared_prefixes(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(fake.config(model="", model_filter="anthropic/,openai/"))
            inventory = provider.inventory()
            self.assertTrue(inventory["reachable"])
            self.assertEqual([row["name"] for row in inventory["models"]],
                             ["anthropic/claude-4.5-sonnet", "openai/gpt-5-mini"])
            self.assertFalse(inventory["local_only"])

    def test_status_reports_key_state_without_probing_when_cached(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            with FakeEndpoint() as fake:
                provider = EndpointProvider(fake.config())
                quick = provider.quick_status()
                self.assertFalse(quick["probed"])
                self.assertFalse(quick["key_configured"])
                self.assertIn("needs an API key", quick["notice"])
                self.assertEqual(fake.server.seen, [])

    def test_status_probe_counts_models(self) -> None:
        with patch.dict(os.environ, {"AIDA_FAKE_KEY": "super-secret-key"}):
            with FakeEndpoint() as fake:
                provider = EndpointProvider(fake.config())
                status = provider.status()
                self.assertTrue(status["ready"])
                self.assertEqual(status["models_reported"], 3)
                self.assertNotIn("super-secret-key", json.dumps(status))
                # A second call inside the cache window must not ask the network again.
                provider.status()
        self.assertEqual(len([row for row in fake.server.seen if row[0] == "GET"]), 1)

    def test_select_only_accepts_listed_models(self) -> None:
        with FakeEndpoint() as fake:
            provider = EndpointProvider(fake.config(model="", model_filter="gemini-"))
            self.assertEqual(provider.select("gemini-2.5-flash", Generation()).config.model, "gemini-2.5-flash")
            with self.assertRaises(InferenceError):
                provider.select("anthropic/claude-4.5-sonnet", Generation())


if __name__ == "__main__":
    unittest.main()
