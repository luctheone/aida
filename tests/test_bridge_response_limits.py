"""Bounded response reads with synthetic bodies, no service or credential access."""
from io import BytesIO
import json
import unittest
from unittest.mock import Mock, patch

from agent_bridge import MAX_RESPONSE_BYTES, MemoryClient


class RecordingResponse(BytesIO):
    def __init__(self, body: bytes) -> None:
        super().__init__(body)
        self.read_sizes: list[int] = []

    def read(self, size: int = -1) -> bytes:
        self.read_sizes.append(size)
        return super().read(size)


class BridgeResponseLimitTests(unittest.TestCase):
    def client(self, body: bytes) -> tuple[MemoryClient, RecordingResponse]:
        client = MemoryClient("http://127.0.0.1:12345")
        client.csrf = "synthetic-csrf"
        # No real token path is queried, stat-ed or read by these tests.
        client.token_path = Mock()
        client.token_path.is_file.return_value = False
        response = RecordingResponse(body)
        client.opener = Mock()
        client.opener.open.return_value = response
        return client, response

    def test_valid_seventeen_mib_state_is_not_truncated(self) -> None:
        body = "x" * (17 * 1024 * 1024)
        client, response = self.client(json.dumps({"nodes": [{"body": body}]}).encode())
        result = client.call("/api/state")
        self.assertEqual(result["nodes"][0]["body"], body)
        self.assertEqual(MAX_RESPONSE_BYTES, 64 * 1024 * 1024)
        self.assertEqual(response.read_sizes, [MAX_RESPONSE_BYTES + 1])
        client.token_path.read_text.assert_not_called()
        request = client.opener.open.call_args.args[0]
        self.assertIsNone(request.get_header("Authorization"))

    def test_limit_plus_one_fails_explicitly_before_json_decoding(self) -> None:
        private_fixture = b'{"body":"synthetic-private-fixture-not-for-errors"}'
        client, response = self.client(private_fixture)
        with patch("agent_bridge.MAX_RESPONSE_BYTES", 32), patch("agent_bridge.json.loads") as decode:
            with self.assertRaisesRegex(ValueError, "response exceeds the allowed size limit") as raised:
                client.call("/api/state")
            decode.assert_not_called()
        self.assertEqual(response.read_sizes, [33])
        self.assertNotIn("synthetic-private-fixture", str(raised.exception))
        client.token_path.read_text.assert_not_called()

    def test_speech_bridge_waits_past_worker_deadline_without_changing_other_calls(self) -> None:
        speech, _ = self.client(b'{"local_only":true}')
        speech.call('/api/voice/output/speak', {'text': 'public fixture'})
        self.assertEqual(speech.opener.open.call_args.kwargs['timeout'], 160)
        status, _ = self.client(b'{"available":true}')
        status.call('/api/voice/output/status')
        self.assertEqual(status.opener.open.call_args.kwargs['timeout'], 120)


if __name__ == "__main__":
    unittest.main()
