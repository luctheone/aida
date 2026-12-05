"""On-device retrieval vectors. Only public model weights are cached on disk.

Document text and vectors are held only for the current unlocked session. Native
inference runs outside the vector lock, so locking the vault can promptly discard
all published vectors even if a small inference batch is finishing.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import threading
from typing import Any

MODEL = "BAAI/bge-small-en-v1.5"
CACHE = Path(os.environ.get("AIDA_MODEL_CACHE", str(Path(__file__).resolve().parent / ".local/models")))


def document_text(record: dict[str, Any]) -> str:
    return (record.get("title", "") + "\n" + record.get("body", ""))[:3000]


def document_hash(record: dict[str, Any]) -> str:
    return hashlib.sha256(document_text(record).encode()).hexdigest()


class OnDeviceIndex:
    def __init__(self) -> None:
        # These must precede native imports, rather than merely disabling an
        # already-created runtime's telemetry session.
        os.environ["ORT_DISABLE_TELEMETRY"] = "1"
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        os.environ["DO_NOT_TRACK"] = "1"
        import onnxruntime as ort
        ort.disable_telemetry_events()
        from fastembed import TextEmbedding
        self.model = TextEmbedding(model_name=MODEL, cache_dir=str(CACHE), local_files_only=True, threads=2)
        self._vectors: dict[str, Any] = {}
        self._keys: dict[str, str] = {}
        self._lock = threading.RLock()
        self._inference_lock = threading.Lock()
        self._epoch = 0

    def clear(self) -> None:
        """Release references immediately; Python/OS RAM is not guaranteed zeroized."""
        with self._lock:
            self._epoch += 1
            self._vectors.clear()
            self._keys.clear()

    def close(self) -> None:
        """Drop model/session references after any owned inference finishes."""
        with self._inference_lock:
            self.clear()
            self.model = None
        # ONNX/native allocators may retain pages; this is not a RAM-zeroization
        # or exact process-footprint guarantee.
        import gc
        gc.collect()

    def has(self, record: dict[str, Any]) -> bool:
        digest = document_hash(record)
        with self._lock:
            return self._keys.get(record["key"]) == digest and digest in self._vectors

    def count(self) -> int:
        with self._lock:
            return len(self._keys)

    def index_batch(self, records: list[dict[str, Any]], cancel: threading.Event | None = None) -> int:
        """Embed a bounded batch, publishing nothing after cancellation or clear."""
        import numpy as np
        if not records or (cancel and cancel.is_set()):
            return 0
        documents = {record["key"]: (document_hash(record), document_text(record)) for record in records}
        with self._lock:
            epoch = self._epoch
            missing = {digest: body for digest, body in documents.values() if digest not in self._vectors}
        vectors: dict[str, Any] = {}
        if missing:
            with self._inference_lock:
                if cancel and cancel.is_set():
                    return 0
                embedded = self.model.embed(list(missing.values()), batch_size=min(8, len(missing)))
                for digest, vector in zip(missing, embedded):
                    if cancel and cancel.is_set():
                        return 0
                    array = np.asarray(vector, dtype=np.float32)
                    array /= max(float(np.linalg.norm(array)), 1e-12)
                    vectors[digest] = array
        with self._lock:
            if epoch != self._epoch or (cancel and cancel.is_set()):
                return 0
            self._vectors.update(vectors)
            previous_hashes = set()
            for key, (digest, _) in documents.items():
                previous = self._keys.get(key)
                if previous and previous != digest:
                    previous_hashes.add(previous)
                self._keys[key] = digest
            # A changed card must not leave an unreferenced old private vector
            # behind. Unchanged cards continue sharing their content hash.
            if previous_hashes:
                referenced = set(self._keys.values())
                for digest in previous_hashes - referenced:
                    self._vectors.pop(digest, None)
            return len(documents)

    def rank_cached(self, query: str, records: list[dict[str, Any]], limit: int = 30, *, wait: bool = False) -> list[tuple[str, float]] | None:
        """Rank available vectors only; ``None`` means inference is busy warming.

        Scoped candidates are supplied by the vault before this function runs.
        No missing document is ever embedded on the request path.
        """
        import numpy as np
        if not query.strip() or not records:
            return []
        with self._lock:
            epoch = self._epoch
            pairs = [(record["key"], self._vectors[digest]) for record in records
                     if (digest := document_hash(record)) in self._vectors and self._keys.get(record["key"]) == digest]
        if not pairs:
            return []
        if not self._inference_lock.acquire(blocking=wait):
            return None
        try:
            q = np.asarray(next(self.model.query_embed(query)), dtype=np.float32)
        finally:
            self._inference_lock.release()
        q /= max(float(np.linalg.norm(q)), 1e-12)
        scores = np.stack([vector for _, vector in pairs]) @ q
        with self._lock:
            if epoch != self._epoch:
                return []
        order = np.argsort(-scores, kind="stable")[:limit]
        return [(pairs[int(index)][0], float(scores[int(index)])) for index in order]

    def rank(self, query: str, records: list[dict[str, Any]], limit: int = 30) -> list[tuple[str, float]]:
        """Standalone synchronous helper; the vault uses background warming."""
        self.index_batch(records)
        return self.rank_cached(query, records, limit, wait=True) or []


def download_model() -> None:
    """Explicit setup step only; regular retrieval never downloads a model."""
    from fastembed import TextEmbedding
    CACHE.mkdir(parents=True, exist_ok=True)
    model = TextEmbedding(model_name=MODEL, cache_dir=str(CACHE), threads=2)
    dimensions = len(next(model.embed(["Local memory setup check."])))
    print(f"On-device model ready: {MODEL}; {dimensions} dimensions. No personal data was used.")


if __name__ == "__main__":
    download_model()
