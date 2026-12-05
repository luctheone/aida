"""End-to-end proof that a metered responder and a local bridge each answer a real chat turn.

Every request here goes to a loopback fixture, never to a vendor: what is being
proved is that AIDA's own routes, gates, stream events and ledger behave correctly
for an `endpoint:*` responder.
"""

import json
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.endpoint_provider import key_file_for  # noqa: E402
from backend.server import AidaServer  # noqa: E402

API_KEY = "fixture-key-that-never-reaches-a-real-host-0123456789"
ANSWER = "The fixture answered with a metered reply."
VENDOR_HITS = []


class FakeVendor(BaseHTTPRequestHandler):
    """Records its own traffic so a refusal can be proved to stop before the network."""

    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        return

    def _send(self, status, body, ctype="application/json"):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802
        VENDOR_HITS.append(("GET", self.path, self.headers.get("Authorization")))
        self._send(200, json.dumps({"data": [{"id": "gemini-flash"}, {"id": "gemini-pro"},
                                             {"id": "gemini-old"}]}))

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        VENDOR_HITS.append(("POST", self.path, self.headers.get("Authorization"), body))
        chunk = json.dumps({"choices": [{"delta": {"content": ANSWER}}]})
        final = json.dumps({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {
            "prompt_tokens": 400, "completion_tokens": 9, "cost": 0.0025,
            "prompt_tokens_details": {"cached_tokens": 8}}})
        self._send(200, f"data: {chunk}\n\ndata: {final}\n\ndata: [DONE]\n\n", "text/event-stream")


