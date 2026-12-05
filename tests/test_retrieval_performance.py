"""Bounded tests for incremental RAM-only retrieval and cancellation.

Only invented material is used. Timing bounds catch blocking model work on the
request path; they are not claims about a particular Mac's model throughput.
"""
from __future__ import annotations

import os
import threading
import time
import unittest
from unittest.mock import patch

from backend.memory import Vault
from semantic import OnDeviceIndex, document_hash


def wait_ready(vault: Vault, timeout: float = 5) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = vault.status()["semantic_index"]["state"]
        if state == "ready":
            return
        if state == "unavailable":
            raise AssertionError("Synthetic semantic index failed")
        time.sleep(.01)
    raise AssertionError("Synthetic semantic index did not finish")


class FakeIndex:
    def __init__(self, *, pause: bool = False) -> None:
        self._vectors = {}
        self._keys = {}
        self.pause = pause
        self.started = threading.Event()
        self.finished = threading.Event()
        self.encoded = 0
        self.generation = 0
        self.guard = threading.Lock()

    def clear(self) -> None:
        with self.guard:
            self.generation += 1
            self._vectors.clear()
            self._keys.clear()

    def has(self, record) -> bool:
        digest = document_hash(record)
        with self.guard:
            return self._keys.get(record["key"]) == digest and digest in self._vectors

    def index_batch(self, records, cancel=None) -> int:
        epoch = self.generation
        self.started.set()
        if self.pause:
            while not cancel.wait(.01):
                pass
            self.finished.set()
            return 0
        with self.guard:
            if (cancel and cancel.is_set()) or epoch != self.generation:
                return 0
            for record in records:
                digest = document_hash(record)
                if digest not in self._vectors:
                    self._vectors[digest] = object()
                    self.encoded += 1
                self._keys[record["key"]] = digest
        return len(records)

    def rank_cached(self, query, records, limit=30):
        if self.pause:
            return None
        return [(record["key"], 1.) for record in records if self.has(record)][:limit]


