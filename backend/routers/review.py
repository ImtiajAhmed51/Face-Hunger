"""Review API routes."""

from __future__ import annotations

import json
from typing import Any, Optional

from fastapi import APIRouter, Request

from ..deps import cluster, db
from ..services.presenters import (
    _face_row,
    _page,
    _require_csrf,
    _review_threshold,
)

router = APIRouter()

@router.get("/api/review")
def list_review(
    page: int = 1,
    limit: int = 30,
    person_id: Optional[int] = None,
    deleted: bool = False,
    include_confident: bool = False,
):
    """Review queue: at most one face per person per media (best quality wins).

    Same person appearing many times in one video is shown once.
    Uses a single pass with window + LIMIT so we never materialize the full
    unreviewed set into memory on every page request.
    """
    page = max(1, page)
    limit = max(1, min(limit, 100))
    offset = (page - 1) * limit
    where = [] if deleted else ["f.review_state = 'unreviewed'", "m.missing = 0"]
    params: list[Any] = []
    if deleted:
        where.append("f.deleted_at IS NOT NULL")
    else:
        where.append("f.deleted_at IS NULL")
        where.append("m.deleted_at IS NULL")
    if person_id is not None:
        where.append("f.person_id = ?")
        params.append(person_id)
    if not deleted and not include_confident:
        # Confident suggestions are left out (they stay suggestions; include_confident shows them too).
        from ..review_confidence import NEEDS_REVIEW
        where.append(NEEDS_REVIEW)
    where_sql = " AND ".join(where)
    if deleted:
        total = db.one(f"SELECT COUNT(*) c FROM faces f JOIN media m ON m.id=f.media_id WHERE {where_sql}", tuple(params))["c"]
        rows = db.all(f"SELECT f.* FROM faces f JOIN media m ON m.id=f.media_id WHERE {where_sql} "
                      "ORDER BY f.deleted_at DESC, f.id LIMIT ? OFFSET ?", (*params, limit, offset))
        return _page([_face_row(r, _review_threshold()) for r in rows], total, page, limit)
    # Deduplicate: one representative face per (media, person) or (media, track)
    # or the face itself when neither is set.
    # Partition key is precomputed as an expression that indexes can help filter.
    dedupe_inner = f"""
          SELECT f.*, m.kind AS _media_kind, m.captured_at AS _captured_at, m.duration AS _media_duration,
            ROW_NUMBER() OVER (
              PARTITION BY f.media_id,
                CASE
                  WHEN f.person_id IS NOT NULL THEN 'p:' || f.person_id
                  WHEN f.track_id IS NOT NULL THEN 't:' || f.track_id
                  ELSE 'f:' || f.id
                END
              ORDER BY COALESCE(f.quality, 0) DESC, f.detection DESC, f.id
            ) AS _rn
          FROM faces f
          JOIN media m ON m.id = f.media_id
          WHERE {where_sql}
    """
    # Count only the deduped rows without pulling full face payloads twice.
    # SQLite evaluates the window once; we avoid SELECT * in the count path.
    total = int((db.one(
        f"SELECT COUNT(*) AS c FROM (SELECT 1 FROM ({dedupe_inner}) ranked WHERE _rn = 1)",
        tuple(params),
    ) or {}).get("c") or 0)
    rows = db.all(
        f"""SELECT * FROM ({dedupe_inner}) ranked
            WHERE _rn = 1
            ORDER BY similarity IS NULL, similarity ASC, id
            LIMIT ? OFFSET ?""",
        (*params, limit, offset),
    )
    rt = _review_threshold()
    return _page([_face_row(r, rt) for r in rows], total, page, limit)
@router.get("/api/review/training")
def matching_training_status():
    from ..match_learning import status
    return status(db)


@router.post("/api/review/training")
def train_local_matching(request: Request):
    _require_csrf(request)
    from ..match_learning import train
    report = train(db)
    cluster.invalidate()
    return report


