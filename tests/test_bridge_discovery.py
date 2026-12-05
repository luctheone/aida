"""Native discovery must never substitute an unrelated localhost workspace."""
from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import agent_bridge
from agent_bridge import MemoryClient
import mcp_server


class BridgeDiscoveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.root.chmod(0o700)
        self.runtime = self.root / "runtime.json"
        self.environment = patch.dict(os.environ, {
            "AIDA_RUNTIME_FILE": str(self.runtime),
            "AIDA_AGENT_TOKEN_FILE": str(self.root / "absent-fixture.token"),
        })
        self.environment.start()

    def tearDown(self) -> None:
        self.environment.stop()
        self.temporary.cleanup()

    def descriptor(self) -> None:
        self.runtime.write_text(json.dumps({
            "application": "AIDA", "version": 1,
            "pid": os.getpid(), "desktop_pid": os.getpid(),
            "url": "http://127.0.0.1:49123", "token_path": str(self.root / "agent.token"),
        }))
        self.runtime.chmod(0o600)

    def test_missing_descriptor_fails_before_creating_any_http_client(self) -> None:
        with patch.object(agent_bridge, "build_opener") as network:
            with self.assertRaisesRegex(ValueError, "No live native runtime.*no service was contacted"):
                MemoryClient()
            network.assert_not_called()

    def test_stale_backend_or_desktop_pid_fails_without_network(self) -> None:
        self.descriptor()
        for results in ([ProcessLookupError()], [None, ProcessLookupError()]):
            with self.subTest(results=results), patch.object(agent_bridge.os, "kill", side_effect=results), patch.object(agent_bridge, "build_opener") as network:
                with self.assertRaisesRegex(ValueError, "native app is not ready"):
                    MemoryClient()
                network.assert_not_called()

    def test_live_private_descriptor_selects_its_origin_without_contacting_it(self) -> None:
        self.descriptor()
        client = MemoryClient()
        self.assertEqual(client.base, "http://127.0.0.1:49123")
        # An explicitly selected descriptor uses the same validator without
        # mutating the process-wide discovery environment for another client.
        before = os.environ["AIDA_RUNTIME_FILE"]
        with patch.dict(os.environ, {"AIDA_RUNTIME_FILE": str(self.root / "missing-other.json")}):
            result = agent_bridge.desktop_runtime(self.runtime)
            self.assertEqual(result["url"], client.base)
            self.assertEqual(os.environ["AIDA_RUNTIME_FILE"], str(self.root / "missing-other.json"))
        self.assertEqual(os.environ["AIDA_RUNTIME_FILE"], before)

    def test_status_cli_fails_clearly_and_inventory_remains_offline(self) -> None:
        error = io.StringIO()
        with patch.object(sys, "argv", ["agent_bridge.py", "status"]), patch.object(agent_bridge, "build_opener") as network, redirect_stderr(error):
            with self.assertRaises(SystemExit) as exited:
                agent_bridge.main()
            self.assertEqual(exited.exception.code, 1)
            self.assertIn("No live native runtime", json.loads(error.getvalue())["error"])
            network.assert_not_called()
        output = io.StringIO()
        with patch.object(sys, "argv", ["agent_bridge.py", "inventory"]), patch.object(agent_bridge, "MemoryClient", side_effect=AssertionError("Inventory must remain offline")), patch.object(agent_bridge, "codex_inventory", return_value=[]), redirect_stdout(output):
            agent_bridge.main()
        self.assertEqual(json.loads(output.getvalue()), {"threads": [], "content_read": False})

    def test_mcp_initialization_survives_missing_app_and_tools_fail_closed(self) -> None:
        with patch.object(mcp_server, "MemoryClient", side_effect=ValueError("No live native runtime")) as client:
            self.assertEqual(mcp_server.dispatch({"method": "initialize"})["serverInfo"]["name"], "aida-local-memory")
            self.assertTrue(mcp_server.dispatch({"method": "tools/list"})["tools"])
            client.assert_not_called()
            with self.assertRaisesRegex(ValueError, "No live native runtime"):
                mcp_server.dispatch({"method": "tools/call", "params": {"name": "aida_status"}})

    def test_mcp_stdio_returns_discovery_error_and_continues_serving(self) -> None:
        requests = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "aida_status"}},
            {"jsonrpc": "2.0", "id": 3, "method": "ping"},
        ]
        result = subprocess.run([sys.executable, "mcp_server.py"], cwd=Path(__file__).resolve().parents[1],
                                input="\n".join(json.dumps(item) for item in requests) + "\n",
                                capture_output=True, text=True, check=True, env=os.environ.copy())
        responses = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertIn("result", responses[0])
        self.assertIn("No live native runtime", responses[1]["error"]["message"])
        self.assertEqual(responses[2]["result"], {})

    def test_mcp_discovers_again_for_each_tool_call(self) -> None:
        with patch.object(mcp_server, "MemoryClient") as clients:
            clients.return_value.call.return_value = {"demo": False, "csrf": "omitted"}
            request = {"method": "tools/call", "params": {"name": "aida_status"}}
            mcp_server.dispatch(request)
            mcp_server.dispatch(request)
            self.assertEqual(clients.call_count, 2)

    def test_explicit_base_and_mcp_url_can_use_deliberate_dev_server(self) -> None:
        class FixtureHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = b'{"fixture":"explicit-dev","demo":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            with patch.object(agent_bridge, "desktop_runtime", side_effect=AssertionError("Explicit URLs must not discover another app")):
                self.assertEqual(MemoryClient(base).call("/api/status")["fixture"], "explicit-dev")
                result = mcp_server.dispatch({"method": "tools/call", "params": {"name": "aida_status"}}, base=base)
                self.assertEqual(json.loads(result["content"][0]["text"])["fixture"], "explicit-dev")
            directory = Path(__file__).resolve().parents[1]
            direct = subprocess.run([sys.executable, "agent_bridge.py", "--url", base, "status"], cwd=directory,
                                    capture_output=True, text=True, check=True, env=os.environ.copy())
            self.assertEqual(json.loads(direct.stdout)["fixture"], "explicit-dev")
            request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "aida_status"}}
            stdio = subprocess.run([sys.executable, "mcp_server.py", "--url", base], cwd=directory,
                                   input=json.dumps(request) + "\n", capture_output=True, text=True,
                                   check=True, env=os.environ.copy())
            response = json.loads(stdio.stdout)["result"]
            self.assertEqual(json.loads(response["content"][0]["text"])["fixture"], "explicit-dev")
        finally:
            server.shutdown()
            server.server_close()
            worker.join()


if __name__ == "__main__":
    unittest.main()
