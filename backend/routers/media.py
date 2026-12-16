"""Media API routes."""

from __future__ import annotations

import io
import json
import os
import stat
import tempfile
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse

from .. import edits as edit_model
from .. import imaging, scoring
from ..deps import cluster, config, db, services, video_compat
from ..media_http import hover_clip, media_response, storyboard
from ..media_processing import _ffmpeg_bin, load_image
from ..netlib import is_protected
from ..schemas import ConfirmBody, MoveMediaBody, PurgeMediaBody
from ..services.media_locations import update_media_location
from ..services.person_outlines import subject_scene
from ..services.presenters import (
    _face_row,
    _media_row,
    _now,
    _page,
    _require_csrf,
    _review_threshold,
    offline_guard,
)
from ..services.soft_originals import (
    _list_converted_backups,
    _list_soft_originals,
    _resolve_soft_original,
    _restored_path_from_soft,
)
from ..services.thumbnails import (
    cache_video_cover,
    grid_preview,
    lqip_data_url,
    thumbnail_decode,
    thumbnail_headers,
    thumbnail_request,
    thumbnail_unchanged,
    usable_legacy_video_cover,
    video_cover_path,
)

router = APIRouter()

@router.get("/api/media")
def list_media(
    kind: Optional[str] = None,
    people: Optional[str] = None,
    exclude_people: Optional[str] = None,
    mode: str = "ANY",
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    confidence: Optional[float] = None,
    reviewed: Optional[str] = None,
    excluded: bool = False,
    deleted: bool = False,
    no_faces: bool = False,
    no_people: bool = Query(False, description="Only media in which no face belongs to a person"),
    sort: str = "date",
    page: int = 1,
    limit: int = 60,
    q: str = "",
    event: Optional[int] = Query(None, description="Only media in this event"),
    album: Optional[int] = Query(None, description="Only media in this album (album order)"),
    rating_min: Optional[int] = Query(None, ge=1, le=5, description="Only media rated at least this"),
    label: Optional[str] = Query(None, description="Only media with this colour label"),
    flag: Optional[str] = Query(None, description="pick | reject | unflagged"),
    favorite: bool = Query(False, description="Only favorites"),
    aspects: bool = Query(False, description="Instead of a page: every match's width/height ratio, in list order"),
    people_in_view: bool = Query(False, description="Instead of media: the people who appear in these media, "
                                 "with how many of them each is in (for 'hide people')"),
    person_q: str = Query("", description="With people_in_view: only people whose name matches"),
):
    """sort: date (default, newest first) | size_desc | size_asc | name
    people: include media that contain these people
    exclude_people: hide media that contain any of these people
    """
    page = max(1, page)
    limit = max(1, min(limit, 200))
    offset = (page - 1) * limit

    where = ["1=1"]
    params: list[Any] = []

    if not deleted:
        where.append("m.deleted_at IS NULL")
    else:
        where.append("m.deleted_at IS NOT NULL")

    if kind in ("photo", "video"):
        where.append("m.kind = ?")
        params.append(kind)

    if date_from:
        where.append("m.captured_at >= ?")
        params.append(date_from)
    if date_to:
        where.append("m.captured_at <= ?")
        params.append(date_to + "T23:59:59" if len(date_to) == 10 else date_to)

    if q.strip():
        where.append("(m.name LIKE ? OR m.path LIKE ?)")
        params.extend([f"%{q.strip()}%", f"%{q.strip()}%"] )

    if event is not None:
        where.append("EXISTS (SELECT 1 FROM event_media em WHERE em.media_id = m.id AND em.event_id = ?)")
        params.append(event)
    if album is not None:
        where.append("EXISTS (SELECT 1 FROM album_media am WHERE am.media_id = m.id AND am.album_id = ?)")
        params.append(album)
    if favorite:
        where.append("EXISTS (SELECT 1 FROM favorites fv WHERE fv.media_id = m.id)")
    if rating_min is not None:
        where.append("EXISTS (SELECT 1 FROM media_edits me WHERE me.media_id = m.id AND me.rating >= ?)")
        params.append(rating_min)
    if label:
        where.append("EXISTS (SELECT 1 FROM media_edits me WHERE me.media_id = m.id AND lower(me.label) = lower(?))")
        params.append(label)
    if flag in ("pick", "reject"):
        where.append("EXISTS (SELECT 1 FROM media_edits me WHERE me.media_id = m.id AND me.flag = ?)")
        params.append(flag)
    elif flag == "unflagged":
        where.append("NOT EXISTS (SELECT 1 FROM media_edits me WHERE me.media_id = m.id AND me.flag IS NOT NULL)")

    if no_faces:
        # Media with zero non-deleted faces
        where.append(
            """NOT EXISTS (
                SELECT 1 FROM faces f
                WHERE f.media_id = m.id AND f.deleted_at IS NULL
            )"""
        )

    if no_people:
        # "Others": nobody recognised in it (no faces at all, or only unknown / rejected faces).
        where.append(
            """NOT EXISTS (
                SELECT 1 FROM faces f WHERE f.media_id = m.id AND f.deleted_at IS NULL
                  AND f.person_id IS NOT NULL AND f.review_state != 'rejected'
            )"""
        )

    people_ids: list[int] = []
    if people:
        try:
            people_ids = [int(x) for x in people.split(",") if x.strip()]
        except ValueError:
            raise HTTPException(400, "Invalid people filter")

    if people_ids:
        placeholders = ",".join("?" * len(people_ids))
        if mode.upper() == "ALL":
            where.append(
                f"""(
                SELECT COUNT(DISTINCT f.person_id) FROM faces f
                WHERE f.media_id = m.id AND f.deleted_at IS NULL AND f.person_id IN ({placeholders})
                  AND f.review_state != 'rejected'
                  {"AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id=f.media_id AND e.person_id=f.person_id)" if not excluded else ""}
              ) = ?"""
            )
            params.extend(people_ids)
            params.append(len(people_ids))
        else:
            where.append(
                f"""EXISTS (
                SELECT 1 FROM faces f WHERE f.media_id = m.id AND f.deleted_at IS NULL
                  AND f.person_id IN ({placeholders}) AND f.review_state != 'rejected'
                  {"AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id=f.media_id AND e.person_id=f.person_id)" if not excluded else ""}
              )"""
            )
            params.extend(people_ids)

    exclude_ids: list[int] = []
    if exclude_people:
        try:
            exclude_ids = [int(x) for x in exclude_people.split(",") if x.strip()]
        except ValueError:
            raise HTTPException(400, "Invalid exclude_people filter")
    if exclude_ids:
        placeholders = ",".join("?" * len(exclude_ids))
        # Hide any media that still has a non-rejected face of these people
        where.append(
            f"""NOT EXISTS (
                SELECT 1 FROM faces f WHERE f.media_id = m.id AND f.deleted_at IS NULL
                  AND f.person_id IN ({placeholders}) AND f.review_state != 'rejected'
            )"""
        )
        params.extend(exclude_ids)

    if reviewed == "confirmed":
        where.append(
            """EXISTS (SELECT 1 FROM faces f WHERE f.media_id=m.id AND f.deleted_at IS NULL AND f.review_state='confirmed')"""
        )
    elif reviewed == "unreviewed":
        where.append(
            """EXISTS (SELECT 1 FROM faces f WHERE f.media_id=m.id AND f.deleted_at IS NULL AND f.review_state='unreviewed')"""
        )

    if confidence is not None:
        where.append(
            """EXISTS (SELECT 1 FROM faces f WHERE f.media_id=m.id AND f.deleted_at IS NULL
               AND f.similarity IS NOT NULL AND f.similarity >= ?)"""
        )
        params.append(confidence)

    sort_key = (sort or "date").strip().lower()
    if album is not None and sort_key == "date":  # albums keep the order items were added in
        sort_key = "album"
    if sort_key == "indexed":
        order_sql = "m.indexed_at DESC, m.id DESC"
    elif sort_key == "size_desc":
        order_sql = "m.size DESC, m.id DESC"
    elif sort_key == "size_asc":
        order_sql = "m.size ASC, m.id ASC"
    elif sort_key == "name":
        order_sql = "m.name COLLATE NOCASE ASC, m.id ASC"
    elif sort_key == "album":
        order_sql = (f"(SELECT am.position FROM album_media am WHERE am.media_id = m.id AND am.album_id = {int(album)}) ASC, m.id"
                     if album is not None else "m.id")
    elif sort_key == "date_asc":
        order_sql = "COALESCE(m.captured_at, m.indexed_at) ASC, m.id ASC"
    elif sort_key == "best":
        order_sql = (f"COALESCE((SELECT q.score FROM quality_scores q WHERE q.media_id=m.id "
                     f"AND q.formula_version={int(scoring.FORMULA_VERSION)}), -1) DESC, m.id DESC")
    else:
        order_sql = "COALESCE(m.captured_at, m.indexed_at) DESC, m.id DESC"

    where_sql = " AND ".join(where)
    if people_in_view:
        # Everyone who still appears in at least one item of this view (same filters, people already
        # hidden included). Hiding someone hides their items for everyone in them, so a person whose
        # items are all hidden has nothing left here and is not listed.
        from ..services.presenters import _display_name
        name_sql, name_params = "", []
        if person_q.strip():
            text = person_q.strip()
            name_sql = " AND (p.name LIKE ? OR ('Person ' || p.id) LIKE ?)"
            name_params = [f"%{text}%", f"%{text}%"]
        base = f"""FROM media m JOIN faces f ON f.media_id = m.id AND f.deleted_at IS NULL
                   AND f.review_state != 'rejected' AND f.person_id IS NOT NULL
                 JOIN people p ON p.id = f.person_id
                 WHERE {where_sql}{name_sql}"""
        all_params = (*params, *name_params)
        total = int((db.one(f"SELECT COUNT(DISTINCT f.person_id) AS c {base}", all_params) or {}).get("c") or 0)
        rows = db.all(f"""SELECT p.id, p.name, p.face_count, p.representative_face_id,
                   COUNT(DISTINCT m.id) AS media_left {base}
                   GROUP BY p.id ORDER BY media_left DESC, p.face_count DESC, p.id
                   LIMIT ? OFFSET ?""", (*all_params, limit, offset))
        items = [{"id": r["id"], "name": r["name"], "display_name": _display_name(r["name"], r["id"]),
                  "face_count": r["face_count"], "representative_face_id": r["representative_face_id"],
                  "media_left": r["media_left"]} for r in rows]
        return {"items": items, "total": total, "page": page, "limit": limit}
    if aspects:
        # Same filters and order as the pages, so a client can lay out justified rows for the whole list
        # before loading it. 0 means unknown size. ~6 bytes per item.
        ratio = "CASE WHEN m.width>0 AND m.height>0 THEN ROUND(CAST(m.width AS REAL)/m.height, 3) ELSE 0 END"
        found = db.all(f"SELECT {ratio} AS r FROM media m WHERE {where_sql} ORDER BY {order_sql}", tuple(params))
        return {"aspects": [r["r"] for r in found], "total": len(found)}
    total = int((db.one(f"SELECT COUNT(*) AS c FROM media m WHERE {where_sql}", tuple(params)) or {}).get("c") or 0)
    rows = db.all(
        f"""SELECT m.* FROM media m WHERE {where_sql}
            ORDER BY {order_sql}
            LIMIT ? OFFSET ?""",
        (*params, limit, offset),
    )
    return _page([_media_row(r) for r in rows], total, page, limit)


