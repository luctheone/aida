from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from importers import codex_messages, exported_conversations
from mcp_server import dispatch
from agent_bridge import MemoryClient


class ImporterTests(unittest.TestCase):
    def test_codex_excludes_tool_and_analysis_preserves_actor(self) -> None:
        lines = [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "I sent it."}]}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "channel": "analysis", "content": [{"type": "text", "text": "private reasoning"}]}},
            {"type": "response_item", "payload": {"type": "function_call_output", "output": "secret tool output"}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "channel": "final", "content": [{"type": "output_text", "text": "A proposed reply."}]}},
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "conversation.jsonl"
            path.write_text("\n".join(json.dumps(line) for line in lines))
            result = codex_messages(path)
        self.assertEqual([m["actor"] for m in result], ["user", "assistant"])
        self.assertEqual([m["content"] for m in result], ["I sent it.", "A proposed reply."])

    def test_chatgpt_active_branch(self) -> None:
        def item(id: str, parent: str | None, role: str, text: str) -> dict:
            return {"parent": parent, "message": {"id": id, "author": {"role": role}, "content": {"parts": [text], "content_type": "text"}}}
        data = {"title": "A", "current_node": "c", "mapping": {"a": item("a", None, "user", "Question"), "b": item("b", "a", "assistant", "Abandoned answer"), "c": item("c", "a", "assistant", "Selected answer")}}
        result = exported_conversations(data, "chatgpt")
        self.assertEqual([m["content"] for m in result[0]["messages"]], ["Question", "Selected answer"])

    def test_codex_mixed_events_keep_user_without_duplicating_echo(self) -> None:
        lines = [
            {"type": "event_msg", "payload": {"type": "user_message", "message": "Only in event"}},
            {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "A reply"}]}},
            {"type": "event_msg", "payload": {"type": "user_message", "message": "Echoed"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Echoed"}]}},
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "conversation.jsonl"
            path.write_text("\n".join(json.dumps(line) for line in lines))
            result = codex_messages(path)
        self.assertEqual([item["content"] for item in result], ["Only in event", "A reply", "Echoed"])

    def test_chatgpt_ambiguous_branch_is_not_flattened(self) -> None:
        data = {"mapping": {"a": {"parent": None}, "b": {"parent": "a"}, "c": {"parent": "a"}}}
        with self.assertRaises(ValueError):
            exported_conversations(data, "chatgpt")

    def test_claude_does_not_treat_assistant_as_human(self) -> None:
        result = exported_conversations({"name": "Conversation", "chat_messages": [{"sender": "human", "text": "Maybe Wednesday"}, {"sender": "assistant", "text": "You could send this."}]}, "claude")
        self.assertEqual([m["actor"] for m in result[0]["messages"]], ["user", "assistant"])

    def test_mcp_handshake_and_tools_do_not_need_provider(self) -> None:
        result = dispatch({"method": "initialize"}, None)
        self.assertEqual(result["serverInfo"]["name"], "aida-local-memory")
        tools = dispatch({"method": "tools/list"}, None)["tools"]
        self.assertIn("aida_search", [tool["name"] for tool in tools])
        self.assertNotIn("send_email", [tool["name"] for tool in tools])

    def test_large_native_import_is_partitioned_without_losing_text(self) -> None:
        class Recorder(MemoryClient):
            def __init__(self) -> None:
                self.imports = []
            def call(self, path, data=None):
                if path == "/api/status":
                    return {"demo": False, "unlocked": True}
                self.imports.append(data)
                return {"source": {"id": str(len(self.imports))}}
        client = Recorder()
        body = "a" * 4000000
        result = client.import_messages([{"actor": "user", "content": body, "external_id": "original"}], "Large chat", "codex", "chat-1")
        self.assertGreater(result["parts"], 1)
        self.assertEqual("".join(message["content"] for batch in client.imports for message in batch["messages"]), body)
        self.assertTrue(all(len(json.dumps(batch).encode()) < 4 * 1024 * 1024 for batch in client.imports))
        self.assertEqual(client.imports[0]["messages"][1]["fragment_offset"], 500000)


if __name__ == "__main__":
    unittest.main()
