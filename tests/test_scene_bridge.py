"""Scene adapters: synthetic transports and real in-process routes, no sockets/vault files."""
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from email.message import Message
import io
import json
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit

import agent_bridge
from agent_bridge import MemoryAPIError, MemoryClient, SceneCommandError
import mcp_server
from backend.memory import ConflictError, LockedError, Vault, VaultError
from backend.server import AidaHandler, WorkspaceChanged


BOARD = "robotics-conquest"
GENERATION = "fixture-generation"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1kAAAAASUVORK5CYII="


def command(**fields):
    return {"action": "apply", "workspace_generation": GENERATION, "expected_revision": 0,
            "command_id": "fixture-command", "label": "Fictional edit", **fields}


def scene(**fields):
    return {"board_id": BOARD, "revision": 0, "workspace_generation": GENERATION,
            "items": [], "can_undo": False, "can_redo": False, **fields}


def outcome(**fields):
    return {"scene": scene(revision=1), "nodes": [], "workspace_generation": GENERATION, **fields}


def fixture_client():
    # Construction never discovers an app, creates a real opener or reads tokens.
    with patch.object(agent_bridge, "build_opener"):
        client = MemoryClient("http://127.0.0.1:12345")
    client.csrf = "fixture-csrf"
    client.token_path = Mock()
    client.token_path.is_file.return_value = False
    client.token_path.read_text.side_effect = AssertionError("No credential reads")
    client.opener.open.side_effect = AssertionError("Supply an in-process transport")
    return client