@router.get("/api/media/conversion-statuses")
def media_conversion_statuses(ids: str = Query("", description="Comma-separated media ids")):
    """Batch conversion status for grid badges (does not start conversion)."""
    out: dict[str, dict] = {}
    raw = [x.strip() for x in ids.split(",") if x.strip()]
    id_list: list[int] = []
    for x in raw[:120]:
        try:
            id_list.append(int(x))
        except ValueError:
            continue

    try:
        with video_compat._lock:
            active_ids = set(video_compat._active)
    except Exception:
        active_ids = set()

    for mid in set(id_list) | active_ids:
        row = db.one("SELECT kind,path,missing FROM media WHERE id=?", (mid,))
        if not row or row["kind"] != "video" or row.get("missing"):
            continue
        source = Path(row["path"])
        try:
            converted = video_compat.playback_path(mid, source).is_file()
        except OSError:
            continue  # offline library or missing file: one absent video must not fail the whole batch
        st = video_compat.status_response(mid)
        status = st.get("status") or ""
        if mid in active_ids or status in ("analyzing", "converting", "verifying", "replacing", "failed"):
            out[str(mid)] = st
        elif converted:
            out[str(mid)] = {"status": "completed", "progress": 100, "stage": "Converted playback copy"}
        elif (st.get("stage") == "Conversion available" or source.suffix.lower() not in (".mp4", ".mov", ".m4v", ".webm")) and source.is_file():
            out[str(mid)] = {"status": "needs_conversion", "progress": 0, "stage": "Convert for browser playback"}
        # A completed native playback check is not a conversion status.
    return {"items": out}

