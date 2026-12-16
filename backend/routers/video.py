"""Video intelligence: tracks, keyframes, moments, person moments and clip export."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from ..deps import db, services
from ..schemas import MomentSearchBody
from ..services.presenters import _require_csrf
from ..services.thumbnails import usable_legacy_video_cover

router = APIRouter()


def _video(media_id: int) -> dict:
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row or row["kind"] != "video":
        raise HTTPException(404, "Video not found")
    return row


@router.get("/api/media/{media_id}/video")
def video_detail(media_id: int):
    """Face tracks, per-person segments (for scrub-bar markers and timestamp chips) and keyframes."""
    _video(media_id)
    return services().video.detail(media_id)


@router.get("/api/keyframes/{keyframe_id}/image")
def keyframe_image(keyframe_id: int, skim: bool = False):
    path = services().video.keyframe_path(keyframe_id)
    if not path.is_file() or (skim and not usable_legacy_video_cover(path)):
        raise HTTPException(404, "Keyframe not found")
    # no-cache: ids restart after a fresh scan, so the same URL can mean another picture; revalidate (cheap 304).
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.post("/api/search/moments")
def search_moments(body: MomentSearchBody, request: Request):
    """Text -> video moments (SigLIP 2 over scene keyframes)."""
    _require_csrf(request)
    if not body.text.strip():
        raise HTTPException(400, "text required")
    return services().video.search_moments(body.text.strip(), limit=body.limit, people=body.people or None)


@router.get("/api/people/{person_id}/moments")
def person_moments(person_id: int):
    """Every video this person appears in, with timestamped segments."""
    if not db.one("SELECT id FROM people WHERE id=?", (person_id,)):
        raise HTTPException(404, "Person not found")
    items = services().video.person_moments(person_id)
    return {"items": items, "total": len(items)}
