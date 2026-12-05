"""Retrieval must respect scope even when a relationship itself is sensitive."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from backend.memory import Vault


def _model_ready(root: Path) -> str:
    """The onnx weights are only usable if iCloud actually handed the bytes back.

    A `SF_DATALESS` placeholder reads fine until the file provider is unwell, and then the embedding
    worker sits in `warming` with `model_loaded: false` — which looks like a product failure but is a
    missing local file. Say which before spending 300 s of waiting on it.
    """
    if not importlib.util.find_spec("fastembed"):
        return "on-device embedding library not installed"
    if not root.is_dir():
        return "on-device model not installed"
    evicted = [p for p in root.rglob("*") if p.is_file() and getattr(p.stat(), "st_flags", 0) & 0x40000000]
    return f"on-device model files held by iCloud: {len(evicted)} evicted under {root}" if evicted else ""


class RetrievalTests(unittest.TestCase):
    def setUp(self) -> None:
        self.vault = Vault()
        self.vault.create("synthetic test passphrase only")

    def tearDown(self) -> None:
        self.vault.close()

    def test_private_source_title_and_relationship_stay_out_of_public_scope(self) -> None:
        source = self.vault.add_source({"title": "Restricted source title", "content": "Private source body", "sensitivity": "restricted"})
        first = self.vault.put_node({"title": "Public robotics researcher", "sensitivity": "public", "source_ids": [source["id"]]})
        second = self.vault.put_node({"title": "Public laboratory", "sensitivity": "public"})
        edge = self.vault.put_edge({"from_id": first["id"], "to_id": second["id"], "label": "Confidential relationship", "source_ids": [source["id"]]})
        self.assertEqual(edge["sensitivity"], "restricted")
        result = self.vault.search("researcher", sensitivity=["public"])
        self.assertEqual(result["results"][0]["citations"], [])
        self.assertEqual(result["neighbors"], [])
        self.assertNotIn("Restricted source title", json.dumps(result))

    def test_real_local_paraphrase_retrieval_and_lock_clears_vector_cache(self) -> None:
        models = Path(__file__).resolve().parents[1] / ".local/models"
        if reason := _model_ready(models):
            self.skipTest(reason)
        wanted = self.vault.put_node({"title": "Morgan", "body": "Introduces founders to venture capital partners.", "sensitivity": "public"})
        self.vault.put_node({"title": "Growing tomatoes", "body": "Vegetables need sunlight and water.", "sensitivity": "public"})
        private = self.vault.put_node({"title": "Restricted fundraising", "body": "Secret investor introductions", "sensitivity": "restricted"})
        with patch.dict(os.environ, {"AIDA_SEMANTIC": "1"}):
            # Search starts cancellable background warming and remains lexical
            # immediately. Wait only in this integration test, never in HTTP.
            # A cold onnx session measured ~160 s on this Mac, so this waits
            # generously and only in this integration test — never in HTTP.
            self.vault.search("fundraising introductions", sensitivity=["public"])
            deadline = time.monotonic() + 300
            while self.vault.status()["semantic_index"]["state"] == "warming" and time.monotonic() < deadline:
                time.sleep(.05)
            result = self.vault.search("fundraising introductions", sensitivity=["public"])
        self.assertTrue(result["semantic_active"], result)
        self.assertEqual(result["results"][0]["id"], wanted["id"])
        self.assertNotIn(private["id"], json.dumps(result))
        index = self.vault._semantic
        self.assertTrue(index._vectors)
        self.vault.lock()
        self.assertEqual(index._vectors, {})
        self.assertIsNone(self.vault._semantic)

    def test_mcp_invalid_object_returns_error_then_keeps_serving(self) -> None:
        process = subprocess.run([sys.executable, "mcp_server.py"], cwd=Path(__file__).resolve().parents[1], input='[]\n{"jsonrpc":"2.0","id":2,"method":"initialize"}\n', capture_output=True, text=True, check=True)
        responses = [json.loads(line) for line in process.stdout.splitlines()]
        self.assertIn("error", responses[0])
        self.assertEqual(responses[1]["result"]["serverInfo"]["name"], "aida-local-memory")


if __name__ == "__main__":
    unittest.main()