@router.get("/api/media/lqip")
def media_lqip(request: Request, ids: str = Query("", description="Comma-separated media ids (max 240)")):
    """Blur-up placeholders: ~400-byte data URLs built from cached thumbnails only."""
    wanted = []
    for raw in ids.split(",")[:240]:
        try:
            wanted.append(int(raw))
        except ValueError:
            continue
    out: dict[str, str] = {}
    if wanted:
        visible = " AND deleted_at IS NULL" if getattr(request.state, "read_only_viewer", False) else ""
        rows = db.all(
            f"SELECT id, kind, thumbnail, text_generation FROM media WHERE id IN ({','.join('?' * len(wanted))}){visible}",
            tuple(wanted),
        )
        thumbs = config.data_dir / "thumbnails"
        for row in rows:
            if row["kind"] == "video":
                path = video_cover_path(config.data_dir, row)
            else:
                path = thumbs / f"media-{row['id']}.jpg"
                if not path.is_file() and row.get("thumbnail"):
                    path = Path(row["thumbnail"])
            url = lqip_data_url(row["id"], path)
            if url:
                out[str(row["id"])] = url
    return {"items": out}

@router.get("/api/media/soft-originals")
def list_soft_originals():
    items = _list_soft_originals()
    return {"items": items, "total": len(items), "total_bytes": sum(int(i.get("size") or 0) for i in items)}

@router.post("/api/media/soft-originals/purge")
def purge_soft_originals(request: Request):
    """Permanently delete all soft-kept pre-conversion originals."""
    _require_csrf(request)
    items = _list_soft_originals()
    deleted = 0
    failed: list[dict] = []
    freed = 0
    for item in items:
        path = Path(item["original_path"])
        try:
            size = int(item.get("size") or 0)
            if path.is_file():
                path.unlink()
                deleted += 1
                freed += size
            mid = item.get("media_id")
            if mid is not None:
                with db.connect() as conn:
                    conn.execute(
                        "UPDATE media SET original_path=NULL WHERE id=?",
                        (mid,),
                    )
        except OSError as exc:
            failed.append({"path": str(path), "error": str(exc)})
    return {
        "deleted": deleted,
        "failed": failed,
        "freed_bytes": freed,
    }


@router.post("/api/media/soft-originals/restore-all")
def restore_all_soft_originals(request: Request):
    """Restore every soft-kept original found by _list_soft_originals()."""
    _require_csrf(request)
    items = _list_soft_originals()
    restored = 0
    failed: list[dict] = []
    for item in items:
        mid = int(item["media_id"])
        try:
            # inline same logic via internal call pattern
            row, soft = _resolve_soft_original(mid, item.get("original_path"))
            target = _restored_path_from_soft(soft)
            converted = Path(row["path"]) if row.get("path") else None
            backup = None
            if target.exists() and target != converted:
                raise HTTPException(409, "Another file occupies the original path")
            if target.is_file() and target.resolve() != soft.resolve():
                backup = Path(str(target) + ".lfs_converted")
                n = 1
                while backup.exists():
                    backup = Path(str(target) + f".lfs_converted.{n}")
                    n += 1
                os.replace(str(target), str(backup))
            elif (
                converted is not None
                and converted.is_file()
                and converted.resolve() != soft.resolve()
                and converted.resolve() != target.resolve()
            ):
                backup = Path(str(converted) + ".lfs_converted")
                n = 1
                while backup.exists():
                    backup = Path(str(converted) + f".lfs_converted.{n}")
                    n += 1
                os.replace(str(converted), str(backup))
            os.replace(str(soft), str(target))
            try:
                st = target.stat()
                size = int(st.st_size)
                mtime_ns = int(st.st_mtime_ns)
            except OSError:
                size = 0
                mtime_ns = 0
            with db.connect() as conn:
                conn.execute(
                    """UPDATE media SET path=?, name=?, size=?, mtime_ns=?,
                       original_path=NULL, missing=0 WHERE id=?""",
                    (str(target), target.name, size, mtime_ns, mid),
                )
            restored += 1
        except HTTPException as exc:
            failed.append({"media_id": mid, "error": str(exc.detail)})
        except Exception as exc:
            failed.append({"media_id": mid, "error": str(exc)})
    return {"restored": restored, "failed": failed, "total": len(items)}


@router.post("/api/media/converted-backups/purge")
def purge_converted_backups(request: Request):
    """Permanently delete every *.lfs_converted backup on disk."""
    _require_csrf(request)
    items = _list_converted_backups()
    deleted = 0
    failed: list[dict] = []
    freed = 0
    for item in items:
        if item.get("kind") != "playback_cache":
            failed.append({"path": item["path"], "error": "No verified conversion record. Review this file manually."})
            continue
        path = Path(item["path"])
        try:
            size = int(item.get("size") or 0)
            if path.is_file():
                path.unlink()
                deleted += 1
                freed += size
        except OSError as exc:
            failed.append({"path": str(path), "error": str(exc)})
    return {"deleted": deleted, "failed": failed, "freed_bytes": freed}


