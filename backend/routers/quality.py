"""Quality signals and best-shot scores."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..deps import db, services

router = APIRouter()


@router.get("/api/media/{media_id}/quality")
def media_quality(media_id: int):
    if not db.one("SELECT id FROM media WHERE id=?", (media_id,)):
        raise HTTPException(404, "Media not found")
    return services().quality.for_media(media_id)
