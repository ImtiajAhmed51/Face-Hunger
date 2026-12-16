"""Which suggested faces need a human look, and which are confident enough to leave alone.

A suggestion (``review_state='unreviewed'`` with a person) is *confident* when its appearance (a video
track, or a single face) matches its own person at least ``review_confidence_threshold`` and beats the
closest other person by at least ``review_confidence_margin``. Confident suggestions are left out of
the review queue and the "to review" counts; everything else is reviewed as before.

Nothing here changes a face: ``review_state``, ``manual`` and ``person_id`` are never written, so a
confident suggestion is never a human confirmation, never an anchor for re-identification, and gets
none of the weight a confirmed face gets for a person's typical face or cover. The result lives in
``face_confidence`` with the person it was computed for; once a face moves to someone else (a merge,
a move, a re-identify) the stored row no longer applies and the face is simply uncertain until the
next computation.
"""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import numpy as np

from .embeddings import EmbeddingStore

DEFAULT_THRESHOLD = 0.60   # glintr100: same-person faces mostly score above this
CONFIRMED_PER_PERSON = 2000   # as the person page's Quick review
DEFAULT_MARGIN = 0.0       # and it must be closest to its own person

TABLE = """CREATE TABLE IF NOT EXISTS face_confidence (
 face_id INTEGER PRIMARY KEY REFERENCES faces(id) ON DELETE CASCADE,
 person_id INTEGER NOT NULL,
 similarity REAL NOT NULL,
 runner_up REAL,
 confident INTEGER NOT NULL,
 computed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"""

# A face still needs a human look unless a current, matching confidence row says otherwise.
NEEDS_REVIEW = ("NOT EXISTS (SELECT 1 FROM face_confidence fc WHERE fc.face_id = f.id "
                "AND fc.person_id = f.person_id AND fc.confident = 1)")


def settings(conn) -> tuple[float, float]:
    rows = dict(conn.execute("SELECT key, value FROM settings WHERE key IN "
                             "('review_confidence_threshold','review_confidence_margin')").fetchall())
    threshold = float(json.loads(rows["review_confidence_threshold"])) if "review_confidence_threshold" in rows else DEFAULT_THRESHOLD
    margin = float(json.loads(rows["review_confidence_margin"])) if "review_confidence_margin" in rows else DEFAULT_MARGIN
    return threshold, margin


class _ReferenceCache:
    """Scores against people's confirmed faces, kept between computations.

    Comparing every suggestion with up to ``CONFIRMED_PER_PERSON`` confirmed faces of each person is
    the expensive part (top-3 over thousands of faces). Those scores only change when that person's
    confirmed faces change, or for a suggestion that is new, so they are kept here per person and
    redone only then. Keys carry the embedding offset as well as the id, so a reused id (after a
    fresh scan or a restore) can never pick up an old score.
    """

    def __init__(self):
        self.signature: dict[int, tuple] = {}            # person -> the confirmed faces it was computed from
        self.scores: dict[int, dict] = {}                # person -> {key: score}

    def column(self, pid: int, signature: tuple, keys: list, compute) -> np.ndarray:
        """Scores of ``keys`` for person ``pid``; ``compute(missing_indices)`` fills the gaps."""
        if self.signature.get(pid) != signature:
            self.signature[pid], self.scores[pid] = signature, {}
        known = self.scores[pid]
        out = np.empty(len(keys), dtype=np.float32)
        missing = []
        for i, key in enumerate(keys):
            value = known.get(key)
            if value is None:
                missing.append(i)
            else:
                out[i] = value
        if missing:
            values = compute(np.asarray(missing, dtype=np.int64))
            out[missing] = values
            for i, value in zip(missing, values.tolist()):
                known[keys[i]] = value
        return out

    def keep_only(self, people: set[int], keys: set) -> None:
        """Forget people without confirmed faces and suggestions that are gone (bounded memory)."""
        for pid in list(self.scores):
            if pid not in people:
                self.scores.pop(pid, None)
                self.signature.pop(pid, None)
            else:
                known = self.scores[pid]
                if len(known) > len(keys) * 2:
                    self.scores[pid] = {k: v for k, v in known.items() if k in keys}


_CACHES: dict[str, _ReferenceCache] = {}
_CACHE_LOCK = threading.Lock()


def _cache_for(data_dir) -> _ReferenceCache:
    with _CACHE_LOCK:
        return _CACHES.setdefault(str(Path(data_dir).resolve()), _ReferenceCache())


def _top3(sims: np.ndarray) -> np.ndarray:
    """Mean of the three highest values per row (all of them when there are fewer)."""
    k = min(3, sims.shape[1])
    if k == sims.shape[1]:
        return sims.mean(1)
    return np.partition(sims, sims.shape[1] - k, axis=1)[:, -k:].mean(1)