class SceneBridgeTests(unittest.TestCase):
    def setUp(self):
        self.client = fixture_client()

    def test_paths_quote_canonical_ids_without_interpolation_injection(self):
        self.client.call = Mock(side_effect=[scene(), {"board_id": BOARD, "id": "asset_1-A",
                                                       "data": PNG, "workspace_generation": GENERATION}, outcome()])
        with patch.object(agent_bridge, "quote", wraps=agent_bridge.quote) as encode:
            self.client.board_scene(BOARD)
            self.client.board_scene_asset(BOARD, "asset_1-A", include_sensitive=True)
            self.client.board_scene_command(BOARD, command())
        self.assertEqual([c.args[0] for c in self.client.call.call_args_list], [
            "/api/boards/robotics-conquest/scene", "/api/boards/robotics-conquest/scene/assets/asset_1-A",
            "/api/boards/robotics-conquest/scene"])
        self.assertEqual([c.args[0] for c in encode.call_args_list], [BOARD, BOARD, "asset_1-A", BOARD])
        self.assertTrue(all(c.kwargs == {"safe": ""} for c in encode.call_args_list))

    def test_invalid_ids_and_encoded_paths_fail_before_any_request(self):
        invalid = [None, 1, True, "", "a" * 129, ".", "..", "a/b", "a\\b", "a?b", "a#b", "a b",
                   "%2F", "a%252Fb", "\n", "é", "\ud800", *agent_bridge.SCENE_RESERVED_IDS]
        self.client.call = Mock()
        for value in invalid:
            for operation in (lambda: self.client.board_scene(value),
                              lambda: self.client.board_scene_command(value, command()),
                              lambda: self.client.board_scene_asset(BOARD, value, include_sensitive=True)):
                with self.subTest(value=repr(value)), self.assertRaises(ValueError):
                    operation()
        self.client.call.assert_not_called()

    def test_all_scene_lists_forward_without_sorting_or_filling_defaults(self):
        self.client.call = Mock(return_value=outcome())
        payload = command(initial_items=[{"id": "baseline", "expected_revision": 0, "kind": "rect"}],
                          items=[{"id": "baseline", "expected_revision": 1, "x": 42},
                                 {"id": "label", "expected_revision": 0, "text": "Fixture", "parent_id": None,
                                  "runs": [{"start": 0, "end": 7, "style": {"fontWeight": 700}}]}],
                          nodes=[{"id": "note", "expected_revision": 0, "body": "Fictional draft"}],
                          assets=[{"id": "pixels", "data": PNG}])
        before = deepcopy(payload)
        self.client.board_scene_command(BOARD, payload)
        self.assertEqual(self.client.call.call_args.args[1], before)
        self.assertEqual(payload, before)

    def test_scope_flag_is_strict_boolean_at_all_client_boundaries(self):
        self.client.call = Mock()
        for flag in (None, 0, 1, "false", "true", [], {}):
            for operation in (lambda: self.client.board_scene(BOARD, include_sensitive=flag),
                              lambda: self.client.board_scene_command(BOARD, command(), include_sensitive=flag),
                              lambda: self.client.board_scene_asset(BOARD, "asset", include_sensitive=flag)):
                with self.subTest(flag=flag), self.assertRaises(ValueError):
                    operation()
        self.client.call.assert_not_called()

    def test_scene_default_refuses_whole_protected_or_unknown_response(self):
        self.client.call = Mock()
        for tier in ("sensitive", "restricted", "unknown", None, [], {}):
            response = scene(items=[{"id": "ordinary", "sensitivity": "private"},
                                    {"id": "protected", "sensitivity": tier, "text": "never in errors"}])
            self.client.call.return_value = response
            with self.subTest(tier=tier), self.assertRaisesRegex(ValueError, "No partial scene") as error:
                self.client.board_scene(BOARD)
            self.assertNotIn("never in errors", str(error.exception))
            self.assertEqual(self.client.board_scene(BOARD, include_sensitive=True), response)
        self.client.call.return_value = scene(nodes=[{"body": "unscoped node"}])
        with self.assertRaisesRegex(ValueError, "Unscoped"):
            self.client.board_scene(BOARD)
        self.client.call.return_value = scene(items=[{"sensitivity": "public"}, {"sensitivity": "private"}])
        self.assertEqual(self.client.board_scene(BOARD), self.client.call.return_value)

    def test_assets_always_require_opt_in_without_a_preflight_race(self):
        self.client.call = Mock()
        with self.assertRaisesRegex(ValueError, "explicit include_sensitive=True"):
            self.client.board_scene_asset(BOARD, "asset")
        self.client.call.assert_not_called()
        asset = {"id": "asset", "board_id": BOARD, "data": PNG, "workspace_generation": GENERATION}
        self.client.call.return_value = asset
        self.assertEqual(self.client.board_scene_asset(BOARD, "asset", include_sensitive=True), asset)
        self.client.call.assert_called_once()

    def test_command_requires_explicit_tokens_and_valid_operation_ids(self):
        self.client.call = Mock()
        invalid = [None, [], {}, command(action="delete"), command(action=[]), command(label=""), command(extra=True)]
        for key in ("workspace_generation", "expected_revision", "command_id", "action", "label"):
            payload = command()
            del payload[key]
            invalid.append(payload)
        for value in (None, "", " ", 0, True, "x\n", "\ud800"):
            invalid.append(command(workspace_generation=value))
        for value in (None, -1, True, "0", 0.0):
            invalid.append(command(expected_revision=value))
        for key in ("items", "initial_items", "nodes", "assets"):
            invalid.extend([command(**{key: {}}), command(**{key: [None]}),
                            command(**{key: [{"id": "../unsafe", "expected_revision": 0}]})])
            if key != "assets":
                invalid.append(command(**{key: [{"id": "valid", "expected_revision": True}]}))
        for key in ("node_id", "parent_id", "asset_id"):
            invalid.append(command(items=[{"id": "valid", "expected_revision": 0, key: "a/b"}]))
        invalid.append(command(items=[{"id": "valid", "expected_revision": 0, "x": float("nan")}]))
        for action in ("undo", "redo"):
            invalid.append(command(action=action))  # label is not valid on compensation.
        for payload in invalid:
            with self.subTest(payload=repr(payload)), self.assertRaises(ValueError):
                self.client.board_scene_command(BOARD, payload)
        self.client.call.assert_not_called()

    def test_write_receipts_never_leak_scene_or_unlinked_canonical_nodes(self):
        protected = outcome(scene=scene(revision=7, items=[{"sensitivity": "restricted", "text": "hidden drawing"}]),
                            nodes=[{"sensitivity": "private", "body": "inherited protected body"}])
        self.client.call = Mock(return_value=protected)
        payload = command(items=[{"id": "b", "expected_revision": 0}, {"id": "a", "expected_revision": 0}])
        before = deepcopy(payload)
        receipt = self.client.board_scene_command(BOARD, payload)
        self.assertEqual(receipt, {"board_id": BOARD, "command_id": "fixture-command", "scene_revision": 7,
                                   "workspace_generation": GENERATION, "content_withheld": True})
        self.assertEqual(self.client.board_scene_command(BOARD, payload, include_sensitive=True), protected)
        self.assertEqual(payload, before)
        self.assertEqual(self.client.call.call_args.args[1], before)
        self.assertIsNot(self.client.call.call_args.args[1], payload)

    def test_auth_status_cannot_rebind_caller_generation_or_revision(self):
        self.client.csrf = ""
        self.client.opener.open.side_effect = [io.BytesIO(json.dumps({"csrf": "fresh", "workspace_generation": "different"}).encode()),
                                               io.BytesIO(json.dumps(outcome()).encode())]
        payload = command()
        self.client.board_scene_command(BOARD, payload)
        requests = [call.args[0] for call in self.client.opener.open.call_args_list]
        self.assertEqual([urlsplit(r.full_url).path for r in requests], ["/api/status", f"/api/boards/{BOARD}/scene"])
        self.assertEqual(json.loads(requests[1].data), payload)
        self.assertEqual(requests[1].get_header("X-aida-csrf"), "fresh")

    def test_http_and_transport_errors_retain_original_payload_without_retry(self):
        for failure in (HTTPError("fixture", 409, "conflict", {}, io.BytesIO(b'{"error":"scope changed","code":"WORKSPACE_CHANGED"}')),
                        HTTPError("fixture", 423, "locked", {}, io.BytesIO(b'{"error":"locked"}')),
                        HTTPError("fixture", 500, "failed", {}, io.BytesIO(b'[]')),
                        URLError("fixture offline"), TimeoutError("fixture timeout")):
            client = fixture_client()
            client.opener.open.side_effect = failure
            payload = command(nodes=[{"id": "node", "expected_revision": 0, "body": "private fixture body"}])
            before = deepcopy(payload)
            with self.subTest(failure=type(failure).__name__), self.assertRaises(SceneCommandError) as raised:
                client.board_scene_command(BOARD, payload)
            self.assertEqual(payload, before)
            self.assertEqual(raised.exception.payload, before)
            self.assertEqual(raised.exception.board_id, BOARD)
            self.assertNotIn("private fixture body", str(raised.exception))
            client.opener.open.assert_called_once()
            self.assertEqual(json.loads(client.opener.open.call_args.args[0].data), before)
            if isinstance(failure, HTTPError):
                self.assertEqual(raised.exception.status, failure.code)
                if failure.code == 409:
                    self.assertEqual(raised.exception.code, "WORKSPACE_CHANGED")

    def test_mismatched_response_scope_is_not_published_or_retried(self):
        for response in (outcome(workspace_generation="new-scope"), outcome(scene=scene(workspace_generation="new-scope")),
                         outcome(scene=scene(board_id="wrong-board"))):
            self.client.call = Mock(return_value=response)
            with self.assertRaises(SceneCommandError) as raised:
                self.client.board_scene_command(BOARD, command(), include_sensitive=True)
            self.assertEqual(raised.exception.payload, command())
            self.client.call.assert_called_once()


