"""End-to-end proof of the durable agent runs over their own HTTP routes.

The service tests fake a provider object; this file drives the routes a client uses,
against a loopback fixture vendor, so the stream, the parked approval, the native
handoff and the thread are proved together rather than each in isolation.

Nothing here reaches a real vendor, and nothing here writes to the user's vault: the
fixture vault and the fixture project folder are both temporary.
"""

import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend import agent_service  # noqa: E402
from backend.server import AidaServer  # noqa: E402

API_KEY = "fixture-key-that-never-reaches-a-real-host-0123456789"
DESKTOP_TOKEN = "fixture-desktop-token"
NOTE = "The fixture note says the deploy is on Thursday."
ANSWER = "Thursday, from the note you shared."
SPENT_PLAN_NOTICE = ("Codex cannot answer: this plan is out of usage. Your 5-hour limit is spent "
                     "(100% used), and it resets in 2h 20m.")
def _window_png():
    """A real one-pixel PNG, built here rather than pasted, so the magic bytes the runner checks for
    are the bytes this file actually produces."""
    import base64
    import struct
    import zlib
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(b"\x00\xdc\x62\x37"))
           + chunk(b"IEND", b""))
    return base64.b64encode(png).decode()


WINDOW_PNG = _window_png()
VENDOR_POSTS = []
VENDOR_TURNS = []
# Transport failures the fixture itself caused (reset, refused, unanswerable socket). Named in an
# assertion message so a lost request is never mistaken for lost work.
TRANSPORT_ERRORS = []


