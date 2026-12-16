"""OCR routes: on-demand text recognition in photos and background library OCR scan."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

from ..deps import config, db
from ..services.ocr import get_ocr_index
from ..services.presenters import _require_csrf, offline_guard

router = APIRouter()


@router.get("/api/ocr/status")
def ocr_status():
    return get_ocr_index(config.data_dir).stats(db)


@router.post("/api/ocr/scan")
def ocr_start_scan(request: Request):
    _require_csrf(request)
    return get_ocr_index(config.data_dir).start_scan(db)


@router.post("/api/ocr/stop")
def ocr_stop_scan(request: Request):
    _require_csrf(request)
    return get_ocr_index(config.data_dir).stop_scan(db)


@router.get("/api/media/{media_id}/ocr")
def media_ocr(media_id: int):
    row = db.one("SELECT * FROM media WHERE id=? AND deleted_at IS NULL", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    if row["kind"] != "photo" or row["missing"]:
        return {"media_id": media_id, "lines": [], "text": "", "available": False}
    offline_guard(row)
    return get_ocr_index(config.data_dir).get_or_extract(media_id, Path(row["path"]))
