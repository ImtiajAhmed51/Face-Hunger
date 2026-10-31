"""Face thumbnail fallbacks."""

from __future__ import annotations

import io
import hashlib
import json
import threading
from contextlib import contextmanager
from collections import OrderedDict
from functools import lru_cache
from pathlib import Path

from fastapi.responses import FileResponse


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
                headers={"Cache-Control": "public, max-age=86400, immutable"},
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
