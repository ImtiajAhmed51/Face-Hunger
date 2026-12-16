"""Thumbnail cache and preview helpers."""

from __future__ import annotations

import hashlib
import io
import json
import re
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path
from uuid import uuid4

from fastapi.responses import FileResponse


def new_face_crop(data_dir: Path, face_id: int) -> Path:
    return data_dir / "thumbnails" / f"face-{face_id}-{uuid4().hex}.jpg"


def recorded_face_crop(data_dir: Path, face_id: int, thumbnail: str | None) -> Path | None:
    """Resolve only a crop recorded for this ID inside the managed cache."""
    if not thumbnail:
        return None
    directory = Path(data_dir) / "thumbnails"
    name = Path(thumbnail).name
    if not re.fullmatch(rf"face-{face_id}(?:-[0-9a-f]{{32}})?\.jpg", name):
        return None
    crop = directory / name
    if directory.resolve() != directory or crop.is_symlink():
        return None
    return crop


def _placeholder_face_jpeg() -> bytes:
    """Neutral gray tile so UI never breaks on missing face thumbs."""
    from PIL import Image
    img = Image.new("RGB", (128, 128), (40, 48, 62))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=70)
    return buf.getvalue()


def _serve_face_thumb_file(path: Path):
    try:
        if path.is_file() and path.stat().st_size > 0:
            return FileResponse(
                path,
                media_type="image/jpeg",
                # Not immutable: face ids restart after a fresh scan and re-indexing rewrites a face's
                # crop in place, so /api/faces/<id>/thumbnail can change. The browser revalidates
                # (a cheap 304 via ETag/Last-Modified) instead of showing a stale face.
                headers={"Cache-Control": "private, no-cache"},
            )
    except OSError:
        pass
    return None



_LQIP_CACHE: "OrderedDict[tuple[int, int], str]" = OrderedDict()
_LQIP_LIMIT = 20000


def lqip_data_url(media_id: int, thumbnail: Path) -> str | None:
    """Tiny (<=16 px) JPEG of the cached thumbnail as a data: URL for blur-up placeholders."""
    import base64

    from PIL import Image

    try:
        stat = thumbnail.stat()
    except OSError:
        return None
    key = (media_id, stat.st_mtime_ns)
    cached = _LQIP_CACHE.get(key)
    if cached is not None:
        _LQIP_CACHE.move_to_end(key)
        return cached
    try:
        with Image.open(thumbnail) as image:
            image.draft("RGB", (32, 32))  # DCT-scaled decode: fast, never the full image
            image = image.convert("RGB")
            image.thumbnail((16, 16))
            buf = io.BytesIO()
            image.save(buf, format="JPEG", quality=40)
    except Exception:
        return None
    url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    _LQIP_CACHE[key] = url
    while len(_LQIP_CACHE) > _LQIP_LIMIT:
        _LQIP_CACHE.popitem(last=False)
    return url


@lru_cache(maxsize=64)
def _grid_preview(path: str, modified_ns: int, size: int) -> bytes:
    """Bounded RAM cache keyed by source revision; never opens original media."""
    from PIL import Image

    with Image.open(path) as source:
        image = source.convert("RGB")
        image.thumbnail((size, size), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        image.save(output, format="WEBP", quality=86)
    return output.getvalue()


def grid_preview(path: Path, size: int) -> bytes:
    return _grid_preview(str(path), path.stat().st_mtime_ns, size)


def video_cover_path(data_dir: Path, row: dict, version: int = 2) -> Path:
    revision = hashlib.sha256(str(row["text_generation"]).encode()).hexdigest()[:20]
    return data_dir / "thumbnails" / f"video-cover-v{version}-{row['id']}-{revision}.jpg"


@lru_cache(maxsize=64)
def _recent_video_cover(source: Path, size: int, modified_ns: int, duration: float | None,
                        face_timestamp: float | None, scene_timestamp: float | None, minute: int) -> bytes | None:
    # The file signature and time bucket let failed/uncacheable previews retry later.
    from ..media_processing import video_cover_jpeg

    return video_cover_jpeg(source, duration, face_timestamp, scene_timestamp)


def cache_video_cover(path: Path, source: Path, duration: float | None,
                      face_timestamp: float | None, scene_timestamp: float | None) -> bool:
    from ..media_processing import write_thumbnail

    try:
        before = source.stat()
        jpeg = _recent_video_cover(source, before.st_size, before.st_mtime_ns, duration,
                                   face_timestamp, scene_timestamp, int(time.monotonic() // 60))
        if not jpeg:
            return False
        after = source.stat()
        if (before.st_ino, before.st_mtime_ns, before.st_size) != (after.st_ino, after.st_mtime_ns, after.st_size):
            return False
        write_thumbnail(path, jpeg)
        return True
    except OSError:
        return False


@lru_cache(maxsize=128)
def _usable_legacy_video_cover(path: Path, modified_ns: int) -> bool:
    import numpy as np
    from PIL import Image

    from ..media_processing import video_cover_score

    try:
        with Image.open(path) as image:
            image.thumbnail((128, 128))
            return video_cover_score(np.asarray(image.convert("RGB"))[:, :, ::-1]) > 0
    except (OSError, ValueError):
        return False


def usable_legacy_video_cover(path: Path) -> bool:
    try:
        return _usable_legacy_video_cover(path, path.stat().st_mtime_ns)
    except OSError:
        return False


# Striped locks keep memory bounded even when many unique IDs are requested.
# A duplicate request waits and rechecks disk; only two cold decodes compete
# with indexing at a time. Cached responses never acquire the decode semaphore.
_THUMB_LOCKS = tuple(threading.Lock() for _ in range(64))
_DECODE_SLOTS = threading.BoundedSemaphore(2)


@contextmanager
def thumbnail_request(media_id: int):
    with _THUMB_LOCKS[media_id % len(_THUMB_LOCKS)]:
        yield


@contextmanager
def thumbnail_decode():
    with _DECODE_SLOTS:
        yield


def thumbnail_headers(path: Path, size: int | None, edit: dict) -> dict[str, str]:
    """Revalidate private images; changing the source or geometry invalidates them."""
    stat = path.stat()
    revision = json.dumps([str(path), stat.st_mtime_ns, stat.st_size, size, edit], sort_keys=True)
    tag = hashlib.sha256(revision.encode()).hexdigest()
    return {"Cache-Control": "private, no-cache", "ETag": f'"{tag}"'}


def thumbnail_unchanged(header: str | None, etag: str) -> bool:
    # GET uses weak comparison; accept a list as well as a single validator.
    return bool(header) and any(tag.strip().removeprefix("W/") in ("*", etag)
                                for tag in header.split(","))