@router.post("/api/media/converted-backups/delete")
async def delete_converted_backup(request: Request):
    """Delete one *.lfs_converted file by absolute path."""
    _require_csrf(request)
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, "Invalid JSON body")
    raw = body.get("path") if isinstance(body, dict) else None
    if not raw or not isinstance(raw, str):
        raise HTTPException(400, "path required")
    path = Path(raw)
    item = next((entry for entry in _list_converted_backups() if entry["path"] == str(path)), None)
    if not item or not path.is_file() or path.is_symlink():
        raise HTTPException(404, "Converted backup not found")
    if item.get("kind") != "playback_cache":
        raise HTTPException(409, "No verified conversion record. Review this file manually.")
    # Stay inside configured library roots
    try:
        resolved = path.resolve()
        allowed = False
        for root in config.roots:
            try:
                resolved.relative_to(root.resolve())
                allowed = True
                break
            except ValueError:
                continue
        # Also allow under data_dir just in case
        if not allowed:
            try:
                resolved.relative_to(Path(config.data_dir).resolve())
                allowed = True
            except ValueError:
                pass
        if not allowed:
            # Allow if parent matches any media path parent
            parents = {
                str(Path(r["path"]).parent.resolve())
                for r in db.all(
                    "SELECT path FROM media WHERE path IS NOT NULL AND deleted_at IS NULL"
                )
                if r.get("path")
            }
            if str(resolved.parent) not in parents:
                raise HTTPException(403, "Path is outside library roots")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f"Invalid path: {exc}") from exc
    try:
        path.unlink()
    except OSError as exc:
        raise HTTPException(500, f"Could not delete: {exc}") from exc
    return {"ok": True, "deleted": str(path)}



@router.get("/api/media/{media_id}")
def get_media(media_id: int):
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    rt = _review_threshold()
    faces = db.all(
        """SELECT f.*, p.name AS _person_name, p.representative_face_id AS _person_face_id, EXISTS (
               SELECT 1 FROM exclusions e WHERE e.person_id=f.person_id AND e.media_id=f.media_id
           ) AS _excluded FROM faces f LEFT JOIN people p ON p.id=f.person_id
           WHERE f.media_id=? ORDER BY COALESCE(f.timestamp, 0), f.id""",
        (media_id,),
    )
    detail = _media_row(row)
    detail["faces"] = [_face_row(f, rt, media_id) for f in faces]
    return detail


@router.get("/api/media/{media_id}/subject-masks")
def media_subject_masks(media_id: int, response: Response, at: float | None = Query(None, ge=0, allow_inf_nan=False)):
    response.headers["Cache-Control"] = "private, no-store"
    row = db.one("SELECT * FROM media WHERE id=? AND deleted_at IS NULL", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    is_video = row["kind"] == "video"
    if row["missing"] or is_video != (at is not None) or (is_video and row["duration"] and at > row["duration"]):
        return {"items": []}
    offline_guard(row)
    sql = """SELECT f.id,f.person_id,f.bbox,f.timestamp FROM faces f WHERE f.media_id=? AND f.deleted_at IS NULL
             AND f.review_state != 'rejected' AND NOT EXISTS (
                SELECT 1 FROM exclusions e WHERE e.media_id=f.media_id AND e.person_id=f.person_id
             )"""
    if at is None:
        faces = db.all(sql + " ORDER BY f.quality DESC,f.id", (media_id,))
    else:
        # Prefer the indexed frame nearest to the one displayed by the player.
        at = round(at, 3)
        faces = db.all(sql + " AND f.timestamp BETWEEN ? AND ? ORDER BY abs(f.timestamp-?),f.quality DESC,f.id",
                       (media_id, at - .25, at + .25, at))
        if faces:
            nearest = faces[0]["timestamp"]
            faces = [face for face in faces if face["timestamp"] == nearest]
    boxes = [(face["id"], face["person_id"], json.loads(face["bbox"])) for face in faces]
    return subject_scene(Path(row["path"]), config.data_dir, boxes, row["width"], row["height"], at)


@router.get("/api/media/{media_id}/thumbnail")
def media_thumbnail(media_id: int, request: Request, size: int | None = Query(None, ge=192, le=480)):
    with thumbnail_request(media_id):
        return _media_thumbnail(media_id, size, request.headers.get("if-none-match"))


def _cached_media_thumbnail(path: Path, media_id: int, size: int | None, validator: str | None):
    try:
        if not path.is_file() or not path.stat().st_size:
            return None
        edit = services().edits.get(media_id)
        headers = thumbnail_headers(path, size, edit)
        if thumbnail_unchanged(validator, headers["ETag"]):
            return Response(status_code=304, headers=headers)
        if edit_model.is_identity_geometry(edit):
            if size is not None:
                return Response(grid_preview(path, size), media_type="image/webp", headers=headers)
            return FileResponse(path, media_type="image/jpeg", headers=headers)
        from PIL import Image

        with Image.open(path) as thumb_image:
            out = io.BytesIO()
            image = edit_model.apply(thumb_image.convert("RGB"), edit)
            if size is not None:
                image.thumbnail((size, size), Image.Resampling.LANCZOS)
            image.save(out, format="WEBP" if size else "JPEG", quality=86)
        return Response(out.getvalue(), media_type="image/webp" if size else "image/jpeg", headers=headers)
    except OSError:
        return None


def _media_thumbnail(media_id: int, size: int | None, validator: str | None):
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")

    candidates: list[Path] = []
    thumb = row.get("thumbnail")
    if thumb:
        p = Path(thumb)
        candidates.append(p if p.is_absolute() else config.data_dir / "thumbnails" / thumb)
        candidates.append(config.data_dir / "thumbnails" / p.name)
    candidates.append(config.data_dir / "thumbnails" / f"media-{media_id}.jpg")

    if row["kind"] == "video":
        cover = video_cover_path(config.data_dir, row)
        response = _cached_media_thumbnail(cover, media_id, size, validator)
        if response is not None:
            return response
        candidates.insert(0, video_cover_path(config.data_dir, row, version=1))
        try:
            offline_guard(row)
        except HTTPException:
            # An offline original can still use a readable cached thumbnail.
            pass
        else:
            source = Path(row["path"])
            if source.is_file():
                face = db.one(
                    """SELECT timestamp FROM faces WHERE media_id=? AND deleted_at IS NULL
                       AND review_state != 'rejected' AND timestamp >= 0
                       ORDER BY COALESCE(quality, 0) DESC, detection DESC LIMIT 1""",
                    (media_id,),
                )
                scene = db.one(
                    """SELECT t FROM video_keyframes WHERE media_id=? AND t>0
                       ORDER BY abs(t-?), t LIMIT 1""",
                    (media_id, (row["duration"] or 12) * .42),
                )
                with thumbnail_decode():
                    cached = cache_video_cover(
                        cover, source, row["duration"], face["timestamp"] if face else None, scene["t"] if scene else None,
                    )
                if cached:
                    response = _cached_media_thumbnail(cover, media_id, size, validator)
                    if response is not None:
                        return response

    for path in dict.fromkeys(candidates):
        if row["kind"] == "video" and not usable_legacy_video_cover(path):
            continue
        response = _cached_media_thumbnail(path, media_id, size, validator)
        if response is not None:
            return response

    offline_guard(row)
    if row["kind"] == "video":
        raise HTTPException(404, "No usable video preview available")
    src = Path(row["path"])
    if not src.is_file():
        raise HTTPException(404, "Original file missing; thumbnail unavailable")

    with thumbnail_decode():
        # Generate a missing photo thumbnail from its original.
        try:
            import numpy as np
            from PIL import Image

            bgr = load_image(str(src))

            if bgr is None or getattr(bgr, "size", 0) == 0:
                raise ValueError("could not decode frame")

            rgb = bgr[:, :, ::-1]
            img = Image.fromarray(np.ascontiguousarray(rgb))
            img.thumbnail((480, 480))
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=80)
            data = buf.getvalue()

            try:
                out = config.data_dir / "thumbnails" / f"media-{media_id}.jpg"
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(data)
                with db.connect() as conn:
                    conn.execute("UPDATE media SET thumbnail=? WHERE id=?", (str(out), media_id))
            except Exception:
                pass

            if size is not None:
                img.thumbnail((size, size), Image.Resampling.LANCZOS)
                preview = io.BytesIO()
                img.save(preview, format="WEBP", quality=86)
                return Response(preview.getvalue(), media_type="image/webp", headers={"Cache-Control": "private, no-cache"})
            return Response(content=data, media_type="image/jpeg")
        except Exception as exc:
            raise HTTPException(404, f"Thumbnail not available: {exc}") from exc


