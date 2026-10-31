"""Non-destructive edits: crop, rotate/flip, rating, labels, flags, history and revert."""

from __future__ import annotations


from fastapi import APIRouter, HTTPException, Request

from .. import edits as model
from ..deps import db, services
from ..schemas import EditPatchBody, EditRevertBody
from ..services.presenters import _require_csrf

router = APIRouter()


def _exists(media_id: int) -> None:
    if not db.one("SELECT id FROM media WHERE id=?", (media_id,)):
        raise HTTPException(404, "Media not found")


@router.get("/api/media/{media_id}/edits")
def get_edits(media_id: int):
    _exists(media_id)
    return services().edits.detail(media_id)


@router.patch("/api/media/{media_id}/edits")
def patch_edits(media_id: int, body: EditPatchBody, request: Request):
    """Change only the fields sent. The original file is never modified."""
    _require_csrf(request)
    _exists(media_id)
    try:
        return services().edits.update(media_id, body.model_dump(exclude_unset=True))
    except model.EditError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/api/media/{media_id}/edits/revert")
def revert_edits(media_id: int, request: Request, body: EditRevertBody | None = None):
    """Without a body: back to the original view. With history_id: undo that step."""
    _require_csrf(request)
    _exists(media_id)
    try:
        return services().edits.revert(media_id, body.history_id if body else None)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