def text_turn(text):
    return [{"choices": [{"delta": {"content": text}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 900}}]


def tool_turn(*calls):
    rows = [{"choices": [{"delta": {"tool_calls": [
        {"index": index, "id": f"call-{index}", "type": "function",
         "function": {"name": name, "arguments": json.dumps(args)}} for index, (name, args) in enumerate(calls)]}}]},
        {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}]
    return rows


SLEEP_TURN = "SLEEP"


class FakeVendor(BaseHTTPRequestHandler):
    """Answers with a scripted OpenAI-compatible stream and records what it was sent."""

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
        self._send(200, json.dumps({"data": [{"id": "gemini-flash"}, {"id": "gemini-pro"}]}))

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        VENDOR_POSTS.append(body)
        turn = VENDOR_TURNS.pop(0) if VENDOR_TURNS else text_turn(ANSWER)
        if turn == SLEEP_TURN:
            time.sleep(2.0)
            turn = text_turn("The fixture woke up late.")
        stream = "".join(f"data: {json.dumps(row)}\n\n" for row in turn) + "data: [DONE]\n\n"
        self._send(200, stream, "text/event-stream")


class StubPlanTurn:
    """The shape a harness turn must have for the run loop: an id, a stream, and an outcome.

    A `notice` reproduces the case the ledger most needs attributed — a plan that is out of usage
    refuses before it reports any metrics, so the turn that costs nothing is the turn whose row
    has to be recorded.
    """

    account_id = "plan-9"

    def __init__(self, notice: str = "") -> None:
        self.notice = notice

    def native_summary(self):
        # The snapshot route reads this for every run; a turn holding nothing shared reports that.
        return None

    def stream(self, provider, messages, output_tokens, emit):
        if self.notice:
            raise agent_service.InferenceError(self.notice)
        yield {"type": "delta", "text": "Stubbed plan answer."}
        # A different id here proves precedence: the run's own binding wins over whatever the
        # child reported, because a turn that never ran reports nothing at all.
        yield {"type": "done", "metrics": {"input_tokens": 1200, "account_id": "plan-other"}}


class StubCodex:
    """Wraps the real account manager and fakes only the two calls a Codex run makes.

    Delegation matters: a stub that has to reimplement the manager would drift from production,
    and the manager's own teardown (`close`) still has to work on the real object.
    """

    def __init__(self, real, notice: str = "") -> None:
        self._real = real
        self.notice = notice
        self.asks: list[dict] = []

    def signable(self):
        return {"ready": True, "rows": [StubPlanTurn.account_id]}

    def turn(self, **kwargs):
        self.asks.append(kwargs)
        return StubPlanTurn(self.notice)

    def __getattr__(self, name):
        return getattr(self._real, name)


class AgentApiTests(unittest.TestCase):
    def setUp(self):
        # The lid and the screen belong to whatever machine is running this suite, not to AIDA.
        # Left to the real readings, a closed test-host lid silently strips screen, browser and
        # command access, and the steering assertions below would describe a different run.
        lid = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: True
        self.addCleanup(setattr, agent_service, "clamshell_open", lid)
        agent_service.report_screen(None)
        VENDOR_POSTS.clear()
        VENDOR_TURNS.clear()
        self.vendor = ThreadingHTTPServer(("127.0.0.1", 0), FakeVendor)
        threading.Thread(target=self.vendor.serve_forever, daemon=True).start()
        self.vendor_url = "http://127.0.0.1:%d" % self.vendor.server_address[1]
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        (self.project / "notes.txt").write_text(NOTE + "\n")
        self.server = AidaServer(("127.0.0.1", 0), self.root / "vault.sqlite3", self.root / "frontend",
                                 self.root / "agent.token", desktop_token=DESKTOP_TOKEN)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.browser = build_opener(ProxyHandler({}), HTTPCookieProcessor())
        self.csrf = self.request("/api/status")[1]["csrf"]
        self.assertEqual(self.request("/api/vault/create",
                                      {"passphrase": "Disposable fictional agent fixture only"})[0], 200)
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        self.request("/api/settings/endpoints", {
            "action": "add", "id": "fixture", "workspace_generation": self.generation,
            "config": {"preset": "gemini", "label": "Fixture Gemini", "model": "gemini-flash",
                       "base_url": self.vendor_url, "key_env": "AIDA_FIXTURE_KEY_NEVER_SET",
                       "agent_tools": True}})
        self.request("/api/settings/endpoints", {"action": "key", "id": "fixture", "key": API_KEY,
                                                 "workspace_generation": self.generation})
        self.assertEqual(self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:fixture",
            "model": "gemini-flash"})[0], 200)
        self.enable_tools()

    def tearDown(self):
        self.server.agent.stop_all()
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=10)
        self.vendor.shutdown()
        self.vendor.server_close()
        self.tmp.cleanup()

    # -- transport ---------------------------------------------------------
    def request(self, route, payload=None, *, method=None, desktop=False):
        body = json.dumps(payload).encode() if payload is not None else None
        headers = {"Content-Type": "application/json", "X-AIDA-CSRF": getattr(self, "csrf", ""),
                   "Origin": self.url}
        if desktop:
            headers["X-AIDA-Desktop"] = DESKTOP_TOKEN
        request = Request(self.url + route, data=body, method=method or ("POST" if body else "GET"),
                          headers=headers)
        try:
            with self.browser.open(request, timeout=30) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)
        except OSError as error:
            # A reset or an unanswerable socket is the fixture's transport failing, not the harness. It is
            # recorded so a content assertion that trips afterwards can name it instead of looking like a
            # lost transcript; the error still propagates unchanged.
            TRANSPORT_ERRORS.append(f"{type(error).__name__}: {error}")
            raise

    def start_run(self, **payload):
        payload.setdefault("workspace_generation", self.generation)
        code, body = self.request("/api/agent/run", payload)
        self.assertEqual(code, 200, body)
        return body

    def enable_tools(self, **changes):
        settings = {"tools_enabled": True, "file_read": True, "file_list": True, "code_edit_propose": True,
                    "read_roots": [str(self.project)], "edit_roots": [str(self.project)],
                    "selected_folder": str(self.project)}
        settings.update(changes)
        code, body = self.request("/api/tools/permissions", {"workspace_generation": self.generation, **settings})
        self.assertEqual(code, 200, body)
        return body

    def share(self, **targets):
        code, body = self.request("/api/agent/targets", {"workspace_generation": self.generation, **targets},
                                  desktop=True)
        self.assertEqual(code, 200, body)
        return body

    def snapshot(self, run_id):
        return next(row for row in self.request("/api/agent/runs")[1]["runs"] if row["run_id"] == run_id)

    def wait_state(self, run_id, *states, timeout=15.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = self.snapshot(run_id)
            if row["state"] in states:
                return row
            time.sleep(0.05)
        self.fail(f"run {run_id} never reached {states}: {self.snapshot(run_id)}")

    def events(self, run_id, cursor=0, wait=0):
        code, body = self.request(f"/api/agent/events?run_id={run_id}&cursor={cursor}&wait={wait}")
        self.assertEqual(code, 200, body)
        return body

    def types(self, run_id):
        return [row["type"] for row in self.events(run_id)["events"]]

    def tool_rows(self, run_id):
        return [row for row in self.events(run_id)["events"] if row["type"] == "tool"]

    def body(self, row):
        """An event's own fields, without the sequence stamp the log adds."""
        return {key: value for key, value in row.items() if key not in ("seq", "at")}

    def meta(self, run_id):
        return self.events(run_id)["events"][0]

    def wait_thread(self, thread_id, run_id, rows=1, timeout=15.0):
        """A finished run writes its transcript just after the terminal event, so a reopened
        session polls for it instead of reading a thread that is still being saved."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            thread = self.request(f"/api/agent/threads?thread_id={thread_id}")[1]["thread"]
            if len(thread["messages"]) >= rows and thread["runs"] and thread["runs"][-1] == run_id:
                return thread
            time.sleep(0.05)
        seen = self.request(f"/api/agent/threads?thread_id={thread_id}")[1]["thread"]
        self.fail(f"thread {thread_id} never recorded run {run_id}: "
                  f"rows={len(seen['messages'])} roles={[r['role'] for r in seen['messages']]} "
                  f"runs={seen['runs']} notices={seen.get('notices')} "
                  f"transport={TRANSPORT_ERRORS[-3:]}")

    # -- a run without an attached client ----------------------------------
    def test_a_run_answers_and_persists_after_the_client_stops_reading(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="When is the deploy?")
        self.assertEqual(started["session_id"], started["thread_id"])
        # A plain prompt carries no tools until the run asks for them; the meta event is
        # where a re-attaching client learns which of the two it is rendering.
        self.assertTrue(self.meta(started["run_id"])["agent"])
        self.assertFalse(self.meta(started["run_id"])["agent_tools"])
        self.assertFalse(self.meta(started["run_id"])["agent_memory"])
        self.assertFalse(self.meta(started["run_id"])["agent_sensitive"])
        finished = self.wait_state(started["run_id"], "completed")
        self.assertEqual(finished["answer"], ANSWER)
        self.assertEqual(self.request("/api/status")[1]["agent"]["active"], 0)
        thread = self.wait_thread(started["thread_id"], started["run_id"], rows=2)
        self.assertEqual([row["role"] for row in thread["messages"]], ["user", "assistant"])
        # The saved row is the reopened thread's only durable record of its switches.
        self.assertFalse(thread["messages"][-1]["tools_on"])
        self.assertFalse(thread["messages"][-1]["memory_on"])
        self.assertFalse(thread["messages"][-1]["sensitive_on"])
        self.assertEqual(thread["title"], "When is the deploy?")
        self.assertEqual(thread["runs"], [started["run_id"]])
        self.assertEqual(thread["messages"][-1]["state"], "completed")

    def test_a_saved_answer_keeps_the_accounting_of_the_turn_that_produced_it(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="When is the deploy?")
        meta = self.meta(started["run_id"])
        self.wait_state(started["run_id"], "completed")
        row = self.wait_thread(started["thread_id"], started["run_id"], rows=2)["messages"][-1]
        # Reopening a session must show what the live stream showed: who answered, what it
        # read and what it cost. A transcript without them cannot be cited later.
        self.assertEqual(row["run_id"], started["run_id"])
        self.assertEqual(row["responder"], meta["provider"])
        self.assertEqual(row["model"], meta["model"])
        self.assertEqual(row["reasons"], meta["reasons"])
        self.assertEqual(row["recall"], meta["memory"].get("recall", ""))
        self.assertEqual(row["context_tokens"], meta["context_tokens"])
        self.assertEqual(row["usage"]["input_tokens"], 900)

    def test_an_agent_transcript_is_not_personal_memory(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="Recall the fixture phrase plumline.")
        self.wait_state(started["run_id"], "completed")
        self.assertFalse(started["memory"].get("nodes"))
        code, found = self.request("/api/search?q=plumline")
        self.assertEqual(code, 200, found)
        self.assertNotIn("plumline", json.dumps(found))

    def test_events_replay_by_cursor_and_report_the_closed_log(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="Say the thing.")
        self.wait_state(started["run_id"], "completed")
        first = self.events(started["run_id"])
        self.assertEqual(first["events"][0]["type"], "meta")
        self.assertTrue(first["events"][0]["agent"])
        self.assertIn("end", [row["type"] for row in first["events"]])
        self.assertTrue(first["closed"])
        self.assertEqual(first["state"], "completed")
        self.assertEqual(first["gap"], False)
        # A client that has read everything gets nothing new, rather than a re-delivery.
        tail = self.events(started["run_id"], cursor=first["cursor"], wait=60)
        self.assertEqual(tail["events"], [])
        self.assertEqual(tail["cursor"], first["cursor"])
        self.assertTrue(tail["closed"])

    def test_an_unknown_run_reads_as_unknown_instead_of_a_stalled_stream(self):
        body = self.events("aaaaaaaaaaaaaaaa")
        self.assertEqual(body["events"], [])
        self.assertTrue(body["unknown"])
        self.assertTrue(body["closed"])

    def test_the_run_starts_on_the_saved_responder_with_local_models_off(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="When is the deploy?", use_tools=True)
        self.wait_state(started["run_id"], "completed")
        self.assertFalse(self.request("/api/status")[1]["models_enabled"])
        self.assertEqual(started["local_only"], False)
        self.assertEqual(started["personality"]["mode"], "default")
        self.assertEqual(VENDOR_POSTS[0]["model"], "gemini-flash")
        # The saved responder carries AIDA tools while no weights are resident: the Local
        # models switch owns loading weights, never whether this run may use tools.
        self.assertIn("file_read", [row["function"]["name"] for row in VENDOR_POSTS[0]["tools"]])
        self.assertNotIn(API_KEY, json.dumps(self.request("/api/agent/runs")[1]))

    def test_the_same_request_id_starts_one_run_even_when_posted_twice(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="Say the thing.", request_id="shared-button-press")
        second = self.start_run(prompt="Say the thing.", request_id="shared-button-press")
        self.assertEqual(second["run_id"], first["run_id"])
        self.wait_state(first["run_id"], "completed")
        self.assertEqual(len(VENDOR_POSTS), 1)

    def test_a_run_counts_tokens_once_without_storing_the_conversation(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        self.start_run(prompt="When is the deploy?")
        self.wait_state(self.request("/api/agent/runs")[1]["runs"][-1]["run_id"], "completed")
        code, usage = self.request("/api/inference/usage")
        self.assertEqual(code, 200, usage)
        metered = usage["metered"]
        self.assertEqual(metered["requests"], 1)
        self.assertEqual(metered["models"], ["gemini-flash"])
        rows = [json.loads(line) for line in
                (self.root / "model-usage.jsonl").read_text().splitlines() if line.strip()]
        self.assertEqual(len(rows), 1, rows)
        text = json.dumps(rows)
        for secret in (API_KEY, "When is the deploy", ANSWER):
            self.assertNotIn(secret, text)

    def ledger_rows(self):
        return [json.loads(line) for line in
                (self.root / "model-usage.jsonl").read_text().splitlines() if line.strip()]

    def choose_plan(self, notice: str = SPENT_PLAN_NOTICE):
        real = self.server.codex
        self.server.codex = StubCodex(real, notice)
        self.addCleanup(setattr, self.server, "codex", real)
        code, body = self.request("/api/settings/models", {"workspace_generation": self.generation,
                                                           "provider": "codex"})
        self.assertEqual(code, 200, body)
        return self.server.codex

    def test_a_plan_turn_records_its_own_row(self):
        # Two plan rows are two people's subscriptions, so a spend line has to say which one paid.
        codex = self.choose_plan("")
        started = self.start_run(prompt="Say the thing.")
        self.wait_state(started["run_id"], "completed")
        rows = self.ledger_rows()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual([rows[0]["provider"], rows[0]["account"]], ["codex", StubPlanTurn.account_id])
        self.assertEqual(rows[0]["group"], "plan")
        self.assertEqual(len(codex.asks), 1)

    def test_a_refused_plan_turn_is_still_attributed(self):
        # A turn that never reached the model reports no metrics, so only the run's binding can say
        # whose plan was asked. This is the row he reads after a spent-plan failure.
        self.choose_plan()
        started = self.start_run(prompt="Say the thing.")
        self.wait_state(started["run_id"], "failed")
        rows = self.ledger_rows()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]["outcome"], "failed")
        self.assertEqual(rows[0]["account"], StubPlanTurn.account_id)
        self.assertEqual(rows[0]["input_tokens"], 0)

    # -- tools -------------------------------------------------------------
    def test_a_tool_call_reads_the_folder_and_returns_its_text_to_the_model(self):
        VENDOR_TURNS.append(tool_turn(("file_read", {"path": "notes.txt"})))
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="Read the note.", use_tools=True)
        self.wait_state(started["run_id"], "completed")
        self.assertEqual([(row["tool"], row["status"]) for row in self.tool_rows(started["run_id"])],
                         [("file_read", "running"), ("file_read", "done")])
        self.assertEqual(self.snapshot(started["run_id"])["tools"][0]["status"], "done")
        second = VENDOR_POSTS[1]
        self.assertEqual([row["role"] for row in second["messages"]][-2:], ["assistant", "tool"])
        self.assertIn(NOTE, second["messages"][-1]["content"])

    def test_a_read_outside_the_granted_folder_fails_without_touching_the_disk(self):
        VENDOR_TURNS.append(tool_turn(("file_read", {"path": str(Path.home() / ".zshrc")})))
        VENDOR_POSTS.clear()
        started = self.start_run(prompt="Read my shell file.", use_tools=True)
        row = self.wait_state(started["run_id"], "completed", "failed")
        self.assertEqual(row["tools"][0]["status"], "error")
        self.assertIn("outside the granted project", row["tools"][0]["summary"])

    def test_an_edit_parks_until_the_answer_arrives_then_applies(self):
        VENDOR_TURNS.append(tool_turn(("code_edit_propose",
                                       {"path": "notes.txt", "old_text": "Thursday", "new_text": "Friday"})))
        VENDOR_TURNS.append(text_turn("Changed to Friday."))
        started = self.start_run(prompt="Move the deploy.", use_tools=True)
        parked = self.wait_state(started["run_id"], "waiting_approval")
        self.assertEqual(parked["state"], "waiting_approval")
        approval = next(row for row in self.events(started["run_id"])["events"] if row["type"] == "approval")
        self.assertEqual(approval["tool"], "code_edit_propose")
        self.assertIn("-The fixture note says the deploy is on Thursday.", approval["diff"])
        self.assertIn("+The fixture note says the deploy is on Friday.", approval["diff"])
        code, decided = self.request("/api/agent/approval", {
            "run_id": started["run_id"], "approval_id": approval["approval_id"], "approved": True,
            "workspace_generation": self.generation})
        self.assertEqual(code, 200, decided)
        self.assertTrue(decided["resolved"])
        self.wait_state(started["run_id"], "completed")
        self.assertIn("Friday", (self.project / "notes.txt").read_text())
        self.assertIsNone(self.snapshot(started["run_id"])["pending_approval"])
        self.assertIn("approval_resolved", self.types(started["run_id"]))

    def test_a_denied_edit_is_reported_and_the_file_stays_as_it_was(self):
        VENDOR_TURNS.append(tool_turn(("code_edit_propose",
                                       {"path": "notes.txt", "old_text": "Thursday", "new_text": "Friday"})))
        VENDOR_TURNS.append(text_turn("Left alone."))
        started = self.start_run(prompt="Move the deploy.", use_tools=True)
        self.wait_state(started["run_id"], "waiting_approval")
        approval = next(row for row in self.events(started["run_id"])["events"] if row["type"] == "approval")
        code, decided = self.request("/api/agent/approval", {
            "run_id": started["run_id"], "approval_id": approval["approval_id"], "approved": False,
            "workspace_generation": self.generation})
        self.assertEqual(code, 200, decided)
        self.wait_state(started["run_id"], "completed")
        self.assertEqual((self.project / "notes.txt").read_text(), NOTE + "\n")
        self.assertEqual([(row["tool"], row["status"]) for row in self.tool_rows(started["run_id"])],
                         [("code_edit_propose", "running"), ("code_edit_propose", "denied")])
        self.assertIn("did not approve", VENDOR_POSTS[1]["messages"][-1]["content"])

    def test_an_approval_answer_for_a_finished_run_is_refused(self):
        code, body = self.request("/api/agent/approval", {
            "run_id": "aaaaaaaaaaaaaaaa", "approval_id": "deadbeefdeadbeef", "approved": True,
            "workspace_generation": self.generation})
        self.assertEqual(code, 200, body)
        self.assertFalse(body["resolved"])
        self.assertIsNone(body["run"])
        code, body = self.request("/api/agent/approval", {
            "run_id": "not an id", "approval_id": "deadbeefdeadbeef", "approved": True,
            "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)

    # -- shared surfaces and the native handoff ----------------------------
    def test_only_the_app_can_report_what_is_shared_on_this_mac(self):
        code, body = self.request("/api/agent/targets", {"browser": "tab-1",
                                                        "workspace_generation": self.generation})
        self.assertEqual(code, 403, body)
        self.assertIn("Only the AIDA app", body["error"])
        self.assertEqual(self.share(browser="tab-1")["shared"], {"browser": "tab-1"})
        code, body = self.request("/api/agent/targets", {"browser": "tab-1", "screen": "whole-display",
                                                         "workspace_generation": self.generation}, desktop=True)
        self.assertEqual(code, 400, body)
        self.assertIn("only the targets it can see", body["error"])
        # Releasing a surface is publishing without it.
        self.assertEqual(self.share(browser=None)["shared"], {})

    def test_a_shared_tab_is_steered_through_the_wrapper_and_back(self):
        self.enable_tools(browser_use=True)
        self.share(browser="tab-1")
        VENDOR_TURNS.append(tool_turn(("browser_inspect", {})))
        VENDOR_TURNS.append(text_turn("The tab shows a staging error."))
        started = self.start_run(prompt="Look at my tab.", use_tools=True, native_targets={"browser": "tab-1"})
        self.assertIn("You are at this Mac.", " ".join(started["reasons"]))
        self.wait_state(started["run_id"], "waiting_approval")
        approval = next(row for row in self.events(started["run_id"])["events"] if row["type"] == "approval")
        self.request("/api/agent/approval", {"run_id": started["run_id"], "approval_id": approval["approval_id"],
                                             "approved": True, "workspace_generation": self.generation})
        self.wait_state(started["run_id"], "running")
        code, claimed = self.request("/api/agent/native", {"action": "take", "run_id": started["run_id"],
                                                           "workspace_generation": self.generation})
        self.assertEqual(code, 200, claimed)
        operation = claimed["operation"]
        self.assertEqual(operation["tool"], "browser_inspect")
        # The wrapper needs to know which surface to steer, not merely that something is due.
        self.assertEqual(operation["target_id"], "tab-1")
        self.assertEqual(operation["request_id"], started["run_id"])
        self.assertEqual(operation["args"], {})
        self.assertTrue(operation["deadline_ms"] > int(time.time() * 1000))
        # One operation, one claim: a second wrapper must not act on the same action.
        second = self.request("/api/agent/native", {"action": "take", "run_id": started["run_id"],
                                                    "workspace_generation": self.generation})
        self.assertIsNone(second[1]["operation"])
        code, done = self.request("/api/agent/native", {
            "action": "complete", "run_id": started["run_id"], "operation_id": operation["operation_id"],
            "result": {"ok": True, "text": "Staging is red on build 44."}, "workspace_generation": self.generation})
        self.assertEqual(code, 200, done)
        self.assertTrue(done["completed"])
        self.wait_state(started["run_id"], "completed")
        self.assertEqual(self.body(self.tool_rows(started["run_id"])[-1]),
                         {"type": "tool", "request_id": started["run_id"], "tool": "browser_inspect",
                          "title": "Read browser tab", "status": "done"})
        self.assertIn("Staging is red on build 44.", VENDOR_POSTS[1]["messages"][-1]["content"])

    def test_a_handoff_result_from_a_stale_workspace_is_refused(self):
        # The wrapper reads the scope each beat; a completion written against an older one must not
        # resolve an action, or a reopened vault could accept a result meant for dead records.
        self.enable_tools(browser_use=True)
        self.share(browser="tab-1")
        VENDOR_TURNS.append(tool_turn(("browser_inspect", {})))
        VENDOR_TURNS.append(text_turn("The tab shows a staging error."))
        started = self.start_run(prompt="Look at my tab.", use_tools=True, native_targets={"browser": "tab-1"})
        self.wait_state(started["run_id"], "waiting_approval")
        approval = next(row for row in self.events(started["run_id"])["events"] if row["type"] == "approval")
        self.request("/api/agent/approval", {"run_id": started["run_id"], "approval_id": approval["approval_id"],
                                             "approved": True, "workspace_generation": self.generation})
        self.wait_state(started["run_id"], "running")
        _, claimed = self.request("/api/agent/native", {"action": "take", "run_id": started["run_id"],
                                                        "workspace_generation": self.generation})
        operation = claimed["operation"]
        refused = self.request("/api/agent/native", {
            "action": "complete", "run_id": started["run_id"], "operation_id": operation["operation_id"],
            "result": {"ok": True, "text": "a result from an earlier workspace"},
            "workspace_generation": "0" * 32})
        self.assertEqual(refused[0], 409, refused[1])
        self.assertTrue(refused[1].get("workspace_changed"))
        parked = self.request("/api/agent/runs")[1]["runs"][0]["waiting_native"]
        self.assertEqual(parked["tool"], "browser_inspect")
        self.assertIs(parked["claimed"], True)
        self.assertNotIn("earlier workspace", json.dumps(VENDOR_POSTS))
        self.request("/api/agent/native", {
            "action": "complete", "run_id": started["run_id"], "operation_id": operation["operation_id"],
            "result": {"ok": True, "text": "Staging is red on build 44."}, "workspace_generation": self.generation})
        self.wait_state(started["run_id"], "completed")

    def test_a_target_the_app_has_not_shared_never_reaches_the_tool(self):
        self.enable_tools(browser_use=True)
        VENDOR_TURNS.append(tool_turn(("browser_inspect", {})))
        started = self.start_run(prompt="Look at my tab.", use_tools=True, native_targets={"browser": "tab-9"})
        self.assertIn("No browser is shared on this Mac right now.", started["reasons"])
        row = self.wait_state(started["run_id"], "completed", "failed")
        self.assertNotIn("browser_inspect", [tool["tool"] for tool in row["tools"]])
        self.assertEqual(self.request("/api/agent/native", {"action": "take", "run_id": started["run_id"],
                                                            "workspace_generation": self.generation})[1]["operation"],
                         None)

    def test_a_closed_lid_withdraws_shared_surfaces_over_http(self):
        self.enable_tools(browser_use=True)
        self.share(browser="tab-1")
        original = agent_service.clamshell_open
        agent_service.clamshell_open = lambda: False
        self.addCleanup(setattr, agent_service, "clamshell_open", original)
        VENDOR_TURNS.append(tool_turn(("browser_inspect", {})))
        started = self.start_run(prompt="Look at my tab.", use_tools=True, native_targets={"browser": "tab-1"})
        self.assertIn("The lid is closed", " ".join(started["reasons"]))
        row = self.wait_state(started["run_id"], "completed", "failed")
        self.assertNotIn("browser_inspect", [tool["tool"] for tool in row["tools"]])
        self.assertIsNone(self.request("/api/agent/native", {
            "action": "take", "run_id": started["run_id"], "workspace_generation": self.generation})[1]["operation"])

    def test_a_shared_window_counts_for_the_computer_surface_only(self):
        self.share(computer="win-1")
        self.assertEqual(self.share(browser="tab-1", computer="win-1")["shared"],
                         {"browser": "tab-1", "computer": "win-1"})

    # -- the accessibility control tier ------------------------------------
    WINDOW_TEXT = ('c1 Button "New Note" @112,160 88x24\n'
                   'c2 TextArea "Note body" @120,240 760x400')

    def approve(self, run_id):
        """Resolve the approval a run is parked on and hand back its own event, so the sentence the
        user was shown can be asserted. The next park can arrive before "running" is ever observable,
        so this deliberately does not wait for a state the run may pass straight through."""
        row = self.wait_state(run_id, "waiting_approval")
        approval = dict(row["pending_approval"])
        code, body = self.request("/api/agent/approval", {"run_id": run_id, "approval_id": approval["approval_id"],
                                                         "approved": True, "workspace_generation": self.generation})
        self.assertEqual(code, 200, body)
        return approval

    def complete(self, run_id, result):
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            _, claimed = self.request("/api/agent/native", {"action": "take", "run_id": run_id,
                                                            "workspace_generation": self.generation})
            if claimed["operation"]:
                break
            time.sleep(0.05)
        else:
            self.fail(f"run {run_id} parked no native action for its approved step")
        operation = claimed["operation"]
        code, done = self.request("/api/agent/native", {
            "action": "complete", "run_id": run_id, "operation_id": operation["operation_id"],
            "result": result, "workspace_generation": self.generation})
        self.assertEqual(code, 200, done)
        return operation

    def test_a_window_is_read_as_controls_with_no_picture_and_no_vision(self):
        # The fixture responder declares tools but not images: the control tier must still be offered,
        # because a list of named controls costs text, not a screenshot.
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        VENDOR_TURNS.append(tool_turn(("computer_inspect", {})))
        VENDOR_TURNS.append(tool_turn(("computer_press", {"ref": "c1"})))
        VENDOR_TURNS.append(text_turn("I opened a new note."))
        started = self.start_run(prompt="Add a note.", use_tools=True, native_targets={"computer": "win-1"})
        self.approve(started["run_id"])
        advertised = [row["function"]["name"] for row in VENDOR_POSTS[0]["tools"]]
        self.assertIn("computer_inspect", advertised)
        self.assertIn("computer_press", advertised)
        self.assertIn("computer_write", advertised)
        self.assertNotIn("computer_screenshot", advertised)
        operation = self.complete(started["run_id"], {"ok": True, "name": "Notes", "controls": 2, "more": False,
                                                     "frame": [12, 40, 900, 600], "text": self.WINDOW_TEXT})
        self.assertEqual([operation["tool"], operation["target_id"]], ["computer_inspect", "win-1"])
        # A press approval has to name the thing it will press; a bare id would be consent blind.
        press = self.approve(started["run_id"])
        self.assertEqual([press["tool"], press["title"]], ["computer_press", "Press window control"])
        self.assertIn('Button "New Note"', press["detail"])
        self.complete(started["run_id"], {"ok": True, "control": "New Note"})
        row = self.wait_state(started["run_id"], "completed")
        self.assertIn("c1 Button", VENDOR_POSTS[1]["messages"][-1]["content"])
        self.assertIn("TextArea", VENDOR_POSTS[1]["messages"][-1]["content"])
        # The read is what the window looked like once: it reaches the model and the live transcript,
        # never the roster a poller reads nor the thread that outlives the turn.
        self.assertNotIn("TextArea", json.dumps(row["tools"]))
        self.assertIn("2 controls", json.dumps(row["tools"]))
        saved = self.wait_thread(started["thread_id"], started["run_id"], rows=2)
        self.assertNotIn("TextArea", json.dumps(saved["messages"]))

    def test_a_window_write_approval_names_the_field_and_the_text(self):
        # An approval is consent, so it has to be legible without opening the model's turn: the card
        # states which control receives text and what that text is, and the step list keeps the
        # same titles after the run finishes.
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        VENDOR_TURNS.append(tool_turn(("computer_inspect", {})))
        VENDOR_TURNS.append(tool_turn(("computer_write", {"ref": "c2", "text": "two percent milk"})))
        VENDOR_TURNS.append(text_turn("Typed it in."))
        started = self.start_run(prompt="Type the shopping list.", use_tools=True,
                                native_targets={"computer": "win-1"})
        self.approve(started["run_id"])
        self.complete(started["run_id"], {"ok": True, "name": "Notes", "controls": 2, "more": False,
                                         "frame": [12, 40, 900, 600], "text": self.WINDOW_TEXT})
        write = self.approve(started["run_id"])
        self.assertEqual([write["tool"], write["title"]], ["computer_write", "Type in window field"])
        self.assertIn('TextArea "Note body"', write["detail"])
        self.assertIn("\n\ntwo percent milk", write["detail"])
        self.complete(started["run_id"], {"ok": True, "control": "two percent milk", "typed": 16})
        row = self.wait_state(started["run_id"], "completed")
        self.assertEqual([tool["title"] for tool in row["tools"]],
                         ["Read window controls", "Type in window field"])

    def test_a_control_action_without_a_read_is_refused_before_it_asks(self):
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        VENDOR_TURNS.append(tool_turn(("computer_press", {"ref": "c1"})))
        VENDOR_TURNS.append(text_turn("Let me read it first."))
        started = self.start_run(prompt="Press the first button.", use_tools=True,
                                native_targets={"computer": "win-1"})
        row = self.wait_state(started["run_id"], "completed")
        self.assertIn("Read the shared window", json.dumps(row["tools"]))
        self.assertNotIn("approval", self.types(started["run_id"]))
        self.assertIsNone(self.request("/api/agent/native", {"action": "take", "run_id": started["run_id"],
                                                            "workspace_generation": self.generation})[1]["operation"])
        self.assertEqual([post for post in VENDOR_POSTS if "New Note" in json.dumps(post)], [])

    def enable_vision_responder(self):
        """Point the run at a metered fixture that declares both tools and images. The key is written to
        the loopback vendor only, and no real host is ever addressed."""
        self.request("/api/settings/endpoints", {
            "action": "add", "id": "seeing", "workspace_generation": self.generation,
            "config": {"preset": "gemini", "label": "Seeing Fixture", "model": "gemini-flash",
                       "base_url": self.vendor_url, "key_env": "AIDA_FIXTURE_KEY_NEVER_SET",
                       "agent_tools": True, "agent_vision": True}})
        self.request("/api/settings/endpoints", {"action": "key", "id": "seeing", "key": API_KEY,
                                                 "workspace_generation": self.generation})
        self.assertEqual(self.request("/api/settings/models", {
            "workspace_generation": self.generation, "provider": "endpoint:seeing",
            "model": "gemini-flash"})[0], 200)

    def test_the_picture_tier_only_arrives_with_a_responder_that_sees(self):
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        self.enable_vision_responder()
        VENDOR_TURNS.append(text_turn("I can be shown a window."))
        started = self.start_run(prompt="Look at my window.", use_tools=True, native_targets={"computer": "win-1"})
        self.wait_state(started["run_id"], "completed")
        advertised = [row["function"]["name"] for row in VENDOR_POSTS[0]["tools"]]
        self.assertIn("computer_screenshot", advertised)
        self.assertIn("computer_inspect", advertised)

    def test_a_window_picture_reaches_the_model_and_stays_out_of_the_thread(self):
        # A screenshot is the one tool result that is not text: it has to arrive as an image part, and
        # its base64 must not be stored anywhere the turn outlives — neither the polled roster nor the
        # encrypted thread — because a window picture is somebody else's screen, not a memory.
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        self.enable_vision_responder()
        VENDOR_TURNS.append(tool_turn(("computer_screenshot", {})))
        VENDOR_TURNS.append(text_turn("There is a red map pin."))
        started = self.start_run(prompt="What is in my window?", use_tools=True,
                                 native_targets={"computer": "win-1"})
        card = self.approve(started["run_id"])
        self.assertEqual([card["tool"], card["title"]], ["computer_screenshot", "Capture shared window"])
        self.complete(started["run_id"], {"ok": True, "name": "Maps", "image_base64": WINDOW_PNG,
                                          "bytes": len(WINDOW_PNG)})
        self.wait_state(started["run_id"], "completed")
        carried = [row for row in VENDOR_POSTS[1]["messages"]
                   if isinstance(row.get("content"), list) and any(
                       isinstance(part, dict) and part.get("type") == "image_url" for part in row["content"])]
        self.assertEqual(len(carried), 1, "the picture never became an image part for the responder")
        # An OpenAI tool message is text-only, so the picture rides in the next turn and says what it is.
        self.assertEqual(carried[0]["role"], "user")
        self.assertIn("computer_screenshot", json.dumps(carried[0]["content"][0]))
        self.assertIn(WINDOW_PNG, json.dumps(carried[0]))
        row = self.wait_state(started["run_id"], "completed")
        self.assertNotIn(WINDOW_PNG, json.dumps(row["tools"]))
        self.assertIn("Capture shared window", json.dumps(row["tools"]))
        saved = self.wait_thread(started["thread_id"], started["run_id"], rows=2)
        self.assertNotIn(WINDOW_PNG, json.dumps(saved["messages"]))

    def test_a_menu_only_read_is_pressable_and_says_so(self):
        # macOS withholds some windows entirely, so AIDA is left with the menu bar. A menu list is still
        # a control list: its refs must register for a press, and the step must not claim it read the
        # window's controls when it read its menus.
        self.enable_tools(computer_use=True)
        self.share(computer="win-1")
        VENDOR_TURNS.append(tool_turn(("computer_inspect", {})))
        VENDOR_TURNS.append(tool_turn(("computer_press", {"ref": "m2"})))
        VENDOR_TURNS.append(text_turn("Opened the menu."))
        started = self.start_run(prompt="Show me the export command.", use_tools=True,
                                 native_targets={"computer": "win-1"})
        self.approve(started["run_id"])
        self.complete(started["run_id"], {
            "ok": True, "name": "Preview", "controls": 2, "more": False, "source": "menus",
            "frame": [12, 40, 900, 600],
            "text": 'Menus of Preview — the window itself gave AIDA no controls:\n'
                    'm1 Menu "File" @30,8 40x20\nm2 Menu "Export" @74,8 52x20',
            "control_labels": [{"ref": "m1", "label": 'Menu "File"'},
                               {"ref": "m2", "label": 'Menu "Export"'}]})
        press = self.approve(started["run_id"])
        self.assertEqual([press["tool"], press["title"]], ["computer_press", "Press window control"])
        self.assertIn('Menu "Export"', press["detail"])
        self.complete(started["run_id"], {"ok": True, "control": "Export"})
        row = self.wait_state(started["run_id"], "completed")
        self.assertIn("2 menu entries", json.dumps(row["tools"]))
        # The wrapper's private label list is for the approval card; the model reads the same text the
        # person sees, without a second copy of every label.
        read_back = [row for row in VENDOR_POSTS[1]["messages"] if row.get("role") == "tool"][-1]
        self.assertNotIn("control_labels", read_back["content"])
        self.assertIn('Menu "Export"', json.loads(read_back["content"])["text"])

    # -- stopping ----------------------------------------------------------
    def test_a_live_run_stops_on_request_and_the_log_closes_at_that_state(self):
        VENDOR_TURNS.append(SLEEP_TURN)
        started = self.start_run(prompt="Take your time.")
        self.wait_state(started["run_id"], "running")
        code, stopped = self.request("/api/agent/stop", {"run_id": started["run_id"],
                                                         "workspace_generation": self.generation})
        self.assertEqual(code, 200, stopped)
        self.assertTrue(stopped["stopped"])
        final = self.wait_state(started["run_id"], "stopped", timeout=20)
        self.assertEqual(self.body(self.events(started["run_id"])["events"][-1]),
                         {"type": "end", "state": "stopped", "request_id": started["run_id"]})
        self.assertEqual(final["answer"], "")
        self.assertFalse(self.request("/api/agent/stop", {"run_id": started["run_id"],
                                                          "workspace_generation": self.generation})[1]["stopped"])

    def test_a_thread_rebuilt_from_the_vault_never_reads_as_a_turn_in_progress(self):
        """A durable row lands only with a terminal state, so a dead process cannot leave a busy thread.

        A turn that was in flight when the process went away has no saved row at all: its prompt and
        its partial answer leave with it. That is what keeps a reopened session able to start a run
        rather than queueing every later prompt behind a turn nothing owns.
        """
        terminal = {"completed", "failed", "stopped", "interrupted"}
        VENDOR_TURNS.append(SLEEP_TURN)
        started = self.start_run(prompt="Take your time.")
        self.wait_state(started["run_id"], "running")
        in_flight = self.request(f"/api/agent/threads?thread_id={started['thread_id']}")[1]["thread"]
        self.assertEqual([row for row in in_flight["messages"] if row.get("run_id") == started["run_id"]], [])
        self.request("/api/agent/stop", {"run_id": started["run_id"], "workspace_generation": self.generation})
        self.wait_state(started["run_id"], "stopped", timeout=20)
        saved = self.wait_thread(started["thread_id"], started["run_id"], rows=2)["messages"]
        self.assertEqual(saved[-1]["state"], "stopped")
        self.assertEqual({row.get("state") for row in saved if row["role"] == "assistant"} <= terminal, True)

    def test_stop_all_ends_every_live_run(self):
        VENDOR_TURNS.append(SLEEP_TURN)
        started = self.start_run(prompt="Take your time.")
        self.wait_state(started["run_id"], "running")
        code, body = self.request("/api/agent/stop-all", {"workspace_generation": self.generation})
        self.assertEqual(code, 200, body)
        self.assertEqual(body["stopped"], 1)
        self.wait_state(started["run_id"], "stopped", timeout=20)
        self.assertEqual(self.request("/api/agent/status")[1]["active"], 0)

    def test_only_the_process_can_tear_the_workspace_down_and_that_stops_live_runs(self):
        VENDOR_TURNS.append(SLEEP_TURN)
        started = self.start_run(prompt="Take your time.")
        self.wait_state(started["run_id"], "running")
        # A page cannot ask for a lock any more; that is what made runs vanish behind
        # a passphrase ceremony. Closing the workspace is the process's own act.
        self.assertEqual(self.request("/api/vault/lock", {})[0], 400)
        self.assertTrue(self.server.vault.unlocked)
        self.server.close_vault()
        # Closing revoked this browser session, so reading the run needs a fresh one.
        self.request("/api/vault/unlock", {"passphrase": "Disposable fictional agent fixture only"})
        self.csrf = self.request("/api/status")[1]["csrf"]
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        self.wait_state(started["run_id"], "stopped", timeout=20)
        self.assertEqual(self.request("/api/agent/status")[1]["active"], 0)

    # -- gates and scopes --------------------------------------------------
    def test_agent_routes_reject_a_window_from_another_session(self):
        code, body = self.request("/api/agent/run", {"prompt": "Hi", "workspace_generation": "someone-else"})
        self.assertEqual(code, 409, body)
        self.assertTrue(body.get("workspace_changed"))
        code, body = self.request("/api/agent/stop", {"run_id": "aaaaaaaaaaaaaaaa",
                                                      "workspace_generation": "someone-else"})
        self.assertEqual(code, 409, body)
        code, body = self.request("/api/agent/targets", {"browser": "tab-1", "workspace_generation": "someone-else"},
                                  desktop=True)
        self.assertEqual(code, 409, body)
        self.assertEqual(VENDOR_POSTS, [])

    def test_protected_memory_still_needs_the_hosted_permission(self):
        self.request("/api/settings/models", {"workspace_generation": self.generation,
                                              "provider": "endpoint:fixture", "model": "gemini-flash",
                                              "include_protected": False})
        code, body = self.request("/api/agent/run", {"prompt": "Anything private?", "use_memory": True,
                                                     "include_sensitive": True, "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("Protected memory stays on this machine", body["error"])
        self.assertEqual(VENDOR_POSTS, [])
        self.enable_tools()
        self.request("/api/settings/models", {"workspace_generation": self.generation, "include_protected": True})
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="Anything private?", use_tools=True, use_memory=True,
                                 include_sensitive=True)
        self.wait_state(started["run_id"], "completed")
        self.assertTrue(started["protected_permission"])
        # The switches a run actually used are its own record, so a reopened thread restores
        # Memory and Protected the way it already restores Tools.
        meta = self.meta(started["run_id"])
        self.assertTrue(meta["agent_memory"])
        self.assertTrue(meta["agent_sensitive"])
        thread = self.wait_thread(started["thread_id"], started["run_id"], rows=2)
        self.assertTrue(thread["messages"][-1]["tools_on"])
        self.assertTrue(thread["messages"][-1]["memory_on"])
        self.assertTrue(thread["messages"][-1]["sensitive_on"])

    def test_a_run_refuses_a_model_the_vendor_does_not_list(self):
        # Typing an id is allowed in Settings; the turn is what has to be refused,
        # because only the vendor's own listing decides what exists.
        code, listed = self.request("/api/settings/models", {"workspace_generation": self.generation,
                                                             "model": "not-listed-here"})
        self.assertEqual(code, 200, listed)
        code, body = self.request("/api/agent/run", {"prompt": "Hi", "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("does not list that model", body["error"])
        self.assertEqual([post for post in VENDOR_POSTS if "messages" in post], [])
        self.request("/api/settings/models", {"workspace_generation": self.generation, "model": "gemini-flash"})

    def test_a_tool_run_is_refused_when_the_responder_cannot_carry_tools(self):
        # A row with agent_tools off is answered in plain text; it must be refused before the run
        # starts rather than billed a turn that could never edit a file or run a command.
        self.request("/api/settings/endpoints", {
            "action": "add", "id": "quiet", "workspace_generation": self.generation,
            "config": {"preset": "gemini", "label": "Quiet Vendor", "model": "gemini-flash",
                       "base_url": self.vendor_url, "key_env": "AIDA_QUIET_KEY_NEVER_SET",
                       "agent_tools": False}})
        self.request("/api/settings/endpoints", {"action": "key", "id": "quiet", "key": API_KEY,
                                                 "workspace_generation": self.generation})
        code, body = self.request("/api/settings/models", {"workspace_generation": self.generation,
                                                           "provider": "endpoint:quiet", "model": "gemini-flash"})
        self.assertEqual(code, 200, body)
        asked = len(VENDOR_POSTS)
        code, body = self.request("/api/agent/run", {"prompt": "Rename a file", "use_tools": True,
                                                     "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("cannot carry AIDA tools", body["error"])
        self.assertEqual(len(VENDOR_POSTS), asked, "a refused tool run still reached the vendor")
        self.assertEqual(self.request("/api/agent/runs")[1]["runs"], [], "the refusal left a run behind")
        code, body = self.request("/api/agent/run", {"prompt": "Just say hello",
                                                     "workspace_generation": self.generation})
        self.assertEqual(code, 200, body)
        self.wait_state(body["run_id"], "completed")

    def test_a_run_needs_a_prompt_and_only_documented_options(self):
        code, body = self.request("/api/agent/run", {"workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("prompt or a message list", body["error"])
        code, body = self.request("/api/agent/run", {"prompt": "Hi", "temperature": 2,
                                                     "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("Unknown agent run option", body["error"])
        code, body = self.request("/api/agent/run", {"prompt": "Hi", "native_targets": {"screen": "display"},
                                                     "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("browser", body["error"])
        code, body = self.request("/api/agent/events?run_id=aaaaaaaaaaaaaaaa&cursor=-4")
        self.assertEqual(code, 400, body)
        self.assertIn("cannot be negative", body["error"])

    def test_a_run_without_tools_keeps_every_local_file_alone(self):
        VENDOR_TURNS.append(tool_turn(("file_read", {"path": "notes.txt"})))
        VENDOR_POSTS.clear()
        started = self.start_run(prompt="Read the note.")
        self.wait_state(started["run_id"], "completed", "failed")
        self.assertEqual(self.snapshot(started["run_id"])["tools"], [])
        self.assertNotIn("tools", VENDOR_POSTS[0])

    # -- threads -----------------------------------------------------------
    def test_a_thread_resumes_with_its_own_history(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="When is the deploy?")
        self.wait_state(first["run_id"], "completed")
        VENDOR_TURNS.append(text_turn("Right, Thursday then."))
        second = self.start_run(prompt="And after that?", thread_id=first["thread_id"])
        self.wait_state(second["run_id"], "completed")
        self.assertEqual(second["thread_id"], first["thread_id"])
        resumed = VENDOR_POSTS[1]["messages"]
        self.assertEqual([row["role"] for row in resumed][-3:], ["user", "assistant", "user"])
        self.assertIn(ANSWER, json.dumps(resumed))
        thread = self.wait_thread(first["thread_id"], second["run_id"], rows=4)
        self.assertEqual([row["role"] for row in thread["messages"]],
                         ["user", "assistant", "user", "assistant"])
        self.assertEqual(len(thread["runs"]), 2)

    def test_a_long_saved_answer_and_an_empty_failed_answer_do_not_block_a_follow_up(self):
        threads = self.server.agent.threads
        thread = threads.create(title="Fictional recovery", scope=self.generation,
                                responder="endpoint:fixture", model="gemini-flash")
        thread = threads.append(thread, responder="endpoint:fixture", model="gemini-flash",
                                user_text="A fictional earlier question", answer="x" * 9001,
                                tools=[], notices=[], run_id="fixture-long", state="completed")
        thread = threads.append(thread, responder="endpoint:fixture", model="gemini-flash",
                                user_text="A fictional failed request", answer="", error="fixture failure",
                                tools=[], notices=[], run_id="fixture-failed", state="failed")
        VENDOR_TURNS.append(text_turn("The short follow-up succeeded."))
        started = self.start_run(prompt="hey", thread_id=thread["id"])
        self.wait_state(started["run_id"], "completed")
        messages = VENDOR_POSTS[-1]["messages"]
        prior = [row for row in messages if row.get("role") == "assistant"]
        self.assertTrue(prior)
        self.assertTrue(all(0 < len(row["content"]) <= 8000 for row in prior))
        self.assertEqual(messages[-1]["content"], "hey")
        saved = self.wait_thread(thread["id"], started["run_id"], rows=6)
        self.assertEqual(len(saved["messages"][1]["text"]), 9001,
                         "request bounds do not rewrite the saved transcript")

    def test_a_reopened_vault_still_continues_its_own_threads(self):
        # Option B: the vault is the durable store, so a conversation must survive the process that
        # wrote it. The scope rotates when the vault is closed and opened again — that is what a restart
        # does — and a restored thread is still this vault's thread, so continuing it is the ordinary
        # case, not a conflict. Only the *request* may not come from a stale window.
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="When is the deploy?")
        self.wait_state(first["run_id"], "completed")
        original = self.generation
        self.server.close_vault()
        self.request("/api/vault/unlock", {"passphrase": "Disposable fictional agent fixture only"})
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        self.assertNotEqual(self.generation, original,
                            "reopening must actually rotate the scope this test depends on")
        VENDOR_TURNS.append(text_turn("Right, Thursday then."))
        second = self.start_run(prompt="And after that?", thread_id=first["thread_id"])
        self.wait_state(second["run_id"], "completed")
        self.assertEqual(second["thread_id"], first["thread_id"])
        thread = self.wait_thread(first["thread_id"], second["run_id"], rows=4)
        self.assertEqual([row["role"] for row in thread["messages"]],
                         ["user", "assistant", "user", "assistant"])

    def test_a_stale_window_cannot_run_even_on_its_own_thread(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="When is the deploy?")
        self.wait_state(first["run_id"], "completed")
        stale = self.generation
        self.server.revoke_sessions()
        self.generation = self.request("/api/status")[1]["workspace_generation"]
        code, body = self.request("/api/agent/run", {"prompt": "Continue", "thread_id": first["thread_id"],
                                                    "workspace_generation": stale})
        # Revoking the session tears the auth cookie down with it, so the stale window is refused at
        # the door (403) rather than at the scope comparison (409). Either way no run may start.
        self.assertIn(code, (403, 409), body)
        self.assertEqual([run["run_id"] for run in self.server.agent.list()], [first["run_id"]])

    def test_a_follow_up_on_the_end_event_still_carries_its_history(self):
        # The stream closes before the durable save on purpose, so this is the window a fast user
        # lands in. The run route waits for the queued save, so the second turn must still be told
        # the first answer rather than resuming from a transcript that forgot it.
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="When is the deploy?")
        for _ in range(400):
            events = self.request(f"/api/agent/events?run_id={first['run_id']}&cursor=0")[1]
            if any(item.get("type") == "end" for item in events.get("events", [])):
                break
            time.sleep(0.01)
        VENDOR_TURNS.append(text_turn("Right, Thursday then."))
        second = self.start_run(prompt="And after that?", thread_id=first["thread_id"])
        self.wait_state(second["run_id"], "completed")
        resumed = VENDOR_POSTS[-1]["messages"]
        self.assertEqual([row["role"] for row in resumed][-3:], ["user", "assistant", "user"])
        self.assertIn(ANSWER, json.dumps(resumed))

    def test_a_thread_not_in_this_vault_is_refused(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        started = self.start_run(prompt="When is the deploy?")
        self.wait_state(started["run_id"], "completed")
        code, body = self.request("/api/agent/run", {"prompt": "Continue", "thread_id": "0" * 24,
                                                    "workspace_generation": self.generation})
        self.assertEqual(code, 400, body)
        self.assertIn("not in this vault", json.dumps(body))

    def test_a_thread_list_and_delete_drive_the_sessions_pane(self):
        VENDOR_TURNS.append(text_turn(ANSWER))
        first = self.start_run(prompt="When is the deploy?")
        self.wait_state(first["run_id"], "completed")
        # The transcript is saved just after the terminal event, so the list is read once it lands.
        self.wait_thread(first["thread_id"], first["run_id"], rows=2)
        code, listing = self.request("/api/agent/threads")
        self.assertEqual(code, 200, listing)
        row = listing["threads"][0]
        self.assertEqual(row["id"], first["thread_id"])
        self.assertEqual(row["title"], "When is the deploy?")
        self.assertEqual(row["messages"], 2)
        self.assertEqual(row["responder"], "endpoint:fixture")
        self.assertEqual(row["runs"], [first["run_id"]])
        # The list carries titles, counts and the coding folder the sidebar groups by — never the
        # transcript or the reply.
        self.assertEqual(set(row) == {"id", "title", "updated_at", "created_at", "responder", "model",
                                      "folder", "messages", "runs"}, True)
        self.assertEqual(row["folder"], "")
        self.assertNotIn(ANSWER, json.dumps(listing))
        self.assertNotIn("messages\": [{", json.dumps(listing))
        code, body = self.request(f"/api/agent/threads?thread_id={first['thread_id']}", method="DELETE")
        self.assertEqual(code, 200, body)
        self.assertEqual(self.request("/api/agent/threads")[1]["threads"], [])
        self.assertEqual(self.request(f"/api/agent/threads?thread_id={first['thread_id']}")[0], 400)

    def test_a_tools_run_lists_its_chat_under_the_coding_folder_it_worked_in(self):
        # The route pins a folder through the same resolution the tools use, so the stored value
        # is the canonical path — /var and /private/var are one folder on macOS.
        project = str(self.project.resolve())
        VENDOR_TURNS.append(text_turn(ANSWER))
        self.enable_tools()
        worked = self.start_run(prompt="Rename the note.", use_tools=True)
        self.wait_state(worked["run_id"], "completed")
        thread = self.wait_thread(worked["thread_id"], worked["run_id"], rows=2)
        self.assertEqual(thread["folder"], project)
        # A run that asked for no folder groups under Standalone rather than claiming one it
        # never read, because the sidebar heading is a statement about what the run touched.
        VENDOR_TURNS.append(text_turn(ANSWER))
        plain = self.start_run(prompt="Just a question.")
        self.wait_state(plain["run_id"], "completed")
        self.wait_thread(plain["thread_id"], plain["run_id"], rows=2)
        rows = {row["id"]: row["folder"] for row in self.request("/api/agent/threads")[1]["threads"]}
        self.assertEqual(rows, {worked["thread_id"]: project, plain["thread_id"]: ""})

    def test_the_status_line_reports_live_runs_and_shared_surfaces(self):
        self.share(browser="tab-1")
        VENDOR_TURNS.append(SLEEP_TURN)
        started = self.start_run(prompt="Take your time.")
        self.wait_state(started["run_id"], "running")
        code, status = self.request("/api/agent/status")
        self.assertEqual(code, 200, status)
        self.assertEqual(status["active"], 1)
        self.assertEqual(status["shared"], {"browser": "tab-1"})
        self.assertIn(type(status["attended"]), (bool, type(None)))
        self.assertEqual(status["stages"][0]["run_id"], started["run_id"])
        self.assertEqual(status["stages"][0]["responder"], "endpoint:fixture")
        self.request("/api/agent/stop", {"run_id": started["run_id"], "workspace_generation": self.generation})
        self.wait_state(started["run_id"], "stopped", timeout=20)
        self.assertEqual(self.request("/api/agent/status")[1]["active"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