class IncrementalRetrievalTests(unittest.TestCase):
    def setUp(self) -> None:
        self.environment = patch.dict(os.environ, {"AIDA_SEMANTIC": "0"})
        self.environment.start()
        self.vault = Vault()
        self.vault.create("synthetic test passphrase only")

    def tearDown(self) -> None:
        self.vault.close()
        self.environment.stop()

    def test_layout_edge_and_source_writes_do_not_rebuild_full_index(self) -> None:
        with patch.object(self.vault, "_rebuild_index", side_effect=AssertionError("ordinary writes rebuilt the corpus")):
            source = self.vault.add_source({"title": "Synthetic evidence", "content": "orbital cooperation " * 1500})
            first = self.vault.put_node({"title": "Old searchable label", "source_ids": [source["id"]]})
            other = self.vault.put_node({"title": "Different card"})
            before = dict(self.vault._search_rowids)
            for index in range(10):
                first = self.vault.put_node({"id": first["id"], "revision": first["revision"], "x": index, "color": "cyan"})
            self.vault.put_edge({"from_id": first["id"], "to_id": other["id"], "label": "collaborates"})
            self.assertEqual(self.vault._search_rowids, before)
            self.vault.put_node({"id": first["id"], "title": "Revised searchable label"})
            self.assertFalse(self.vault.search("Old")["results"])
            self.assertEqual(self.vault.search("Revised")["results"][0]["id"], first["id"])
            self.assertEqual(len(self.vault._search_rowids), len(before))

    def test_search_state_and_new_import_do_not_decrypt_prior_source_bodies(self) -> None:
        prior = self.vault.add_source({"title": "Synthetic source", "content": "collaboration telescope " * 1000})
        with patch.object(self.vault, "_all", wraps=self.vault._all) as all_records, patch.object(self.vault, "get", wraps=self.vault.get) as get_record:
            self.vault.search("telescope")
            self.vault.state()
            self.vault.add_source({"title": "Another source", "content": "new evidence"})
        self.assertFalse(any(call.args[0] in {"source", "chunk"} for call in all_records.call_args_list))
        self.assertFalse(any(call.args[0] == "source" and call.args[1] == prior["id"] for call in get_record.call_args_list))

    def test_lexical_search_remains_usable_during_warm_and_lock_cancels(self) -> None:
        index = FakeIndex(pause=True)
        with patch.dict(os.environ, {"AIDA_SEMANTIC": "1"}), patch("semantic.OnDeviceIndex", return_value=index):
            node = self.vault.put_node({"title": "Telescope cooperation"})
            self.assertTrue(index.started.wait(2))
            started = time.monotonic()
            result = self.vault.search("Telescope")
            self.assertLess(time.monotonic() - started, .3)
            self.assertEqual(result["results"][0]["id"], node["id"])
            self.assertEqual(result["semantic_index"]["state"], "warming")
            self.assertFalse(result["semantic_active"])
            started = time.monotonic()
            self.vault.lock()
            self.assertLess(time.monotonic() - started, .3)
            self.assertTrue(index.finished.wait(1))
            self.assertEqual(index._vectors, {})
            self.assertEqual(self.vault._search_records, {})
            self.assertEqual(self.vault._source_metadata, {})
            self.assertIsNone(self.vault._semantic)

    def test_native_batch_finishing_after_clear_cannot_republish_vectors(self) -> None:
        # Exercise the real vector-publication lock with a paused encoder,
        # independently of FastEmbed's machine-dependent inference duration.
        import numpy as np
        started, release, cancel = threading.Event(), threading.Event(), threading.Event()
        class PausedEncoder:
            def embed(self, documents, batch_size=8):
                started.set()
                release.wait(2)
                yield np.array([1., 0.], dtype=np.float32)
        index = OnDeviceIndex.__new__(OnDeviceIndex)
        index.model = PausedEncoder()
        index._vectors, index._keys = {}, {}
        index._lock = threading.RLock()
        index._inference_lock = threading.Lock()
        index._epoch = 0
        worker = threading.Thread(target=index.index_batch, args=([{"key": "invented", "title": "Synthetic", "body": "Private batch"}], cancel))
        worker.start()
        self.assertTrue(started.wait(1))
        before = time.monotonic()
        cancel.set()
        index.clear()
        self.assertLess(time.monotonic() - before, .3)
        release.set()
        worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(index._vectors, {})
        self.assertEqual(index._keys, {})

    def test_unrelated_content_vectors_survive_layout_and_body_edits(self) -> None:
        index = FakeIndex()
        with patch.dict(os.environ, {"AIDA_SEMANTIC": "1"}), patch("semantic.OnDeviceIndex", return_value=index):
            first = self.vault.put_node({"title": "First synthetic card", "body": "Alpha"})
            second = self.vault.put_node({"title": "Other synthetic card", "body": "Beta"})
            wait_ready(self.vault)
            digest = document_hash(self.vault._search_records["node:" + second["id"]])
            vector = index._vectors[digest]
            encoded = index.encoded
            self.vault.put_node({"id": first["id"], "x": 400})
            self.assertEqual(index.encoded, encoded)
            self.assertEqual(self.vault.status()["semantic_index"]["pending"], 0)
            self.vault.put_node({"id": first["id"], "body": "Changed Gamma"})
            wait_ready(self.vault)
            self.assertIs(index._vectors[digest], vector)
            self.assertEqual(index.encoded, encoded + 1)

    def test_scoped_cached_semantics_and_forget_clear_derived_private_data(self) -> None:
        instances = []
        def factory():
            instance = FakeIndex()
            instances.append(instance)
            return instance
        with patch.dict(os.environ, {"AIDA_SEMANTIC": "1"}), patch("semantic.OnDeviceIndex", side_effect=factory):
            source = self.vault.add_source({"title": "Restricted evidence name", "content": "secret telescope record", "sensitivity": "restricted"})
            public = self.vault.put_node({"title": "Public telescope", "sensitivity": "public", "source_ids": [source["id"]]})
            other = self.vault.put_node({"title": "Public laboratory", "sensitivity": "public"})
            self.vault.put_edge({"from_id": public["id"], "to_id": other["id"], "label": "Restricted link label", "source_ids": [source["id"]]})
            wait_ready(self.vault)
            result = self.vault.search("telescope", sensitivity=["public"])
            self.assertTrue(result["semantic_active"])
            self.assertNotIn("Restricted evidence name", str(result))
            self.assertNotIn("Restricted link label", str(result))
            self.assertNotIn("secret telescope record", str(result))
            old = self.vault._semantic
            self.vault.forget(source["id"], "source")
            self.assertEqual(old._vectors, {})
            self.assertNotIn(source["id"], self.vault._source_metadata)
            self.assertNotIn("node:" + public["id"], self.vault._search_records)
            with patch.dict(os.environ, {"AIDA_SEMANTIC": "0"}):
                self.assertFalse(self.vault.search("secret")["results"])


if __name__ == "__main__":
    unittest.main()