class SceneAdapterTests(unittest.TestCase):
    def call_tool(self, name, args, client):
        return mcp_server.dispatch({"method": "tools/call", "params": {"name": name, "arguments": args}}, client)

    def test_mcp_schemas_list_offline_and_describe_protected_scope(self):
        with patch.object(mcp_server, "MemoryClient", side_effect=AssertionError("No discovery")):
            tools = mcp_server.dispatch({"method": "tools/list"})["tools"]
        tools = {t["name"]: t for t in tools}
        for name in ("aida_board_scene", "aida_board_scene_command", "aida_board_scene_asset"):
            schema = tools[name]["inputSchema"]
            self.assertFalse(schema["additionalProperties"])
            self.assertIn("board_id", schema["required"])
            self.assertFalse(schema["properties"]["include_sensitive"]["default"])
        schema = tools["aida_board_scene_command"]["inputSchema"]["properties"]["command"]
        self.assertEqual(set(schema["required"]), {"action", "workspace_generation", "expected_revision", "command_id"})
        self.assertEqual(schema["properties"]["expected_revision"]["minimum"], 0)
        self.assertEqual(schema["oneOf"][0]["required"], ["label"])
        self.assertEqual(schema["properties"]["action"]["enum"], ["apply", "undo", "redo"])
        item_schema = schema["properties"]["items"]["items"]
        self.assertTrue({"x", "parent_id", "runs", "content_revision", "path", "asset_id", "deleted"} <= set(item_schema["properties"]))
        self.assertEqual(set(item_schema["required"]), {"id", "expected_revision"})
        self.assertFalse(schema["properties"]["nodes"]["items"]["additionalProperties"])
        self.assertNotIn("asserted_by", schema["properties"]["nodes"]["items"]["properties"])
        self.assertIn("before retrieving pixels", tools["aida_board_scene_asset"]["description"])
        self.assertIn("content-free receipt", tools["aida_board_scene_command"]["description"])
        json.dumps(tools)  # Schemas contain protocol JSON, not Python-only values.

    def test_mcp_routes_through_scoped_methods_and_rejects_unknown_args(self):
        client = Mock()
        client.board_scene.return_value = scene()
        client.board_scene_command.return_value = outcome()
        client.board_scene_asset.return_value = {"data": PNG}
        result = self.call_tool("aida_board_scene", {"board_id": BOARD}, client)
        self.assertEqual(json.loads(result["content"][0]["text"]), scene())
        client.board_scene.assert_called_once_with(BOARD, include_sensitive=False)
        self.call_tool("aida_board_scene_command", {"board_id": BOARD, "command": command(), "include_sensitive": True}, client)
        client.board_scene_command.assert_called_once_with(BOARD, command(), include_sensitive=True)
        self.call_tool("aida_board_scene_asset", {"board_id": BOARD, "asset_id": "asset", "include_sensitive": True}, client)
        client.board_scene_asset.assert_called_once_with(BOARD, "asset", include_sensitive=True)
        client.call.assert_not_called()
        for args in ({}, {"board_id": BOARD, "extra": True}, [], None):
            with self.assertRaises(ValueError):
                self.call_tool("aida_board_scene", args, client)
        real = fixture_client()
        with self.assertRaises(ValueError):
            self.call_tool("aida_board_scene", {"board_id": BOARD, "include_sensitive": "true"}, real)
        with self.assertRaises(ValueError):
            self.call_tool("aida_board_scene_command", {"board_id": BOARD, "command": {}}, real)
        real.opener.open.assert_not_called()

    def run_cli(self, argv, client, stdin=""):
        output = io.StringIO()
        with patch.object(sys, "argv", ["agent_bridge.py", *argv]), patch.object(sys, "stdin", io.StringIO(stdin)), \
                patch.object(agent_bridge, "MemoryClient", return_value=client), redirect_stdout(output):
            agent_bridge.main()
        return json.loads(output.getvalue())

    def test_cli_read_asset_and_apply_undo_redo_stdin_dispatch(self):
        client = Mock()
        client.board_scene.return_value = scene()
        self.assertEqual(self.run_cli(["board-scene", BOARD], client), scene())
        client.board_scene.assert_called_with(BOARD, include_sensitive=False)
        client.board_scene_asset.return_value = {"data": PNG}
        self.run_cli(["board-scene-asset", BOARD, "asset", "--include-sensitive"], client)
        client.board_scene_asset.assert_called_with(BOARD, "asset", include_sensitive=True)
        client.board_scene_command.return_value = {"content_withheld": True}
        for action in ("apply", "undo", "redo"):
            payload = command(action=action)
            if action != "apply":
                del payload["label"]
            self.run_cli(["board-scene-command", BOARD], client, json.dumps(payload))
            client.board_scene_command.assert_called_with(BOARD, payload, include_sensitive=False)
        with patch.object(agent_bridge, "read_json", return_value=command()) as reader:
            self.run_cli(["board-scene-command", BOARD, "--file", "/fictional/command.json", "--include-sensitive"], client)
            reader.assert_called_once_with("/fictional/command.json", max_bytes=8 * 1024 * 1024)
        client.board_scene_command.assert_called_with(BOARD, command(), include_sensitive=True)
        client.call.assert_not_called()

    def test_cli_rejects_missing_tokens_and_invalid_ids_without_request(self):
        client = fixture_client()
        for argv, payload in ((["board-scene", "a/b"], ""), (["board-scene-command", BOARD], "{}"),
                              (["board-scene-asset", BOARD, "asset"], "")):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.run_cli(argv, client, payload)
        client.opener.open.assert_not_called()

    def test_cli_and_mcp_errors_expose_codes_not_retained_private_payload(self):
        payload = command(nodes=[{"id": "node", "expected_revision": 0, "body": "do not print this fixture"}])
        error = SceneCommandError(BOARD, payload, MemoryAPIError("scope changed", status=409, code="WORKSPACE_CHANGED"))
        client = Mock()
        client.board_scene_command.side_effect = error
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit):
            self.run_cli(["board-scene-command", BOARD], client, json.dumps(payload))
        self.assertEqual(json.loads(stderr.getvalue()), {"error": "scope changed", "status": 409, "code": "WORKSPACE_CHANGED"})
        request = {"id": 1, "method": "tools/call", "params": {"name": "aida_board_scene_command", "arguments": {"board_id": BOARD, "command": payload}}}
        output = io.StringIO()
        with patch.object(sys, "argv", ["mcp_server.py"]), patch.object(sys, "stdin", io.StringIO(json.dumps(request) + "\n")), \
                patch.object(mcp_server, "MemoryClient", return_value=client), redirect_stdout(output):
            mcp_server.main()
        response = json.loads(output.getvalue())
        self.assertEqual(response["error"]["data"], {"status": 409, "code": "WORKSPACE_CHANGED"})
        self.assertNotIn("do not print", output.getvalue())

    def test_mcp_scene_envelope_accepts_backend_sized_command(self):
        payload = command(assets=[{"id": "pixels", "data": "x" * (4 * 1024 * 1024)}])
        # Transport bound only; real bitmap validation remains the backend's job.
        request = {"id": 1, "method": "tools/call", "params": {"name": "aida_board_scene_command",
                   "arguments": {"board_id": BOARD, "command": payload}}}
        client = Mock()
        client.board_scene_command.return_value = {"content_withheld": True}
        output = io.StringIO()
        with patch.object(sys, "argv", ["mcp_server.py"]), patch.object(sys, "stdin", io.StringIO(json.dumps(request) + "\n")), \
                patch.object(mcp_server, "MemoryClient", return_value=client), redirect_stdout(output):
            mcp_server.main()
        self.assertFalse(json.loads(output.getvalue())["result"]["isError"])
        client.board_scene_command.assert_called_once_with(BOARD, payload, include_sensitive=False)

    def test_scene_stdin_accepts_over_four_mib_without_silent_truncation(self):
        raw = json.dumps({"fixture": "x" * (4 * 1024 * 1024)})
        with patch.object(sys, "stdin", io.StringIO(raw)):
            self.assertEqual(len(agent_bridge.read_json(max_bytes=8 * 1024 * 1024)["fixture"]), 4 * 1024 * 1024)
        with patch.object(sys, "stdin", io.StringIO('{} trailing')):
            with self.assertRaises(ValueError):
                agent_bridge.read_json(max_bytes=2)