@router.delete("/api/review/training")
def disable_local_matching(request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        conn.execute("DELETE FROM settings WHERE key IN ('local_match_model','local_match_training')")
    cluster.invalidate()
    return {"ok": True}


@router.post("/api/review/reset-automatic")
def reset_automatic_confirmations(request: Request, dry_run: bool = False):
    """Faces the app confirmed on its own become suggestions again; everything a person confirmed
    stays. ``dry_run`` only counts. Undo with POST /api/audit/{audit_id}/undo."""
    _require_csrf(request)
    from ..deps import services
    return services().library.reset_automatic_confirmations(dry_run=dry_run)


@router.post("/api/review/reidentify")
def reidentify(request: Request, dry_run: bool = True):
    """Place every face nobody decided on again, from the stored embeddings, at the current matching
    threshold. Confirmed and rejected faces, names and rejections stay. ``dry_run`` (default) only
    reports. Undo with POST /api/audit/{audit_id}/undo."""
    _require_csrf(request)
    from ..deps import services
    row = db.one("SELECT value FROM settings WHERE key='matching_threshold'")
    threshold = float(json.loads(row["value"])) if row else 0.35
    return services().library.reidentify(threshold, dry_run=dry_run)


@router.get("/api/review/smart")
def smart_review(limit: int = 30, skip: str = ""):
    """The reviews that help most, first.

    Every unconfirmed face is compared with its own person and with the closest other person; the
    smaller that difference, the less sure the match is. A video track (one person, seen continuously)
    is one decision, so a single answer settles all of its faces. Ranked by doubt, weighted by how
    many faces one answer settles. ``skip``: comma-separated face ids already shown (skipped).
    """
    import math
    from pathlib import Path

    import numpy as np

    from ..deps import config
    from ..services.presenters import _display_name

    limit = max(1, min(int(limit), 100))
    skipped = {int(x) for x in skip.split(",") if x.strip().isdigit()}
    rows = db.all("""SELECT f.id, f.person_id, f.media_id, f.track_id, f.timestamp, f.quality, f.embedding_offset, m.kind
        FROM faces f JOIN media m ON m.id=f.media_id
        WHERE f.review_state='unreviewed' AND f.person_id IS NOT NULL AND f.deleted_at IS NULL
          AND m.deleted_at IS NULL AND m.missing=0 AND {NEEDS_REVIEW}""".format(NEEDS_REVIEW=_needs_review()))
    people = db.all("SELECT id, name, centroid, face_count, representative_face_id FROM people "
                    "WHERE face_count>0 AND centroid IS NOT NULL")
    if not rows or len(people) < 2:
        return {"items": [], "pending_faces": len(rows)}
    pid_index = {p["id"]: i for i, p in enumerate(people)}
    C = np.stack([np.frombuffer(p["centroid"], dtype="<f4") for p in people]).astype(np.float32)
    C /= np.maximum(1e-9, np.linalg.norm(C, axis=1, keepdims=True))
    path = Path(config.data_dir) / "embeddings.bin"
    records = path.stat().st_size // 2048
    mapped = np.memmap(str(path), dtype="<f4", mode="r", shape=(records, 512))
    units: dict[tuple, list] = {}
    for r in rows:
        if r["person_id"] not in pid_index or r["embedding_offset"] // 2048 >= records:
            continue
        key = (r["media_id"], r["track_id"], r["person_id"]) if r["track_id"] is not None else ("face", r["id"])
        units.setdefault(key, []).append(r)
    keys = list(units)
    offsets = [[m["embedding_offset"] // 2048 for m in units[k]] for k in keys]
    flat = np.array([o for group in offsets for o in group], dtype=np.int64)
    X = np.asarray(mapped[flat], dtype=np.float32)
    X /= np.maximum(1e-9, np.linalg.norm(X, axis=1, keepdims=True))
    V = np.empty((len(keys), 512), dtype=np.float32)
    pos = 0
    for i, group in enumerate(offsets):
        v = X[pos:pos + len(group)].mean(0)
        V[i] = v / max(1e-9, float(np.linalg.norm(v)))
        pos += len(group)
    S = V @ C.T
    apart = {(min(a, b), max(a, b)) for a, b in (tuple(r) for r in db.all("SELECT person_a, person_b FROM separate_people"))}
    scored = []
    for i, k in enumerate(keys):
        members = units[k]
        own = members[0]["person_id"]
        oi = pid_index[own]
        sims = S[i].copy()
        own_sim = float(sims[oi])
        sims[oi] = -1.0
        alt = int(np.argmax(sims))
        alt_sim = float(sims[alt])
        alt_id = people[alt]["id"]
        if (min(own, alt_id), max(own, alt_id)) in apart:
            alt_sim = -1.0
        margin = own_sim - max(alt_sim, 0.0)
        # Doubt: 1 when the closest other person is as close as the own one, 0 from a clear 0.35 lead.
        doubt = 1.0 - min(1.0, max(0.0, margin / 0.35))
        if own_sim < 0.30:
            doubt = max(doubt, 0.9)      # barely like their own person: probably someone else
        rep = max(members, key=lambda m: (m["quality"] or 0, -m["id"]))
        if rep["id"] in skipped:
            continue
        scored.append((doubt * math.log2(1 + len(members)), doubt, i, k, rep, own_sim, alt, alt_sim))
    scored.sort(key=lambda item: -item[0])
    items = []
    for priority, doubt, i, k, rep, own_sim, alt, alt_sim in scored[:limit]:
        members = units[k]
        own = people[pid_index[members[0]["person_id"]]]
        other = people[alt]
        items.append({
            "face_id": rep["id"], "media_id": rep["media_id"], "timestamp": rep["timestamp"], "kind": rep["kind"],
            "face_ids": [m["id"] for m in members][:500], "faces": len(members),
            "doubt": round(doubt, 3), "similarity": round(own_sim, 3),
            "person": {"id": own["id"], "name": _display_name(own["name"], own["id"]), "face_id": own["representative_face_id"]},
            "alternative": None if alt_sim <= 0 else {"id": other["id"], "name": _display_name(other["name"], other["id"]),
                                                       "face_id": other["representative_face_id"], "similarity": round(alt_sim, 3)},
        })
    return {"items": items, "pending_faces": len(rows), "units": len(scored)}



def _needs_review() -> str:
    from ..review_confidence import NEEDS_REVIEW
    return NEEDS_REVIEW


@router.get("/api/review/confidence")
def review_confidence_summary():
    """How many faces are confirmed, confident suggestions (not in review), uncertain (in review), unknown."""
    from ..review_confidence import summary
    with db.connect() as conn:
        return summary(conn)


@router.post("/api/review/confidence")
def review_confidence_recompute(request: Request):
    """Score every suggestion again now (normally done in the background after changes)."""
    _require_csrf(request)
    from ..deps import config
    from ..review_confidence import compute, summary
    with db.connect() as conn:
        result = compute(conn, config.data_dir)
    with db.connect() as conn:
        return {**result, "summary": summary(conn)}
