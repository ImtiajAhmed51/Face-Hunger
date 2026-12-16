"""The confidence computation exactly as it was before Phase A (full recompute every time).

Kept only as a test oracle: tests/test_confidence_incremental.py checks that the incremental
``backend.review_confidence.compute`` gives the same result. Not used by the application.
"""
from __future__ import annotations

import time
from pathlib import Path

import numpy as np

from backend.review_confidence import CONFIRMED_PER_PERSON, TABLE, settings


def compute_reference(conn, data_dir) -> dict:
    """Score every suggested face; write ``face_confidence``. ``conn`` is a writable sqlite3 connection."""
    conn.execute(TABLE)
    threshold, margin = settings(conn)
    rows = conn.execute("""SELECT f.id, f.person_id, f.media_id, f.track_id, f.embedding_offset
        FROM faces f JOIN media m ON m.id = f.media_id
        WHERE f.review_state = 'unreviewed' AND f.person_id IS NOT NULL AND f.deleted_at IS NULL
          AND m.deleted_at IS NULL AND m.missing = 0""").fetchall()
    people = conn.execute("SELECT id, centroid FROM people WHERE face_count > 0 AND centroid IS NOT NULL").fetchall()
    started = time.perf_counter()
    if not rows or not people:
        conn.execute("DELETE FROM face_confidence")
        return {"suggested": len(rows), "confident": 0, "uncertain": len(rows), "threshold": threshold, "margin": margin}
    index = {p[0]: i for i, p in enumerate(people)}
    C = np.stack([np.frombuffer(p[1], dtype="<f4") for p in people]).astype(np.float32)
    C /= np.maximum(1e-9, np.linalg.norm(C, axis=1, keepdims=True))
    path = Path(data_dir) / "embeddings.bin"
    records = path.stat().st_size // 2048
    mapped = np.memmap(str(path), dtype="<f4", mode="r", shape=(records, 512))

    def load(offsets):
        X = np.asarray(mapped[np.asarray(offsets, dtype=np.int64)], dtype=np.float32)
        return X / np.maximum(1e-9, np.linalg.norm(X, axis=1, keepdims=True))

    # Same score as the person page's Quick review: the best of the likeness to the person's cluster
    # centre, to the average confirmed face, and the mean of the three most alike confirmed faces.
    confirmed = conn.execute("""SELECT person_id, embedding_offset FROM (
        SELECT f.person_id, f.embedding_offset, ROW_NUMBER() OVER (PARTITION BY f.person_id ORDER BY f.quality DESC) rn
        FROM faces f WHERE f.review_state='confirmed' AND f.manual=1 AND f.deleted_at IS NULL AND f.person_id IS NOT NULL)
        WHERE rn <= ? ORDER BY person_id""", (CONFIRMED_PER_PERSON,)).fetchall()
    confirmed = [(pid, off // 2048) for pid, off in confirmed if pid in index and off // 2048 < records]
    slices: list[tuple[int, int, int]] = []          # (people column, start, end) into R
    R = load([o for _, o in confirmed]) if confirmed else np.zeros((0, 512), np.float32)
    centres = []
    i = 0
    while i < len(confirmed):
        j = i
        while j < len(confirmed) and confirmed[j][0] == confirmed[i][0]:
            j += 1
        slices.append((index[confirmed[i][0]], i, j))
        c = R[i:j].mean(0)
        centres.append(c / max(1e-9, float(np.linalg.norm(c))))
        i = j

    # One appearance = one decision: a video track's faces share one score (the mean of theirs).
    units: dict[tuple, list] = {}
    for face_id, person_id, media_id, track_id, offset in rows:
        if person_id not in index or offset // 2048 >= records:
            continue
        key = (media_id, track_id, person_id) if track_id is not None else ("face", face_id)
        units.setdefault(key, []).append((face_id, person_id, offset // 2048))
    def score(X):
        block = X @ C.T
        if slices:
            sims = X @ R.T
            for (col, s0, s1), centre in zip(slices, centres):
                part = sims[:, s0:s1]
                k = min(3, s1 - s0)
                top = np.partition(part, part.shape[1] - k, axis=1)[:, -k:].mean(1)
                block[:, col] = np.maximum(block[:, col], np.maximum(X @ centre, top))
        return block

    groups = list(units.values())
    members_flat = [m for members in groups for m in members]
    P = np.empty((len(members_flat), len(people)), dtype=np.float32)      # each face on its own
    for a in range(0, len(members_flat), 2048):
        X = load([m[2] for m in members_flat[a:a + 2048]])
        P[a:a + len(X)] = score(X)
    U = np.empty((len(groups), len(people)), dtype=np.float32)            # each appearance's mean face
    pos = 0
    for a in range(0, len(groups), 2048):
        chunk = groups[a:a + 2048]
        V = np.empty((len(chunk), 512), dtype=np.float32)
        for i, members in enumerate(chunk):
            v = load([m[2] for m in members]).mean(0)
            V[i] = v / max(1e-9, float(np.linalg.norm(v)))
        U[a:a + len(chunk)] = score(V)
    out = []
    pos = 0
    for g, members in enumerate(groups):
        # A track counts as one appearance: its mean face, or the mean of its faces' scores, whichever is higher.
        score_row = np.maximum(U[g], P[pos:pos + len(members)].mean(0))
        pos += len(members)
        score = score_row
        own = members[0][1]
        own_sim = float(score[index[own]])
        score[index[own]] = -1.0
        runner = float(score.max()) if len(score) > 1 else -1.0
        confident = int(own_sim >= threshold and own_sim - max(runner, 0.0) >= margin)
        out += [(face_id, own, round(own_sim, 4), round(runner, 4), confident) for face_id, *_ in members]
    conn.execute("DELETE FROM face_confidence")
    conn.executemany("INSERT INTO face_confidence(face_id, person_id, similarity, runner_up, confident) VALUES (?,?,?,?,?)", out)
    confident = sum(r[4] for r in out)
    return {"suggested": len(rows), "scored": len(out), "confident": confident, "uncertain": len(rows) - confident,
            "threshold": threshold, "margin": margin, "seconds": round(time.perf_counter() - started, 2)}