class ResponderApiTests(unittest.TestCase):
    def setUp(self):
        VENDOR_HITS.clear()
        self.vendor = ThreadingHTTPServer(("127.0.0.1", 0), FakeVendor)
        threading.Thread(target=self.vendor.serve_forever, daemon=True).start()
        self.vendor_url = "http://127.0.0.1:%d" % self.vendor.server_address[1]
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.server = AidaServer(("127.0.0.1", 0), self.root / "fixture.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token="fixture-desktop-token")
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor())
        self.csrf = self.request("/api/status")[1]["csrf"]
        code, created = self.request("/api/vault/create", {"passphrase": "Disposable fictional API fixture only"})
        self.assertEqual(code, 200)
        self.generation = self.request("/api/status")[1]["workspace_generation"]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()
        self.vendor.shutdown()
        self.vendor.server_close()
        self.tmp.cleanup()

    # -- transport ---------------------------------------------------------
    def request(self, route, payload=None, *, method=None):
        body = json.dumps(payload).encode() if payload is not None else None
        request = Request(self.url + route, data=body, method=method or ("POST" if body else "GET"),
                          headers={"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", ""),
                                   "Origin": self.url})
        try:
            with self.browser.open(request, timeout=25) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def stream_chat(self, payload):
        request = Request(self.url + "/api/inference/chat", data=json.dumps(payload).encode(), method="POST",
                          headers={"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", ""),
                                   "Origin": self.url})
        with self.browser.open(request, timeout=40) as response:
            return response.status, [json.loads(line) for line in response.read().decode().splitlines() if line]

    def add_endpoint(self, **config):
        code, body = self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": self.generation,
            "config": {"preset": "gemini", "label": "Fixture Gemini", "model": "gemini-flash",
                       "base_url": self.vendor_url, "key_env": "AIDA_FIXTURE_KEY_NEVER_SET", **config},
        })
        self.assertEqual(code, 200, body)
        return body

    def give_key(self):
        code, body = self.request("/api/settings/endpoints", {
            "action": "key", "id": "fixture", "key": API_KEY, "workspace_generation": self.generation,
        })
        self.assertEqual(code, 200, body)
        return body

    def metered_row(self, body):
        return next(row for row in body["responders"] if row["id"] == "endpoint:fixture")

    def add_bridge(self, **config):
        """A bridge is a proxy on this Mac, so it gets a loopback url and no key of AIDA's."""
        code, body = self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": self.generation,
            "config": {"preset": "cliproxy", "label": "Fixture bridge", "model": "gemini-flash",
                       "base_url": self.vendor_url, "key_env": "", "key_file": "", **config},
        })
        self.assertEqual(code, 200, body)
        return body

    # -- the roster --------------------------------------------------------
    def test_endpoint_roster_offers_both_presets_with_their_own_policy(self):
        code, body = self.request("/api/settings/endpoints")
        self.assertEqual(code, 200)
        self.assertEqual([row["id"] for row in body["presets"]], ["openrouter", "gemini", "cliproxy"])
        self.assertEqual([row["data_policy"] for row in body["presets"]], ["paid", "free-may-train", "bridge"])
        self.assertIn("human reviewers may read them", body["presets"][1]["warning"])
        self.assertIn("AIDA only speaks to a bridge bound to this Mac", body["presets"][2]["warning"])
        self.assertEqual([row["billing"] for row in body["presets"]], ["metered", "metered", "bridge"])
        self.assertEqual([row for row in body["responders"] if row["group"] in ("metered", "bridge")], [])
        self.assertNotIn(API_KEY, json.dumps(body))

    def test_adding_an_endpoint_reports_configured_without_repeating_the_secret(self):
        body = self.add_endpoint()
        row = self.metered_row(body)
        self.assertTrue(row["configured"])
        self.assertFalse(row["key_configured"])
        self.assertEqual(row["state"], "needs-key")
        self.assertEqual(row["billing"], "metered")
        self.assertEqual(row["data_policy"], "free-may-train")
        self.assertIn("human reviewers may read them", row["warning"])
        self.assertEqual(row["host"], "127.0.0.1")
        self.assertNotIn(API_KEY, json.dumps(body))

    def test_a_stored_key_is_reported_as_present_and_kept_in_a_0600_file(self):
        self.add_endpoint()
        row = self.metered_row(self.give_key())
        self.assertTrue(row["key_configured"])
        # A key that has never been used is reported as untested, not as working.
        self.assertEqual(row["state"], "untested")
        path = key_file_for(self.root, "fixture")
        self.assertEqual(path.read_text().strip(), API_KEY)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_an_endpoint_key_can_be_forgotten_again(self):
        self.add_endpoint()
        self.give_key()
        code, body = self.request("/api/settings/endpoints", {
            "action": "unkey", "id": "fixture", "workspace_generation": self.generation,
        })
        self.assertEqual(code, 200, body)
        row = self.metered_row(body)
        self.assertFalse(row["key_configured"])
        self.assertEqual(row["state"], "needs-key")
        self.assertFalse(key_file_for(self.root, "fixture").exists())

    def test_endpoint_writes_need_the_current_workspace_scope(self):
        code, body = self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": "someone-elses-scope",
            "config": {"preset": "gemini", "base_url": self.vendor_url},
        })
        self.assertEqual(code, 409)
        self.assertTrue(body.get("workspace_changed"))
        self.assertEqual(VENDOR_HITS, [])

    def test_endpoint_payloads_reject_fields_that_are_not_documented(self):
        code, body = self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": self.generation,
            "config": {"preset": "gemini", "base_url": self.vendor_url}, "api_key": API_KEY,
        })
        self.assertEqual(code, 400)
        self.assertIn("unknown fields", body["error"])

    def test_the_probe_reports_the_catalogue_count_and_runs_off_the_guard(self):
        self.add_endpoint()
        self.give_key()
        code, body = self.request("/api/settings/responders")
        self.assertEqual(code, 200, body)
        row = self.metered_row(body)
        self.assertTrue(row["probed"])
        self.assertTrue(row["ready"])
        self.assertEqual(row["state"], "ready")
        self.assertEqual(row["models_reported"], 3)
        self.assertTrue(any(hit[0] == "GET" and hit[1] == "/models" for hit in VENDOR_HITS))
        self.assertNotIn(API_KEY, json.dumps(body))

    def test_each_row_says_whether_it_carries_aida_tools(self):
        # Tools on a responder that cannot take them is a control the run could not honour, so the
        # roster — which Settings, the composer and the run gate all read — has to state it per row.
        self.add_endpoint(agent_tools=True)
        code, body = self.request("/api/settings/responders")
        self.assertEqual(code, 200, body)
        rows = {row["id"]: row for row in body["responders"]}
        self.assertFalse(rows["codex"]["supports_tools"])
        self.assertTrue(rows["local"]["supports_tools"])
        self.assertTrue(self.metered_row(body)["supports_tools"])
        self.add_endpoint(agent_tools=False)
        self.assertFalse(self.metered_row(self.request("/api/settings/responders")[1])["supports_tools"])

    # -- the answering gate ------------------------------------------------
    def test_chat_refuses_a_metered_responder_that_has_no_key_before_reaching_it(self):
        self.add_endpoint()
        code, body = self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        self.assertEqual(code, 200, body)
        self.assertFalse(body["responder"]["policy"]["requires_local_models"])
        self.assertEqual(body["responder"]["policy"]["id"], "endpoint:fixture")
        self.assertIn("your own key", body["notice"])
        self.assertNotIn("Codex answers", body["notice"])
        code, answer = self.request("/api/inference/chat", {
            "messages": [{"role": "user", "content": "Hello."}],
        })
        self.assertEqual(code, 400)
        self.assertIn("no API key", answer["error"])
        self.assertEqual(VENDOR_HITS, [])

    def test_a_metered_responder_answers_while_local_models_stay_off(self):
        self.add_endpoint()
        self.give_key()
        code, saved = self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        self.assertEqual(code, 200, saved)
        self.assertFalse(self.request("/api/status")[1]["models_enabled"])
        code, inventory = self.request("/api/inference/models")
        self.assertEqual(code, 200, inventory)
        self.assertEqual(inventory["default_model"], "gemini-flash")
        self.assertEqual([row["name"] for row in inventory["models"]],
                         ["gemini-flash", "gemini-pro", "gemini-old"])
        self.assertTrue(all(row["selectable"] for row in inventory["models"]))

        code, events = self.stream_chat({"messages": [{"role": "user", "content": "Hello, fixture."}]})
        self.assertEqual(code, 200)
        meta = events[0]
        self.assertEqual(meta["type"], "meta")
        self.assertEqual(meta["provider"], "endpoint:fixture")
        self.assertFalse(meta["local_only"])
        done = [row for row in events if row.get("type") == "done"]
        self.assertEqual(len(done), 1, events)
        self.assertEqual("".join(row["text"] for row in events if row.get("type") == "delta"), ANSWER)
        self.assertTrue(done[0]["streamed"])
        self.assertEqual(done[0]["model"], "gemini-flash")
        self.assertEqual(done[0]["data_policy"], "free-may-train")
        self.assertEqual(done[0]["metrics"]["cached_input_tokens"], 8)
        self.assertAlmostEqual(done[0]["metrics"]["cost_credits"], 0.0025)
        self.assertNotIn(API_KEY, json.dumps(events))
        chat = next(hit for hit in VENDOR_HITS if hit[0] == "POST")
        self.assertEqual(chat[2], f"Bearer {API_KEY}")
        self.assertTrue(chat[3]["stream"])
        self.assertNotIn("tools", chat[3])
        self.assertEqual(chat[3]["model"], "gemini-flash")
        self.assertIn("Hello, fixture.", json.dumps(chat[3]["messages"]))

    def test_a_metered_turn_records_cost_without_any_prompt_text(self):
        self.test_a_metered_responder_answers_while_local_models_stay_off()
        code, usage = self.request("/api/inference/usage")
        self.assertEqual(code, 200)
        metered = usage["metered"]
        self.assertEqual(metered["requests"], 1)
        self.assertEqual(metered["models"], ["gemini-flash"])
        self.assertAlmostEqual(metered["total_cost_credits"], 0.0025)
        self.assertEqual([row["requests"] for row in usage["by_group"] if row["group"] == "local"], [])
        rows = [json.loads(line) for line in
                (self.root / "model-usage.jsonl").read_text().splitlines() if line.strip()]
        self.assertTrue(rows)
        text = json.dumps(rows)
        for secret in (API_KEY, "Hello, fixture", ANSWER):
            self.assertNotIn(secret, text)

    def test_a_model_the_catalogue_does_not_list_stops_before_the_reply(self):
        code, body = self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "local", "model": "anthropic/claude-4.5-sonnet",
        })
        self.assertEqual(code, 400, body)
        self.add_endpoint()
        self.give_key()
        # Typing an id is allowed; it is the turn itself that must be refused, because
        # only the vendor's own listing decides what exists. A responder switch clears
        # the saved model, so the id goes in as its own edit.
        self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        code, body = self.request("/api/settings/models", {
            "workspace_generation": self.generation, "model": "not-listed-here",
        })
        self.assertEqual(code, 200, body)
        self.assertEqual(body["responder"]["model"], "not-listed-here")
        code, answer = self.request("/api/inference/chat", {
            "messages": [{"role": "user", "content": "Hello."}],
        })
        self.assertEqual(code, 400, answer)
        self.assertIn("does not list that model", answer["error"])
        self.assertEqual([hit for hit in VENDOR_HITS if hit[0] == "POST"], [])

    def test_removing_the_selected_endpoint_returns_chat_to_local_standby(self):
        self.add_endpoint()
        self.give_key()
        self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        code, body = self.request("/api/settings/endpoints", {
            "action": "remove", "id": "fixture", "workspace_generation": self.generation,
        })
        self.assertEqual(code, 200, body)
        self.assertEqual(body["preferred"], "local")
        self.assertFalse(any(row["id"] == "endpoint:fixture" for row in body["responders"]))
        self.assertFalse(key_file_for(self.root, "fixture").exists())
        code, answer = self.request("/api/inference/chat", {
            "messages": [{"role": "user", "content": "Hello."}],
        })
        self.assertEqual(code, 400)
        self.assertIn("standby", answer["error"])
        self.assertEqual([hit for hit in VENDOR_HITS if hit[0] == "POST"], [])


    # -- the local bridge --------------------------------------------------
    def test_a_bridge_row_needs_no_key_and_reads_as_this_machines(self):
        row = self.metered_row(self.add_bridge())
        self.assertEqual(row["group"], "bridge")
        self.assertEqual(row["billing"], "bridge")
        self.assertEqual(row["data_policy"], "bridge")
        self.assertIs(row["key_required"], False)
        self.assertFalse(row["key_configured"])
        self.assertTrue(row["loopback"])
        # No key is missing here, so the row waits for a check instead of nagging for a secret.
        self.assertEqual(row["state"], "untested")
        self.assertEqual(row["port"], self.vendor.server_address[1])
        self.assertFalse(key_file_for(self.root, "fixture").exists())

    def test_a_bridge_answers_without_any_key_aida_had_to_be_given(self):
        self.add_bridge()
        code, saved = self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        self.assertEqual(code, 200, saved)
        self.assertIn("through your bridge on this Mac", saved["notice"])
        code, events = self.stream_chat({"messages": [{"role": "user", "content": "Hello, bridge."}]})
        self.assertEqual(code, 200, events)
        self.assertEqual(events[0]["provider"], "endpoint:fixture")
        self.assertEqual("".join(row["text"] for row in events if row.get("type") == "delta"), ANSWER)
        done = next(row for row in events if row.get("type") == "done")
        self.assertEqual(done["data_policy"], "bridge")
        chat = next(hit for hit in VENDOR_HITS if hit[0] == "POST")
        self.assertIsNone(chat[2], "a keyless bridge must not be sent an Authorization header")
        self.assertIn("Hello, bridge.", json.dumps(chat[3]["messages"]))

    def test_a_bridge_turn_is_ledgered_as_bridge_spend_not_as_a_metered_key(self):
        self.test_a_bridge_answers_without_any_key_aida_had_to_be_given()
        code, usage = self.request("/api/inference/usage")
        self.assertEqual(code, 200)
        self.assertEqual(usage["bridge"]["requests"], 1)
        self.assertEqual(usage["bridge"]["models"], ["gemini-flash"])
        self.assertEqual(usage["metered"]["requests"], 0)
        self.assertEqual([row["group"] for row in usage["by_group"]], ["bridge"])
        rows = [json.loads(line) for line in
                (self.root / "model-usage.jsonl").read_text().splitlines() if line.strip()]
        self.assertEqual([row.get("group") for row in rows], ["bridge"])
        self.assertNotIn("Hello, bridge", json.dumps(rows))

    def test_a_bridge_cannot_be_relabelled_as_a_route_to_another_machine(self):
        code, body = self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": self.generation,
            "config": {"preset": "cliproxy", "base_url": "https://proxy.example.com/v1",
                       "key_env": "", "key_file": ""},
        })
        self.assertEqual(code, 400, body)
        self.assertIn("this Mac", body["error"])
        self.assertEqual(VENDOR_HITS, [])

    def test_a_bridge_that_is_not_running_says_so_instead_of_blaming_a_key(self):
        self.add_bridge(base_url="http://127.0.0.1:9")
        code, body = self.request("/api/settings/responders")
        self.assertEqual(code, 200, body)
        row = self.metered_row(body)
        self.assertEqual(row["state"], "unreachable")
        self.assertIn("not answering on 127.0.0.1:9", row["notice"])
        self.assertNotIn("key", row["notice"].lower())
        self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture", "model": "gemini-flash",
        })
        code, events = self.stream_chat({"messages": [{"role": "user", "content": "Hello."}]})
        self.assertEqual(code, 200, events)
        self.assertEqual("".join(row.get("text", "") for row in events if row.get("type") == "delta"), "")
        error = next(row for row in events if row.get("type") == "error")
        self.assertIn("not answering on 127.0.0.1:9", error["error"])
        self.assertNotIn("API key", json.dumps(events))


if __name__ == "__main__":
    unittest.main(verbosity=2)
