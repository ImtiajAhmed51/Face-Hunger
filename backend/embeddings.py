"""Append-only, checksummed 512-dimensional float32 embedding storage."""

import hashlib
import os
import threading
from pathlib import Path

import numpy as np

DIMENSION = 512
VECTOR_BYTES = DIMENSION * 4
_locks = {}
_locks_guard = threading.Lock()


def normalize(vector):
    value = np.asarray(vector, dtype=np.float32)
    if value.shape != (DIMENSION,) or not np.isfinite(value).all():
        raise ValueError("Embedding must contain exactly 512 finite numbers")
    norm = float(np.linalg.norm(value.astype(np.float64)))
    if not np.isfinite(norm) or norm < 1e-12:
        raise ValueError("Embedding has zero or invalid norm")
    return np.ascontiguousarray(value / norm, dtype=np.float32)


class EmbeddingStore:
    def __init__(self, path, *, read_only: bool = False):
        self.path = Path(path).resolve()
        if not read_only:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        with _locks_guard:
            self._lock = _locks.setdefault(str(self.path), threading.RLock())
        self._fd = os.open(self.path, os.O_RDONLY if read_only else os.O_CREAT | os.O_RDWR | os.O_APPEND, 0o600)

    def append(self, vector):
        return self.append_many([vector])[0]

    def append_many(self, vectors):
        """Durably append one frame's embeddings with a single fsync."""
        payloads = [normalize(vector).astype("<f4", copy=False).tobytes() for vector in vectors]
        if not payloads:
            return []
        data = b"".join(payloads)
        with self._lock:
            offset = os.lseek(self._fd, 0, os.SEEK_END)
            if offset % VECTOR_BYTES:
                raise ValueError("Embedding file has a truncated trailing record; repair before indexing")
            try:
                view = memoryview(data)
                while view:
                    written = os.write(self._fd, view)
                    if written <= 0:
                        raise OSError("Could not write embedding")
                    view = view[written:]
                os.fsync(self._fd)
            except BaseException:
                os.ftruncate(self._fd, offset)
                os.fsync(self._fd)
                raise
        return [(offset + i * VECTOR_BYTES, hashlib.sha256(payload).hexdigest()) for i, payload in enumerate(payloads)]

    def read(self, offset, sha):
        if isinstance(offset, bool) or not isinstance(offset, (int, np.integer)):
            raise ValueError("Embedding offset must be an integer")
        if offset < 0 or offset % VECTOR_BYTES:
            raise ValueError("Embedding offset is not record-aligned")
        with self._lock:
            if hasattr(os, "pread"):
                data = os.pread(self._fd, VECTOR_BYTES, int(offset))
            else:
                os.lseek(self._fd, int(offset), os.SEEK_SET)
                data = os.read(self._fd, VECTOR_BYTES)
        if len(data) != VECTOR_BYTES:
            raise ValueError(f"Missing or truncated embedding at {offset}")
        if not isinstance(sha, str) or hashlib.sha256(data).hexdigest() != sha:
            raise ValueError(f"Embedding checksum mismatch at {offset}")
        value = np.frombuffer(data, dtype="<f4").astype(np.float32, copy=True)
        if not np.isfinite(value).all() or not np.isclose(np.linalg.norm(value), 1.0, atol=1e-4):
            raise ValueError(f"Embedding at {offset} is not a finite unit 512D vector")
        return value

    def read_many(self, offsets, shas):
        """Read many embeddings at once, with the same checks as :meth:`read` (alignment, checksum,
        finite unit vector). Returns ``(vectors, ok)``: an (n, 512) float32 array and a boolean mask;
        rows that fail a check are zero and ``ok`` is False for them. About 5x faster than calling
        ``read`` in a loop (one batched norm check instead of thousands of small numpy calls)."""
        n = len(offsets)
        out = np.zeros((n, DIMENSION), dtype=np.float32)
        ok = np.zeros(n, dtype=bool)
        if not n:
            return out, ok
        buffer = bytearray(n * VECTOR_BYTES)
        view = memoryview(buffer)
        with self._lock:
            for i, (offset, sha) in enumerate(zip(offsets, shas)):
                if isinstance(offset, bool) or not isinstance(offset, (int, np.integer)) or offset < 0 \
                        or offset % VECTOR_BYTES or not isinstance(sha, str):
                    continue
                data = os.pread(self._fd, VECTOR_BYTES, int(offset)) if hasattr(os, "pread") else None
                if data is None:
                    os.lseek(self._fd, int(offset), os.SEEK_SET)
                    data = os.read(self._fd, VECTOR_BYTES)
                if len(data) != VECTOR_BYTES or hashlib.sha256(data).hexdigest() != sha:
                    continue
                view[i * VECTOR_BYTES:(i + 1) * VECTOR_BYTES] = data
                ok[i] = True
        values = np.frombuffer(bytes(buffer), dtype="<f4").reshape(n, DIMENSION).astype(np.float32)
        finite = np.isfinite(values).all(axis=1)
        norms = np.linalg.norm(np.where(finite[:, None], values, 0), axis=1)
        ok &= finite & np.isclose(norms, 1.0, atol=1e-4)
        out[ok] = values[ok]
        return out, ok

    def close(self):
        with self._lock:
            if self._fd is not None:
                os.close(self._fd)
                self._fd = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
