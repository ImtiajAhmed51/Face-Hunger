"""Geotagged media map endpoint (100% local, zero external network calls)."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Query

from ..deps import db

router = APIRouter()


@router.get("/api/map")
def map_points(person_id: Optional[int] = Query(None)):
    params: list = []
    person_clause = ""
    if person_id is not None:
        person_clause = """
            AND EXISTS (
                SELECT 1 FROM faces f
                WHERE f.media_id = m.id AND f.person_id = ?
                  AND f.deleted_at IS NULL AND f.review_state != 'rejected'
            )
        """
        params.append(int(person_id))

    rows = db.all(
        f"""SELECT m.id, m.kind, m.name, m.captured_at, m.gps_lat AS lat, m.gps_lon AS lon
            FROM media m
            WHERE m.deleted_at IS NULL AND m.missing = 0
              AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL
              AND m.gps_lat BETWEEN -90 AND 90 AND m.gps_lon BETWEEN -180 AND 180
              {person_clause}
            ORDER BY COALESCE(m.captured_at, m.indexed_at) DESC, m.id DESC
            LIMIT 15000""",
        tuple(params),
    )

    people = db.all(
        """SELECT p.id, COALESCE(NULLIF(TRIM(p.name), ''), 'Person ' || p.id) AS display_name,
                  p.representative_face_id, COUNT(DISTINCT m.id) AS geo_count
           FROM people p
           JOIN faces f ON f.person_id = p.id AND f.deleted_at IS NULL AND f.review_state != 'rejected'
           JOIN media m ON m.id = f.media_id AND m.deleted_at IS NULL AND m.missing = 0
                        AND m.gps_lat IS NOT NULL AND m.gps_lon IS NOT NULL
           WHERE p.face_count > 0
           GROUP BY p.id
           ORDER BY (p.name IS NOT NULL AND TRIM(p.name) != '') DESC, geo_count DESC
           LIMIT 30"""
    )
    return {"items": rows, "total": len(rows), "people": people}
