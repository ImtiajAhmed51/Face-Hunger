"""Small, independently testable media delivery helpers."""
from __future__ import annotations

import hashlib
import json
import math
import mimetypes
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from starlette.responses import FileResponse

_preview_lock = threading.Lock()
MAX_PREVIEW_BYTES = 2 * 1024 * 1024


def media_response(path: Path, filename: str | None = None) -> FileResponse:
    """Let Starlette handle byte ranges, validators, HEAD and streamed file IO."""
    media_type = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    return FileResponse(
        path, media_type=media_type, filename=filename or path.name,
        content_disposition_type="inline", headers={"Cache-Control": "private, no-cache"},
    )


def hover_clip(source: Path, cache: Path, ffmpeg: str | None, duration: float = 0) -> Path:
    """Generate at most four silent seconds, never return the original video.

    One encoder at a time, bounded runtime/output/cache, atomic publication.
    Contention or unavailable codecs simply leaves the client's thumbnail visible.
    """
    from .media_processing import _video_duration, video_preview_frame

    if not ffmpeg:
        raise RuntimeError("Video previews require ffmpeg")
    stat = source.stat()
    key = hashlib.sha256(f"v2:{source.resolve()}:{stat.st_mtime_ns}:{stat.st_size}".encode()).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / f"{key}.mp4"
    if target.is_file():
        return target
    if not _preview_lock.acquire(blocking=False):
        raise RuntimeError("Preview encoder is busy")
    temp: Path | None = None
    try:
        if target.is_file():
            return target
        if not math.isfinite(duration) or duration <= 0:
            duration = _video_duration(source, timeout=1.5)
        samples = [duration * part for part in (.28, .50, .72, .08)] if duration else [1, 5, .25]
        for at in [*samples, 0]:
            jpeg, _ = video_preview_frame(source, at, ffmpeg, max_side=320, timeout=.8)
            if jpeg:
                break
        else:
            raise RuntimeError("No usable hover preview frame")
        fd, name = tempfile.mkstemp(suffix=".mp4", prefix="preview-", dir=cache)
        os.close(fd)
        temp = Path(name)
        subprocess.run(
            [ffmpeg, "-nostdin", "-v", "error", "-y", "-threads", "1",
             "-ss", f"{at:.3f}", "-i", str(source), "-t", "4", "-map", "0:V:0", "-an", "-sn", "-dn",
             "-vf", "scale=320:320:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=12",
             "-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-crf", "30",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-fs", str(MAX_PREVIEW_BYTES), str(temp)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=15, check=True,
        )
        if not 0 < temp.stat().st_size <= MAX_PREVIEW_BYTES:
            raise RuntimeError("Preview exceeded size budget")
        os.replace(temp, target)
        # The cache contains only generated clips; originals are never modified.
        clips = sorted(cache.glob("*.mp4"), key=lambda path: path.stat().st_mtime_ns, reverse=True)
        for old in clips[128:]:
            if old != target:
                try:
                    old.unlink(missing_ok=True)
                except OSError:
                    pass
        return target
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
        _preview_lock.release()


_storyboard_lock = threading.Lock()
STORYBOARD_FRAMES = 12
MAX_STORYBOARDS = 400


def storyboard(source: Path, duration: float, cache: Path, ffmpeg: str | None, count: int = STORYBOARD_FRAMES) -> tuple[Path, list[float]]:
    """Cache a bounded set of readable still frames for skimming a video."""
    from .media_processing import _video_duration, video_preview_frame

    if not ffmpeg:
        raise RuntimeError("Video previews require ffmpeg")
    stat = source.stat()
    key = hashlib.sha256(f"v2:{source.resolve()}:{stat.st_mtime_ns}:{stat.st_size}:{duration}:{count}".encode()).hexdigest()
    folder = cache / key
    done = folder / "done"
    if done.is_file():
        return folder, json.loads(done.read_text())
    if not _storyboard_lock.acquire(timeout=3):
        raise RuntimeError("Storyboard maker is busy")
    temp: Path | None = None
    try:
        if done.is_file():
            return folder, json.loads(done.read_text())
        cache.mkdir(parents=True, exist_ok=True)
        temp = Path(tempfile.mkdtemp(prefix="storyboard-", dir=cache))
        if not math.isfinite(duration) or duration <= 0:
            duration = _video_duration(source, timeout=1.5)
        samples = ([duration * (i + .5) / count for i in range(count)]
                   if duration else [0, .25, 1, 3, 8, 18, 40, 90])
        # Try the middle first so a slow or damaged file still has a useful preview.
        middle = len(samples) // 2
        probes = samples[middle:] + samples[:middle]
        if duration:
            probes.extend((duration * .02, duration * .98))
        deadline = time.monotonic() + 7
        frames = []
        for at in dict.fromkeys(round(at, 3) for at in probes):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            jpeg, _ = video_preview_frame(source, at, ffmpeg, max_side=480, timeout=min(1.25, remaining))
            if jpeg:
                frames.append((at, jpeg))
        if not frames:
            raise RuntimeError("No frames could be read from this video")
        frames.sort(key=lambda frame: frame[0])
        times = []
        for index, (at, jpeg) in enumerate(frames):
            (temp / f"{index}.jpg").write_bytes(jpeg)
            times.append(at)
        (temp / "done").write_text(json.dumps(times))
        if folder.exists():
            shutil.rmtree(folder, ignore_errors=True)
        os.replace(temp, folder)
        temp = None
        # Bounded cache: the most recently made storyboards stay.
        boards = sorted((p for p in cache.iterdir() if p.is_dir() and not p.name.startswith("storyboard-")),
                        key=lambda path: path.stat().st_mtime_ns, reverse=True)
        for old in boards[MAX_STORYBOARDS:]:
            shutil.rmtree(old, ignore_errors=True)
        return folder, times
    finally:
        if temp is not None:
            shutil.rmtree(temp, ignore_errors=True)
        _storyboard_lock.release()
