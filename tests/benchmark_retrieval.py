"""Reproducible synthetic scale check; prints aggregate timings only.

Run from aida/: .venv/bin/python tests/benchmark_retrieval.py
No user records, source text, vectors or passphrases are written to reports.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import statistics
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.memory import Vault


def measure(call, repetitions=1):
    durations = []
    for _ in range(repetitions):
        started = time.perf_counter()
        call()
        durations.append((time.perf_counter() - started) * 1000)
    ordered = sorted(durations)
    return {"median_ms": round(statistics.median(durations), 2), "max_ms": round(max(durations), 2), "p95_ms": round(ordered[min(len(ordered) - 1, int(len(ordered) * .95))], 2)}


def main() -> None:
    os.environ["AIDA_SEMANTIC"] = "0"
    with tempfile.TemporaryDirectory() as directory:
        vault = Vault(Path(directory) / "synthetic.sqlite3")
        vault.create("synthetic scale check passphrase")
        started = time.perf_counter()
        for source in range(64):
            messages = [{"actor": "user" if message % 2 == 0 else "assistant", "external_id": f"synthetic-{source}-{message}", "content": f"Synthetic telescope collaboration item {source}-{message}. " + "Invented workshop and laboratory context. " * 9} for message in range(400)]
            vault.import_conversation(messages, f"Synthetic conversation {source}", format="synthetic")
        import_seconds = time.perf_counter() - started
        node = vault.put_node({"title": "Synthetic board marker", "body": "telescope collaboration"})
        def drag():
            vault.put_node({"id": node["id"], "x": 500})
        def search():
            result = vault.search("telescope collaboration", sensitivity=["private"])
            assert result["results"]
        metrics = {"synthetic_sources": 64, "synthetic_messages": 25600, "index_rows": len(vault._search_records), "encrypted_import_seconds": round(import_seconds, 3), "search": measure(search, 20), "position_write": measure(drag, 30), "board_state": measure(vault.state, 10)}
        os.environ["AIDA_SEMANTIC"] = "1"
        metrics["search_during_semantic_warm"] = measure(search, 5)
        # Full-corpus lexical coverage is independent of embedding progress.
        time.sleep(.5)
        metrics["semantic_index_before_lock"] = vault.status()["semantic_index"]
        metrics["lock"] = measure(vault.lock)
        assert not vault._search_records and vault._semantic is None
        vault.close()
        print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
