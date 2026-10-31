"""Media counts per capture day, for the Photos and Timeline scrubber."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter

from ..deps import db

router = APIRouter()
DAY_EXPR = "substr(COALESCE(m.captured_at, m.indexed_at), 1, 10)"


@router.get("/api/timeline")
def timeline(kind: Optional[str] = None):
    """Media counts per capture day, newest first (same ordering as /api/media?sort=date)."""
    where, params = ["m.deleted_at IS NULL"], []
    if kind in ("photo", "video"):
        where.append("m.kind = ?")
        params.append(kind)
    rows = db.all(f"SELECT {DAY_EXPR} AS day, COUNT(*) AS n, "
                  "SUM(CASE WHEN m.date_source IN ('mtime','filename') THEN 1 ELSE 0 END) AS guessed "
                  f"FROM media m WHERE {' AND '.join(where)} GROUP BY day ORDER BY day DESC", tuple(params))
    days = [[r["day"], r["n"]] for r in rows if r["day"]]
    undated = sum(r["n"] for r in rows if not r["day"])
    return {"days": days, "total": sum(d[1] for d in days) + undated, "undated": undated,
            "guessed": sum(int(r["guessed"] or 0) for r in rows)}
