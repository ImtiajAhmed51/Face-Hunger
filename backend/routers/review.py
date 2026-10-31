"""Review API routes."""

from __future__ import annotations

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
          SELECT f.*,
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