class SceneRouteIntegrationTests(unittest.TestCase):
    """Actual auth/API/BoardScene/Vault code, transported in process with RAM fiction.

    This deliberately does not start AidaServer, bind a port or test its HTTP loop.
    """
    def setUp(self):
        self.vault = Vault()
        self.vault.set_semantic_enabled(False)
        self.vault.create("Disposable scene bridge fixture only")
        self.addCleanup(self.vault.close)
        self.handler = object.__new__(AidaHandler)
        self.handler.server = SimpleNamespace(active_vault=self.vault, workspace_generation=GENERATION,
                                               agent_token="synthetic-pairing", desktop_token=None)
        self.client = fixture_client()
        self.client._headers = Mock(return_value={"Content-Type": "application/json", "Authorization": "Bearer synthetic-pairing"})
        self.client.opener.open.side_effect = self.open_in_process

    def open_in_process(self, request, **_kwargs):
        self.handler.headers = Message()
        for key, value in request.header_items():
            self.handler.headers[key] = value
        route = urlsplit(request.full_url).path
        try:
            self.handler._read_auth()
            if request.data is not None:
                self.handler._write_auth()
            result = self.handler._api(request.get_method(), route, {}, json.loads(request.data) if request.data else {})
            return io.BytesIO(json.dumps(result).encode())
        except (VaultError, PermissionError) as exc:
            status = 403 if isinstance(exc, PermissionError) else 423 if isinstance(exc, LockedError) else 409 if isinstance(exc, ConflictError) else 400
            body = {"error": str(exc)}
            if isinstance(exc, WorkspaceChanged):
                body["code"] = "WORKSPACE_CHANGED"
            raise HTTPError(request.full_url, status, "fixture rejection", {}, io.BytesIO(json.dumps(body).encode())) from None

    def test_real_routes_apply_retry_asset_undo_redo_and_authorship(self):
        self.assertEqual(self.client.board_scene(BOARD), scene())
        payload = command(nodes=[{"id": "note", "expected_revision": 0, "title": "Fictional note", "body": "First wording"}],
                          items=[{"id": "text", "expected_revision": 0, "node_id": "note"},
                                 {"id": "image", "expected_revision": 0, "kind": "image", "asset_id": "pixels"}],
                          assets=[{"id": "pixels", "data": PNG}])
        result = self.client.board_scene_command(BOARD, payload, include_sensitive=True)
        self.assertEqual(result["nodes"][0]["last_edited_by"], "assistant")
        self.assertEqual(result["nodes"][0]["asserted_by"], "assistant")
        self.assertEqual(self.client.board_scene_command(BOARD, payload, include_sensitive=True), result)
        self.assertEqual(self.client.board_scene_asset(BOARD, "pixels", include_sensitive=True)["data"], PNG)
        for action, revision in (("undo", 1), ("redo", 2)):
            receipt = self.client.board_scene_command(BOARD, {"action": action, "expected_revision": revision,
                "command_id": "fixture-" + action, "workspace_generation": GENERATION})
            self.assertEqual(receipt["scene_revision"], revision + 1)
        self.assertEqual(self.vault.get("node", "note")["body"], "First wording")
        # Retry returns the original outcome, not today's scene/revisions.
        self.assertEqual(self.client.board_scene_command(BOARD, payload, include_sensitive=True), result)
        self.assertTrue(self.vault.verify_audit())

    def test_real_routes_conflicts_scope_switch_and_lock_do_not_retry(self):
        payload = command(items=[{"id": "item", "expected_revision": 0}])
        self.client.board_scene_command(BOARD, payload)
        for fields in ({"command_id": "stale-revision"}, {"label": "Changed same ID"}, {"workspace_generation": "stale-scope"}):
            before = self.client.opener.open.call_count
            with self.assertRaises(SceneCommandError) as raised:
                self.client.board_scene_command(BOARD, {**payload, **fields})
            self.assertEqual(raised.exception.status, 409)
            self.assertEqual(self.client.opener.open.call_count, before + 1)
        self.handler.server.workspace_generation = "fixture-new-scope"
        with self.assertRaises(SceneCommandError) as raised:
            self.client.board_scene_command(BOARD, payload)
        self.assertEqual(raised.exception.code, "WORKSPACE_CHANGED")
        self.assertEqual(raised.exception.payload, payload)
        self.vault.lock()
        with self.assertRaises(MemoryAPIError) as raised:
            self.client.board_scene(BOARD)
        self.assertEqual(raised.exception.status, 423)

    def test_real_scene_parent_and_node_inheritance_refuse_whole_read(self):
        self.vault.put_node({"id": "canonical", "title": "Protected fictional note", "sensitivity": "restricted"})
        payload = command(items=[{"id": "frame", "expected_revision": 0, "kind": "frame", "sensitivity": "sensitive"},
                                 {"id": "child", "expected_revision": 0, "parent_id": "frame", "sensitivity": "public", "text": "Protected child"},
                                 {"id": "linked", "expected_revision": 0, "node_id": "canonical", "sensitivity": "public"},
                                 {"id": "ordinary", "expected_revision": 0, "text": "Plain fixture"}])
        receipt = self.client.board_scene_command(BOARD, payload)
        self.assertTrue(receipt["content_withheld"])
        with self.assertRaisesRegex(ValueError, "No partial scene"):
            self.client.board_scene(BOARD)
        items = {i["id"]: i for i in self.client.board_scene(BOARD, include_sensitive=True)["items"]}
        self.assertEqual(items["child"]["sensitivity"], "sensitive")
        self.assertEqual(items["linked"]["sensitivity"], "restricted")
        self.assertEqual(items["ordinary"]["sensitivity"], "private")

    def test_effective_sensitivity_updates_after_outside_canonical_edit(self):
        payload = command(nodes=[{"id": "note", "expected_revision": 0, "title": "Fictional note"}],
                          items=[{"id": "linked", "expected_revision": 0, "node_id": "note"}])
        self.client.board_scene_command(BOARD, payload)
        self.assertEqual(self.client.board_scene(BOARD)["items"][0]["sensitivity"], "private")
        node = self.vault.get("node", "note")
        self.vault.put_node({**node, "sensitivity": "restricted"})
        self.assertEqual(self.vault.get("board_item", "linked")["sensitivity"], "private")
        with self.assertRaisesRegex(ValueError, "No partial scene"):
            self.client.board_scene(BOARD)
        self.assertEqual(self.client.board_scene(BOARD, include_sensitive=True)["items"][0]["sensitivity"], "restricted")

    def test_real_folder_board_floor_and_unlinked_node_are_not_exposed(self):
        self.vault.update_repository({"action": "init_you", "revision": 0})
        folder = self.vault.update_repository({"action": "create_area", "revision": self.vault.repository()["revision"],
                                               "parent_id": "you", "name": "Protected fixture", "sensitivity": "restricted"})["item"]
        board = self.vault.update_repository({"action": "create_board", "revision": self.vault.repository()["revision"],
                                              "folder_id": folder["id"], "name": "Fixture board"})["item"]
        payload = command(nodes=[{"id": "unlinked", "expected_revision": 0, "title": "Never echo default node"}],
                          items=[{"id": "label", "expected_revision": 0, "text": "Inherited", "sensitivity": "public"}])
        receipt = self.client.board_scene_command(board["id"], payload)
        self.assertTrue(receipt["content_withheld"])
        self.assertNotIn("Never echo", json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, "No partial scene"):
            self.client.board_scene(board["id"])
        result = self.client.board_scene_command(board["id"], payload, include_sensitive=True)
        self.assertEqual(result["scene"]["items"][0]["sensitivity"], "restricted")
        self.assertEqual(result["nodes"][0]["sensitivity"], "restricted")


if __name__ == "__main__":
    unittest.main()