def compute(conn, data_dir) -> dict:
    """Score every suggested face; write ``face_confidence``. ``conn`` is a writable sqlite3 connection.

    Same rule as always: for each appearance (a video track, or one face) the score for a person is
    the best of its likeness to the person's cluster centre, to the average confirmed face, and the
    mean of the three most alike confirmed faces, taken both for the appearance's mean face and as
    the mean of its faces' own scores, whichever is higher. Only the scores against confirmed faces
    are expensive; they are reused from earlier runs unless that person's confirmed faces changed
    (see ``_ReferenceCache``). Only rows whose result changed are written.
    """
    conn.execute(TABLE)
    threshold, margin = settings(conn)
    started = time.perf_counter()
    rows = conn.execute("""SELECT f.id, f.person_id, f.media_id, f.track_id, f.embedding_offset, f.embedding_sha
        FROM faces f JOIN media m ON m.id = f.media_id
        WHERE f.review_state = 'unreviewed' AND f.person_id IS NOT NULL AND f.deleted_at IS NULL
          AND m.deleted_at IS NULL AND m.missing = 0""").fetchall()
    people = conn.execute("SELECT id, centroid FROM people WHERE face_count > 0 AND centroid IS NOT NULL").fetchall()
    if not rows or not people:
        conn.execute("DELETE FROM face_confidence")
        return {"suggested": len(rows), "confident": 0, "uncertain": len(rows), "threshold": threshold, "margin": margin}
    index = {p[0]: i for i, p in enumerate(people)}
    C = np.stack([np.frombuffer(p[1], dtype="<f4") for p in people]).astype(np.float32)
    C /= np.maximum(1e-9, np.linalg.norm(C, axis=1, keepdims=True))
    path = Path(data_dir) / "embeddings.bin"
    confirmed = conn.execute("""SELECT person_id, id, embedding_offset, embedding_sha FROM (
        SELECT f.person_id, f.id, f.embedding_offset, f.embedding_sha,
            ROW_NUMBER() OVER (PARTITION BY f.person_id ORDER BY f.quality DESC, f.id) rn
        FROM faces f WHERE f.review_state='confirmed' AND f.manual=1 AND f.deleted_at IS NULL AND f.person_id IS NOT NULL)
        WHERE rn <= ? ORDER BY person_id, id""", (CONFIRMED_PER_PERSON,)).fetchall()
    try:
        with EmbeddingStore(path, read_only=True) as store:
            suggestion_vectors, valid_suggestions = store.read_many([row[4] for row in rows], [row[5] for row in rows])
            reference_vectors, valid_references = store.read_many([row[2] for row in confirmed], [row[3] for row in confirmed])
    except FileNotFoundError:
        written = _write(conn, {})
        return {"suggested": len(rows), "scored": 0, "confident": 0, "uncertain": len(rows),
                "threshold": threshold, "margin": margin, "written": written}

    # One appearance = one decision: a video track's faces share one score.
    units: dict[tuple, list] = {}
    for position, ((face_id, person_id, media_id, track_id, _, _), valid) in enumerate(zip(rows, valid_suggestions)):
        if not valid or person_id not in index:
            continue
        key = (media_id, track_id, person_id) if track_id is not None else ("face", face_id)
        units.setdefault(key, []).append((face_id, person_id, position))
    groups = list(units.values())
    if not groups:
        written = _write(conn, {})
        return {"suggested": len(rows), "scored": 0, "confident": 0, "uncertain": len(rows),
                "threshold": threshold, "margin": margin, "written": written}
    members = [m for g in groups for m in g]
    sizes = np.array([len(g) for g in groups], dtype=np.int64)
    starts = np.concatenate([[0], np.cumsum(sizes)[:-1]])
    X = suggestion_vectors[[m[2] for m in members]]                                   # every face, normalized
    sums = np.add.reduceat(X, starts, axis=0)
    mean = sums / sizes[:, None]                                        # mean face (not normalized)
    V = mean / np.maximum(1e-9, np.linalg.norm(mean, axis=1, keepdims=True))

    # Cluster-centre part. For a centre, the mean of the faces' scores equals the mean face's score
    # (it is linear), so both are done per appearance, never per face.
    U = V @ C.T                                                          # mean face (normalized)
    M = mean @ C.T                                                       # mean of the faces' scores

    # Confirmed-face part: people with confirmed faces (yours only, never automatic ones).
    references: dict[int, list] = {}
    for position, ((pid, fid, off, sha), valid) in enumerate(zip(confirmed, valid_references)):
        if valid and pid in index:
            references.setdefault(pid, []).append((fid, off, sha, position))
    cache = _cache_for(data_dir)
    face_keys = [(m[0], rows[m[2]][4], rows[m[2]][5]) for m in members]
    unit_keys = [tuple(face_keys[s:s + n]) if n > 1 else face_keys[s] for s, n in zip(starts.tolist(), sizes.tolist())]
    multi = np.flatnonzero(sizes > 1)
    for pid, refs in references.items():
        col = index[pid]
        R = None

        def refs_matrix():
            nonlocal R
            if R is None:
                R = reference_vectors[[r[3] for r in refs]]
            return R

        def scorer(vectors):
            def run(idx):
                Rm = refs_matrix()
                centre = Rm.mean(0)
                centre /= max(1e-9, float(np.linalg.norm(centre)))
                out = np.empty(len(idx), dtype=np.float32)
                for a in range(0, len(idx), 4096):
                    block = vectors[idx[a:a + 4096]]
                    out[a:a + len(block)] = np.maximum(block @ centre, _top3(block @ Rm.T))
                return out
            return run

        signature = tuple(ref[:3] for ref in refs)
        per_face = cache.column(pid, signature, face_keys, scorer(X))
        per_face = np.maximum(per_face, X @ C[col])                       # best of centre and confirmed faces
        M[:, col] = np.add.reduceat(per_face, starts) / sizes
        unit_ref = per_face[starts].copy()                                # a single face is its own mean
        if len(multi):                                                    # tracks: their mean face too
            from_mean = cache.column(pid, signature, [unit_keys[i] for i in multi], scorer(V[multi]))
            unit_ref[multi] = np.maximum(from_mean, U[multi, col])
        U[:, col] = unit_ref
    cache.keep_only(set(references), set(face_keys) | set(unit_keys))

    score = np.maximum(U, M)
    own_cols = np.array([index[g[0][1]] for g in groups], dtype=np.int64)
    rows_idx = np.arange(len(groups))
    own_sim = score[rows_idx, own_cols].copy()
    score[rows_idx, own_cols] = -1.0
    runner = score.max(1) if score.shape[1] > 1 else np.full(len(groups), -1.0, dtype=np.float32)
    confident = (own_sim >= threshold) & (own_sim - np.maximum(runner, 0.0) >= margin)

    out = {}
    for g, (members_, own, r, c) in enumerate(zip(groups, own_sim.tolist(), runner.tolist(), confident.tolist())):
        for face_id, person_id, _ in members_:
            out[face_id] = (person_id, round(own, 4), round(r, 4), int(c))
    written = _write(conn, out)
    n_confident = sum(v[3] for v in out.values())
    return {"suggested": len(rows), "scored": len(out), "confident": n_confident, "uncertain": len(rows) - n_confident,
            "threshold": threshold, "margin": margin, "written": written, "seconds": round(time.perf_counter() - started, 2)}


