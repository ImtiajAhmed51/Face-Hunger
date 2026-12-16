"""Shared test setup: a throwaway Face Hunger data folder with synthetic people.

Every test gets its own temporary data directory, SQLite database and embedding file, so nothing
here can touch the real library or ``data/index.sqlite``. Faces are synthetic 512-d unit vectors:
each identity is a random direction, each face that direction plus a little noise, so "same person"
and "different person" behave like real embeddings without needing any images or models.
"""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from backend.config import Config

REAL_DATA = Path(__file__).resolve().parents[1] / "data"


@pytest.fixture(autouse=True)
def _never_the_real_database(monkeypatch, tmp_path):
    """Guard: fail loudly if a test ever opens the real data folder."""
    import backend.db as db_module
    original = db_module.Database.__init__

    def guarded(self, path, *args, **kwargs):
        resolved = Path(path).resolve()
        if REAL_DATA.resolve() in resolved.parents:
            raise AssertionError(f"test tried to open the real database: {resolved}")
        return original(self, path, *args, **kwargs)
    monkeypatch.setattr(db_module.Database, "__init__", guarded)


class Library:
    """Builds media, people and faces in a test database."""

    def __init__(self, services, root: Path, seed: int = 7):
        self.s = services
        self.db = services.db
        self.store = services.store
        self.rng = np.random.default_rng(seed)
        self.identities: dict[str, np.ndarray] = {}
        self.root = root
        with self.db.connect() as conn:
            conn.execute("INSERT OR IGNORE INTO libraries(id,path,name) VALUES (1,?,'Test')", (str(root),))
        self._media = 0

    # -- vectors -----------------------------------------------------------------------------------
    def identity(self, name: str) -> np.ndarray:
        if name not in self.identities:
            v = self.rng.normal(size=512).astype(np.float32)
            self.identities[name] = v / np.linalg.norm(v)
        return self.identities[name]

    def vector(self, name: str, noise: float = 0.35, mix: tuple[str, float] | None = None) -> np.ndarray:
        """A face of ``name``: the identity plus noise (0.35 gives ~0.85-0.9 cosine to the identity).
        ``mix=(other, w)`` blends in another identity, for faces that look like two people."""
        v = self.identity(name) + noise * self.rng.normal(size=512).astype(np.float32) / np.sqrt(512)
        if mix:
            other, weight = mix
            v = (1 - weight) * v + weight * self.identity(other)
        return (v / np.linalg.norm(v)).astype(np.float32)

    # -- rows --------------------------------------------------------------------------------------
    def media(self, kind: str = "photo", captured_at: str = "2024-01-01T10:00:00") -> int:
        self._media += 1
        path = self.root / f"m{self._media}.{'jpg' if kind == 'photo' else 'mp4'}"
        with self.db.connect() as conn:
            return conn.execute(
                "INSERT INTO media(library_id,path,name,kind,size,mtime_ns,status,captured_at,width,height,duration) "
                "VALUES (1,?,?,?,1,1,'indexed',?,640,480,?)",
                (str(path), path.name, kind, captured_at, 30.0 if kind == "video" else None)).lastrowid

    def person(self, name: str | None = None) -> int:
        with self.db.connect() as conn:
            return conn.execute("INSERT INTO people(name) VALUES (?)", (name,)).lastrowid

    def face(self, media_id: int, vector: np.ndarray, person_id: int | None = None, review: str = "unreviewed",
             manual: int = 0, track_id: int | None = None, timestamp: float | None = None, quality: float = 0.8,
             similarity: float | None = None) -> int:
        offset, sha = self.store.append(vector)
        with self.db.connect() as conn:
            return conn.execute(
                """INSERT INTO faces(media_id,person_id,bbox,timestamp,detection,similarity,embedding_offset,embedding_sha,
                     review_state,manual,quality,track_id) VALUES (?,?,?,?,0.99,?,?,?,?,?,?,?)""",
                (media_id, person_id, json.dumps([10, 10, 100, 100]), timestamp, similarity, offset, sha,
                 review, manual, quality, track_id)).lastrowid

    def faces_of(self, name: str, person_id: int | None, count: int, review: str = "unreviewed", manual: int = 0,
                 noise: float = 0.35, kind: str = "photo") -> list[int]:
        return [self.face(self.media(kind), self.vector(name, noise), person_id, review, manual) for _ in range(count)]

    def refresh(self, people: list[int] | None = None) -> None:
        with self.db.connect() as conn:
            ids = people or [r[0] for r in conn.execute("SELECT id FROM people")]
            self.s.cluster.refresh(conn, ids)
        self.s.cluster.invalidate()

    def state(self) -> dict[int, tuple]:
        """Every face's (person_id, review_state, manual): compare before/after to prove nothing was lost."""
        return {r["id"]: (r["person_id"], r["review_state"], r["manual"])
                for r in self.db.all("SELECT id, person_id, review_state, manual FROM faces ORDER BY id")}


@pytest.fixture
def services(tmp_path):
    from backend.services.container import Services
    config = Config(data_dir=tmp_path / "data", model_dir=tmp_path / "models", watch=False)
    config.allowed_hosts = "testserver"
    svc = Services(config, engine=SimpleNamespace())
    # Background timers would race with assertions: record the request, tests run the work explicitly.
    svc.confidence_requests = []
    svc.schedule_confidence = lambda delay=3.0, **kw: svc.confidence_requests.append(kw)
    yield svc
    svc.close()


@pytest.fixture
def lib(services, tmp_path):
    root = tmp_path / "library"
    root.mkdir()
    return Library(services, root)


@pytest.fixture
def client(services):
    """API client (no lifespan, so no job runner or watcher threads start)."""
    from fastapi.testclient import TestClient

    from backend.app import create_app
    test_client = TestClient(create_app(services=services))
    test_client.headers["X-LFS-Request"] = "1"
    yield test_client
    test_client.close()
