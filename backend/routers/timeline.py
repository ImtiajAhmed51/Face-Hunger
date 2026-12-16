"""Media counts per capture day, for the Photos and Timeline scrubber."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter

from ..deps import db

router = APIRouter()
DAY_EXPR = "substr(COALESCE(m.captured_at, m.indexed_at), 1, 10)"


@router.get("/api/timeline")
def timeline(kind: Optional[str] = None, aspects: bool = False):
    """Media counts per capture day, newest first (same ordering as /api/media?sort=date).

    With ``aspects``, also every item's width/height ratio in that same order (0 when unknown), so the
    client can lay out justified rows for the whole library before any page of media is loaded."""
    where, params = ["m.deleted_at IS NULL"], []
    if kind in ("photo", "video"):
        where.append("m.kind = ?")
        params.append(kind)
    rows = db.all(f"SELECT {DAY_EXPR} AS day, COUNT(*) AS n, "
                  "SUM(CASE WHEN m.date_source IN ('mtime','filename') THEN 1 ELSE 0 END) AS guessed "
                  f"FROM media m WHERE {' AND '.join(where)} GROUP BY day ORDER BY day DESC", tuple(params))
    days = [[r["day"], r["n"]] for r in rows if r["day"]]
    undated = sum(r["n"] for r in rows if not r["day"])
    result = {"days": days, "total": sum(d[1] for d in days) + undated, "undated": undated,
              "guessed": sum(int(r["guessed"] or 0) for r in rows)}
    if aspects:
        # Dated items first (newest day first), then undated: the order the client lays out sections in.
        ratio = ("CASE WHEN m.width>0 AND m.height>0 THEN ROUND(CAST(m.width AS REAL)/m.height, 3) ELSE 0 END")
        dated = db.all(f"SELECT {ratio} r FROM media m WHERE {' AND '.join(where)} AND {DAY_EXPR} IS NOT NULL "
                       "ORDER BY COALESCE(m.captured_at, m.indexed_at) DESC, m.id DESC", tuple(params))
        undated_rows = db.all(f"SELECT {ratio} r FROM media m WHERE {' AND '.join(where)} AND {DAY_EXPR} IS NULL "
                              "ORDER BY m.id DESC", tuple(params)) if undated else []
        result["aspects"] = [r["r"] for r in dated] + [r["r"] for r in undated_rows]
    return result