def _write(conn, out: dict) -> int:
    """Write only what changed: new or different rows, and rows of faces no longer suggested."""
    current = {r[0]: (r[1], r[2], r[3], r[4]) for r in
               conn.execute("SELECT face_id, person_id, similarity, runner_up, confident FROM face_confidence")}
    gone = [fid for fid in current if fid not in out]
    changed = [(fid, *v) for fid, v in out.items() if current.get(fid) != v]
    for a in range(0, len(gone), 900):
        chunk = gone[a:a + 900]
        conn.execute(f"DELETE FROM face_confidence WHERE face_id IN ({','.join('?' * len(chunk))})", chunk)
    conn.executemany("INSERT INTO face_confidence(face_id, person_id, similarity, runner_up, confident) VALUES (?,?,?,?,?) "
                     "ON CONFLICT(face_id) DO UPDATE SET person_id=excluded.person_id, similarity=excluded.similarity, "
                     "runner_up=excluded.runner_up, confident=excluded.confident, computed_at=CURRENT_TIMESTAMP", changed)
    return len(gone) + len(changed)


def summary(conn) -> dict:
    """Current counts: confirmed by you, confident suggestions, suggestions that need a look, unknown."""
    conn.execute(TABLE)
    active = "f.deleted_at IS NULL AND m.deleted_at IS NULL AND m.missing = 0"
    one = lambda sql: conn.execute(f"SELECT COUNT(*) FROM faces f JOIN media m ON m.id=f.media_id WHERE {active} AND {sql}").fetchone()[0]  # noqa: E731
    suggested = one("f.review_state='unreviewed' AND f.person_id IS NOT NULL")
    uncertain = one(f"f.review_state='unreviewed' AND f.person_id IS NOT NULL AND {NEEDS_REVIEW}")
    threshold, margin = settings(conn)
    return {"confirmed": one("f.review_state='confirmed'"), "rejected": one("f.review_state='rejected'"),
            "suggested": suggested, "confident": suggested - uncertain, "uncertain": uncertain,
            "unknown": one("f.review_state='unreviewed' AND f.person_id IS NULL"),
            "threshold": threshold, "margin": margin}