@router.get("/api/media/{media_id}/preview")
def media_preview(media_id: int, full: bool = Query(False, description="RAW: full demosaic instead of the embedded camera preview")):
    """Upright viewer JPEG (<= 2560 px), cached in data_dir/previews. Originals are never modified."""
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    if row["kind"] != "photo":
        raise HTTPException(400, "Preview only available for photos")
    offline_guard(row)
    path = Path(row["path"])
    if not path.is_file():
        raise HTTPException(404, "File missing")
    try:
        cached = imaging.ensure_preview(path, config.data_dir, media_id, full=full and imaging.is_raw(path))
    except Exception as exc:
        raise HTTPException(500, f"Could not generate preview: {exc}") from exc
    # no-cache: ids restart after a fresh scan, so the same URL can mean another picture; revalidate (cheap 304).
    return FileResponse(cached, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


def _storyboard(media_id: int):
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row or row["kind"] != "video":
        raise HTTPException(404, "Video not found")
    offline_guard(row)
    source = Path(row["path"])
    if not source.is_file():
        raise HTTPException(404, "Original file missing")
    try:
        return storyboard(source, float(row["duration"] or 0), config.data_dir / "storyboards", _ffmpeg_bin())
    except Exception as exc:
        raise HTTPException(503, "Preview temporarily unavailable", headers={"Retry-After": "15"}) from exc


@router.get("/api/media/{media_id}/storyboard")
def media_storyboard(media_id: int):
    """Evenly spaced frames for skimming a video that has no scene keyframes yet (made once, cached)."""
    folder, times = _storyboard(media_id)
    return {"frames": [{"i": i, "t": t} for i, t in enumerate(times) if (folder / f"{i}.jpg").is_file()]}


@router.get("/api/media/{media_id}/storyboard/{index}")
def media_storyboard_frame(media_id: int, index: int):
    folder, times = _storyboard(media_id)
    path = folder / f"{index}.jpg"
    if not 0 <= index < len(times) or not path.is_file():
        raise HTTPException(404, "Frame not found")
    # no-cache: ids restart after a fresh scan, so the same URL can mean another picture; revalidate (cheap 304).
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.get("/api/media/{media_id}/hover-preview")
def media_hover_preview(media_id: int):
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row or row["kind"] != "video":
        raise HTTPException(404, "Video not found")
    offline_guard(row)
    source = Path(row["path"])
    if not source.is_file():
        raise HTTPException(404, "Original file missing")
    try:
        clip = hover_clip(source, config.data_dir / "hover_previews", _ffmpeg_bin(), float(row["duration"] or 0))
    except Exception as exc:
        raise HTTPException(503, "Preview temporarily unavailable", headers={"Retry-After": "15"}) from exc
    return media_response(clip)


@router.head("/api/media/{media_id}/file")
@router.get("/api/media/{media_id}/file")
def media_file(media_id: int, request: Request):
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    offline_guard(row)
    path = Path(row["path"])
    if not path.is_file():
        # After conversion the path may still be stale for one request — try .mp4 sibling
        if row["kind"] == "video":
            alt = path.with_suffix(".mp4")
            if alt.is_file():
                path = alt
            else:
                raise HTTPException(404, "File missing on disk")
        else:
            raise HTTPException(404, "File missing on disk")

    if row["kind"] != "video":
        return media_response(path, row["name"])

    ready, state = video_compat.ensure_playable(media_id, path, start_if_needed=False)

    if ready:
        cached = video_compat.playback_path(media_id, path)
        return media_response(cached if cached.is_file() else path)

    # A failed conversion must not prevent downloading the preserved source.

    # Conversion needed but not started / in progress — still try original for native play.
    # Manual convert is started only via POST /api/media/{id}/convert.
    if path.is_file() and state.status not in ("converting", "analyzing", "verifying", "replacing"):
        return media_response(path, row.get("name") or path.name)

    raise HTTPException(
        409,
        detail={
            "status": state.status,
            "progress": state.progress,
            "stage": state.stage or "Converting video",
            "ready": False,
            "error": state.error,
            "message": "Video is being prepared for playback",
            "needs_conversion": True,
        },
    )




@router.get("/api/media/{media_id}/conversion-status")
def media_conversion_status(media_id: int):
    """Return conversion progress/stage. Does NOT start conversion (manual only)."""
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    if row["kind"] != "video":
        return {
            "status": "completed",
            "progress": 100,
            "stage": "Ready",
            "ready": True,
            "error": None,
            "needs_conversion": False,
        }
    path = Path(row["path"])
    if not path.is_file():
        alt = path.with_suffix(".mp4")
        if alt.is_file():
            path = alt
        else:
            return {
                "status": "failed",
                "progress": 0,
                "stage": "Source missing",
                "ready": False,
                "error": "Original file is missing on disk",
                "needs_conversion": False,
            }
    # Status only — never auto-start
    ready, state = video_compat.ensure_playable(media_id, path, start_if_needed=False)
    resp = video_compat.status_response(media_id)
    resp["file_url"] = f"/api/media/{media_id}/file"
    needs, _probe = video_compat.needs_conversion(path)
    # If already completed/ready, no conversion needed
    if ready or resp.get("status") in ("completed", "ready"):
        needs = False
    resp["needs_conversion"] = bool(needs) and not ready
    resp["has_playback_copy"] = video_compat.playback_path(media_id, path).is_file()
    return resp


@router.delete("/api/media/{media_id}/playback-copy")
def delete_playback_copy(media_id: int, request: Request):
    """Remove generated playback copies only; never mutate the source or its DB path."""
    _require_csrf(request)
    row = db.one("SELECT id,kind FROM media WHERE id=?", (media_id,))
    if not row or row["kind"] != "video":
        raise HTTPException(404, "Video not found")
    if video_compat.get_state(media_id).status in ("analyzing", "converting", "verifying", "replacing"):
        raise HTTPException(409, "Wait for conversion to finish")
    copies = [item for item in _list_converted_backups()
              if item.get("kind") == "playback_cache" and item.get("media_id") == media_id]
    freed = 0
    for item in copies:
        path = Path(item["path"])
        try:
            size = path.stat().st_size
            path.unlink()
            freed += size
        except FileNotFoundError:
            continue
    return {"deleted": len(copies), "freed_bytes": freed}


@router.post("/api/media/{media_id}/convert")
def media_start_convert(media_id: int, request: Request, force: bool = False):
    """Explicitly start browser conversion for a video (no auto-start elsewhere)."""
    _require_csrf(request)
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    if row["kind"] != "video":
        return {
            "status": "completed",
            "progress": 100,
            "stage": "Ready",
            "ready": True,
            "error": None,
            "needs_conversion": False,
        }
    path = Path(row["path"])
    if not path.is_file():
        alt = path.with_suffix(".mp4")
        if alt.is_file():
            path = alt
        else:
            raise HTTPException(404, "Original file is missing on disk")
    ready, state = video_compat.ensure_playable(media_id, path, start_if_needed=True, force=force)
    resp = video_compat.status_response(media_id)
    resp["file_url"] = f"/api/media/{media_id}/file"
    resp["needs_conversion"] = not ready and state.status not in ("completed", "ready")
    return resp


@router.get("/api/media/{media_id}/original")
def media_original_file(media_id: int):
    """Download the soft-kept pre-conversion original (*.lfs_original)."""
    _, path = _resolve_soft_original(media_id)
    download_name = path.name
    if download_name.endswith(".lfs_original"):
        download_name = download_name[: -len(".lfs_original")]
    return FileResponse(
        path,
        filename=download_name,
        media_type="application/octet-stream",
    )


@router.get("/api/media/{media_id}/share-file")
def share_file(media_id: int):
    """Serve the original bytes for sharing independently of playback conversion."""
    row = db.one("SELECT * FROM media WHERE id=? AND deleted_at IS NULL", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    offline_guard(row)
    if row["kind"] == "video" and row.get("original_path"):
        _, path = _resolve_soft_original(media_id)
        name = _restored_path_from_soft(path).name
    else:
        path = Path(row["path"])
        name = row["name"]
        if not path.is_file():
            raise HTTPException(404, "Original file missing")
    import mimetypes

    response = media_response(path, name)
    response.headers["Content-Type"] = mimetypes.guess_type(name)[0] or "application/octet-stream"
    return response






@router.delete("/api/media/{media_id}/soft-original")
def delete_soft_original(media_id: int, request: Request):
    """Permanently delete the soft-kept pre-conversion original for one media."""
    _require_csrf(request)
    _, path = _resolve_soft_original(media_id)
    try:
        path.unlink()
    except OSError as exc:
        raise HTTPException(500, f"Could not delete original: {exc}") from exc
    with db.connect() as conn:
        conn.execute("UPDATE media SET original_path=NULL WHERE id=?", (media_id,))
    return {"ok": True, "deleted": str(path)}




@router.post("/api/media/{media_id}/soft-original/restore")
async def restore_soft_original(media_id: int, request: Request):
    """Restore *.lfs_original over the converted file and point the DB at the original.

    The converted MP4 (if different) is renamed to ``*.lfs_converted`` as a backup.
    """
    _require_csrf(request)
    original_path = None
    try:
        body = await request.json()
        if isinstance(body, dict):
            original_path = body.get("original_path")
    except Exception:
        pass
    row, soft = _resolve_soft_original(media_id, original_path)
    target = _restored_path_from_soft(soft)
    converted = Path(row["path"]) if row.get("path") else None
    backup: Path | None = None

    try:
        # Only the indexed converted file may be moved out of the restored path.
        if target.exists() and target != converted:
            raise HTTPException(409, "Another file occupies the original path")
        if target.is_file() and target.resolve() != soft.resolve():
            backup = Path(str(target) + ".lfs_converted")
            n = 1
            while backup.exists():
                backup = Path(str(target) + f".lfs_converted.{n}")
                n += 1
            os.replace(str(target), str(backup))
        elif (
            converted is not None
            and converted.is_file()
            and converted.resolve() != soft.resolve()
            and converted.resolve() != target.resolve()
        ):
            # Converted lives at a different path (e.g. .mov → .mp4)
            backup = Path(str(converted) + ".lfs_converted")
            n = 1
            while backup.exists():
                backup = Path(str(converted) + f".lfs_converted.{n}")
                n += 1
            os.replace(str(converted), str(backup))

        os.replace(str(soft), str(target))
    except OSError as exc:
        raise HTTPException(500, f"Could not restore original: {exc}") from exc

    try:
        st = target.stat()
        size = int(st.st_size)
        mtime_ns = int(st.st_mtime_ns)
    except OSError:
        size = row.get("size") or 0
        mtime_ns = row.get("mtime_ns") or 0

    with db.connect() as conn:
        conn.execute(
            """UPDATE media SET path=?, name=?, size=?, mtime_ns=?,
               original_path=NULL, missing=0 WHERE id=?""",
            (str(target), target.name, size, mtime_ns, media_id),
        )
    return {
        "ok": True,
        "restored_path": str(target),
        "backup_path": str(backup) if backup else None,
        "media_id": media_id,
    }



@router.delete("/api/media/{media_id}")
def soft_delete_media(media_id: int, request: Request):
    _require_csrf(request)
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    # People who used a face on this media as representative need a new tile
    person_ids = [
        r["person_id"]
        for r in db.all(
            """SELECT DISTINCT person_id FROM faces
               WHERE media_id=? AND person_id IS NOT NULL AND deleted_at IS NULL""",
            (media_id,),
        )
    ]
    with db.connect() as conn:
        conn.execute("UPDATE media SET deleted_at=? WHERE id=?", (_now(), media_id))
        if person_ids:
            try:
                cluster.refresh(conn, person_ids)
            except Exception:
                # Lightweight rep fix if full refresh fails
                for pid in person_ids:
                    r = conn.execute(
                        """SELECT f.id FROM faces f
                           JOIN media m ON m.id=f.media_id
                           WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected'
                             AND m.deleted_at IS NULL AND m.missing=0
                           ORDER BY CASE m.kind WHEN 'photo' THEN 0 ELSE 1 END,
                                    CASE f.review_state WHEN 'confirmed' THEN 0 ELSE 1 END,
                                    COALESCE(f.quality, 0) DESC, f.detection DESC, f.id
                           LIMIT 1""",
                        (pid,),
                    ).fetchone()
                    conn.execute(
                        "UPDATE people SET representative_face_id=? WHERE id=?",
                        (r["id"] if r else None, pid),
                    )
    cluster.invalidate()
    return {"ok": True}


@router.post("/api/media/purge")
def purge_media(body: PurgeMediaBody, request: Request):
    """Move verified originals to local recovery folders, then remove their index records."""
    _require_csrf(request)
    if body.confirm != "DELETE":
        raise HTTPException(400, "Type DELETE to confirm permanent deletion of original files.")
    if not body.media_ids:
        raise HTTPException(400, "media_ids required")

    return _purge_deleted(list(dict.fromkeys(body.media_ids)))


def _purge_deleted(ids: list[int]) -> dict:
    from ..duplicates import content_hash
    from ..media_removal import forget_media
    from ..services.ocr import reconcile_ocr

    failed: list[dict] = []
    purged: list[int] = []
    # Serialize verification against app writes to media and library rows.
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        for mid in ids:
            row = conn.execute("""SELECT m.*, l.path AS library_root, l.status AS library_status,
                                          l.root_kind AS library_kind
                                   FROM media m JOIN libraries l ON l.id=m.library_id WHERE m.id=?""", (mid,)).fetchone()
            error = None
            try:
                if not row or not row["deleted_at"]:
                    raise ValueError("Only items already in Deleted can be removed")
                if row["library_status"] == "offline" or row["library_kind"] == "network" or row["missing"]:
                    raise ValueError("The original is missing, offline or on a read-only network library")
                path = Path(row["path"])
                root = Path(row["library_root"]).resolve(strict=True)
                resolved = path.resolve(strict=True)
                if (resolved != path or not resolved.is_relative_to(root)
                        or not any(resolved.is_relative_to(r) for r in config.roots) or is_protected(resolved)):
                    raise ValueError("The original cannot be verified inside its indexed library")
                before = path.lstat()
                if not stat.S_ISREG(before.st_mode) or not row["content_hash"] or (
                    before.st_size, before.st_mtime_ns
                ) != (row["size"], row["mtime_ns"]):
                    raise ValueError("The file differs from the indexed original or lacks a verified fingerprint")
                if content_hash(path) != row["content_hash"]:
                    raise ValueError("The file contents differ from the indexed original")
                after = path.lstat()
                if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                    after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns
                ):
                    raise ValueError("The original changed during verification")
                # Use the same volume and a fresh directory so a rename cannot overwrite a recovery copy.
                recovery = Path(tempfile.mkdtemp(prefix=".face-hunger-recovery-", dir=path.parent))
                retained = recovery / "original.recovery"
                with (recovery / "manifest.json").open("x", encoding="utf-8") as journal:
                    json.dump({"source": str(path), "stored_name": retained.name, "sha256": row["content_hash"]}, journal)
                    journal.flush()
                    os.fsync(journal.fileno())
                os.rename(path, retained)
                moved = retained.lstat()
                if (moved.st_dev, moved.st_ino, moved.st_size, moved.st_mtime_ns) != (
                    before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns
                ) or content_hash(retained) != row["content_hash"]:
                    # Keep a recovery copy even if the source changed at the instant of the rename.
                    try:
                        if stat.S_ISREG(moved.st_mode):
                            os.link(retained, path)
                    except OSError:
                        pass
                    raise ValueError(f"The original changed during the move. The recovery copy is in {recovery}.")
                purged.append(mid)
            except (ValueError, OSError) as exc:
                error = str(exc)
            if error:
                failed.append({"id": mid, "error": error})
        forgotten = forget_media(db, cluster, config.data_dir, purged, transaction=conn)
    reconcile_ocr(config.data_dir, purged)

    return {
        "deleted_files": 0,
        "moved_to_recovery": len(purged),
        "removed_from_index": forgotten["media"],
        "faces_removed": forgotten["faces"],
        "people_removed": forgotten["people_removed"],
        "failed": failed,
    }


@router.post("/api/media/{media_id}/restore")
def restore_media(media_id: int, request: Request):
    _require_csrf(request)
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    from ..services.library import UndoError

    try:
        services().library.soft_delete([media_id], False)
    except UndoError as exc:
        raise HTTPException(409, str(exc)) from exc
    return _media_row(db.one("SELECT * FROM media WHERE id=?", (media_id,)))


@router.post("/api/media/empty-deleted")
def empty_deleted(body: ConfirmBody, request: Request):
    """Move verified originals in Deleted to local recovery folders."""
    _require_csrf(request)
    if body.confirm != "DELETE":
        raise HTTPException(400, "Type DELETE to confirm permanent deletion of all deleted files.")
    rows = db.all("SELECT id FROM media WHERE deleted_at IS NOT NULL")
    return _purge_deleted([row["id"] for row in rows])
@router.post("/api/media/{media_id}/reveal")
def reveal_media(media_id: int, request: Request):
    """Reveal file in system file manager (Finder / Explorer / xdg-open parent)."""
    _require_csrf(request)
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    path = Path(row["path"])
    if not path.exists():
        raise HTTPException(404, "File not found on disk")
    import platform
    import subprocess
    system = platform.system()
    try:
        if system == "Darwin":
            subprocess.Popen(["open", "-R", str(path)], start_new_session=True)
        elif system == "Windows":
            subprocess.Popen(["explorer", "/select,", str(path)], start_new_session=True)
        else:
            subprocess.Popen(["xdg-open", str(path.parent)], start_new_session=True)
    except Exception as exc:
        raise HTTPException(500, f"Could not reveal file: {exc}") from exc
    return {"ok": True, "path": str(path)}


@router.post("/api/media/move")
def move_media_files(body: MoveMediaBody, request: Request):
    """Move selected media files to a destination folder (user-initiated only)."""
    _require_csrf(request)
    if not body.media_ids:
        raise HTTPException(400, "media_ids required")
    dest_root = Path(body.destination).expanduser().resolve()
    roots = [*config.roots, Path.home().resolve()]
    if not any(dest_root.is_relative_to(root) for root in roots) or is_protected(dest_root):
        raise HTTPException(400, "Destination must be a writable folder under an allowed root")
    dest_root.mkdir(parents=True, exist_ok=True)
    failed: list[dict] = []
    moved_ids: list[int] = []
    for mid in dict.fromkeys(body.media_ids):
        source = target = None
        relocated = False
        try:
            with db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute("SELECT * FROM media WHERE id=? AND deleted_at IS NULL", (mid,)).fetchone()
                if not row:
                    raise ValueError("Media is no longer active")
                offline_guard(dict(row))
                source = Path(row["path"])
                if source.resolve() != source or not source.is_file() or is_protected(source):
                    raise ValueError("Source unavailable or read-only")
                if source.parent == dest_root:
                    continue
                if any(sidecar.exists() for sidecar in services().edits.sidecar_candidates(source)):
                    raise ValueError("Move the photo and its adjacent edit sidecar together from the file manager")
                if row["original_path"]:
                    raise ValueError("Restore or resolve the converted video's preserved original before moving it")
                libraries = [(r["id"], Path(r["path"])) for r in conn.execute(
                    "SELECT id,path FROM libraries WHERE status!='offline' AND root_kind!='network'"
                )]
                owners = [(library_id, root) for library_id, root in libraries if dest_root.is_relative_to(root)]
                if owners:
                    library_id, root = max(owners, key=lambda record: len(record[1].parts))
                else:
                    library_id = row["library_id"]
                    root = Path(conn.execute("SELECT path FROM libraries WHERE id=?", (library_id,)).fetchone()[0])

                for serial in range(10_000):
                    name = source.name if not serial else f"{source.stem}_{serial}{source.suffix}"
                    target = dest_root / name
                    if conn.execute("SELECT 1 FROM media WHERE path=?", (str(target),)).fetchone():
                        continue
                    try:
                        with target.open("xb"):
                            pass
                    except FileExistsError:
                        continue
                    break
                else:
                    raise ValueError("Could not reserve a unique file name")

                try:
                    os.replace(source, target)
                    relocated = True
                except OSError:
                    target.unlink(missing_ok=True)  # only the empty reservation
                    raise
                update_media_location(conn, mid, target, library_id, root)
            moved_ids.append(mid)
        except Exception as exc:
            if relocated and target is not None and source is not None:
                try:
                    os.link(target, source)
                    target.unlink()
                except OSError:
                    failed.append({"id": mid, "error": f"File preserved at {target}. Review the path before retrying."})
                    continue
            reason = str(exc) if isinstance(exc, (OSError, ValueError, HTTPException)) else "The index could not be updated"
            failed.append({"id": mid, "error": reason})
    return {"moved": len(moved_ids), "failed": failed, "destination": str(dest_root), "moved_ids": moved_ids}
