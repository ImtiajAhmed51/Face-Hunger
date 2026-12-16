"""Oriented images, full-length sampled videos, and atomically written JPEGs."""

import math
import os
import tempfile
from pathlib import Path

import numpy as np

# Quiet FFmpeg / OpenCV demuxer spam (corrupt matroska, partial seeks, etc.)
os.environ.setdefault("OPENCV_FFMPEG_LOGLEVEL", "8")  # AV_LOG_FATAL
os.environ.setdefault("AV_LOG_FORCE_NOCOLOR", "1")

# Incomplete / noisy containers — not scanned or decoded
_SKIP_VIDEO_SUFFIXES = frozenset({".mkv", ".webm"})
SKIP_VIDEO_SUFFIXES = _SKIP_VIDEO_SUFFIXES  # public alias


def _silence_cv2_logs():
    try:
        import cv2
        if hasattr(cv2, "utils") and hasattr(cv2.utils, "logging"):
            cv2.utils.logging.setLogLevel(cv2.utils.logging.LOG_LEVEL_ERROR)
        elif hasattr(cv2, "setLogLevel"):
            cv2.setLogLevel(1)
    except Exception:
        pass


_silence_cv2_logs()


def load_image(path, *, max_side=None, full=False):
    """Return EXIF-oriented uint8 BGR pixels for any supported still format (incl. HEIC, AVIF, RAW)."""
    from . import imaging

    return imaging.load_bgr(path, max_side=max_side, full=full)


_FFMPEG_CANDIDATES = (
    "ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
)
_FFPROBE_CANDIDATES = (
    "ffprobe",
    "/opt/homebrew/bin/ffprobe",
    "/usr/local/bin/ffprobe",
    "/usr/bin/ffprobe",
)


def _resolve_bin(names):
    """Find an executable by name or absolute path (covers Homebrew outside PATH)."""
    import os
    import shutil
    from pathlib import Path as _Path

    for name in names:
        if os.path.sep in name or name.startswith("/"):
            if _Path(name).is_file() and os.access(name, os.X_OK):
                return name
        else:
            found = shutil.which(name)
            if found:
                return found
    return None


def _ffmpeg_bin():
    return _resolve_bin(_FFMPEG_CANDIDATES)


def _ffprobe_bin():
    return _resolve_bin(_FFPROBE_CANDIDATES)


def _capture(path):
    """Open with OpenCV, trying several backends (macOS / ffmpeg / default)."""
    from pathlib import Path as _Path

    import cv2

    path = _Path(path)
    if not path.is_file():
        raise ValueError(f"Video file not found: {path}")

    backends = []
    for name in ("CAP_AVFOUNDATION", "CAP_FFMPEG", "CAP_ANY"):
        if hasattr(cv2, name):
            backends.append(getattr(cv2, name))
    backends.append(None)  # default constructor

    last_err = None
    for backend in backends:
        try:
            capture = (
                cv2.VideoCapture(str(path), backend)
                if backend is not None
                else cv2.VideoCapture(str(path))
            )
        except Exception as exc:
            last_err = exc
            continue
        if capture is not None and capture.isOpened():
            # Confirm at least one frame is readable
            pos = capture.get(cv2.CAP_PROP_POS_FRAMES)
            ok, frame = capture.read()
            if ok and frame is not None and frame.size:
                capture.set(cv2.CAP_PROP_POS_FRAMES, 0 if pos == 0 else pos)
                if hasattr(cv2, "CAP_PROP_ORIENTATION_AUTO"):
                    capture.set(cv2.CAP_PROP_ORIENTATION_AUTO, 1)
                return capture
            capture.release()
        elif capture is not None:
            capture.release()
    hint = f" ({last_err})" if last_err else ""
    raise ValueError(
        f"Cannot open video with OpenCV{hint}: {path}. "
        "Will try ffmpeg if available."
    )


def _ffprobe_metadata(path):
    """Duration / size via ffprobe — works for codecs OpenCV rejects."""
    import json
    import subprocess

    ffprobe = _ffprobe_bin()
    if not ffprobe:
        return None
    try:
        proc = subprocess.run(
            [
                ffprobe, "-v", "quiet", "-print_format", "json",
                "-show_streams", "-show_format", str(path),
            ],
            capture_output=True, text=True, timeout=60, check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            return None
        data = json.loads(proc.stdout)
    except Exception:
        return None
    width = height = None
    fps = None
    duration = None
    for stream in data.get("streams") or []:
        if stream.get("codec_type") != "video":
            continue
        width = int(stream["width"]) if stream.get("width") else width
        height = int(stream["height"]) if stream.get("height") else height
        rate = stream.get("avg_frame_rate") or stream.get("r_frame_rate") or "0/1"
        try:
            num, den = rate.split("/")
            val = float(num) / float(den) if float(den) else 0.0
            if val > 0:
                fps = val
        except Exception:
            pass
        if stream.get("duration"):
            try:
                duration = float(stream["duration"])
            except Exception:
                pass
        break
    if duration is None:
        try:
            duration = float((data.get("format") or {}).get("duration") or 0) or None
        except Exception:
            duration = None
    if not width or not height:
        return None
    return {"width": width, "height": height, "duration": duration, "fps": fps or 25.0,
            "captured_at": None}


def video_metadata(path):
    """Prefer OpenCV; fall back to ffprobe. Soft defaults if both fail but ffmpeg exists."""
    from pathlib import Path as _Path
    if _Path(path).suffix.lower() in _SKIP_VIDEO_SUFFIXES:
        raise ValueError(f"Unsupported video container (skipped): {_Path(path).suffix.lower()}")
    try:
        import cv2
        capture = _capture(path)
        try:
            fps, count = capture.get(cv2.CAP_PROP_FPS), capture.get(cv2.CAP_PROP_FRAME_COUNT)
            duration = count / fps if fps > 0 and count > 0 else None
            if duration is not None and not math.isfinite(duration):
                duration = None
            return {"width": int(capture.get(cv2.CAP_PROP_FRAME_WIDTH)),
                    "height": int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT)), "duration": duration,
                    "captured_at": None}
        finally:
            capture.release()
    except ValueError:
        pass

    meta = _ffprobe_metadata(path)
    if meta is not None:
        return {
            "width": meta["width"], "height": meta["height"],
            "duration": meta["duration"], "captured_at": None,
        }

    # Last resort: if ffmpeg can run, let frame sampling fill in real size later.
    if _ffmpeg_bin():
        return {"width": 0, "height": 0, "duration": None, "captured_at": None}

    raise ValueError(
        f"Cannot open video (unsupported or corrupt codec): {path}. "
        "ffmpeg not found — install with: brew install ffmpeg "
        "(and restart the server so PATH includes /opt/homebrew/bin)."
    )


def _read_mjpeg_frames(stream):
    """Yield JPEG images from an MJPEG byte stream (ffmpeg image2pipe)."""
    import cv2

    buf = b""
    SOI, EOI = b"\xff\xd8", b"\xff\xd9"
    while True:
        chunk = stream.read(65536)
        if not chunk:
            break
        buf += chunk
        while True:
            start = buf.find(SOI)
            if start < 0:
                buf = b""
                break
            end = buf.find(EOI, start + 2)
            if end < 0:
                buf = buf[start:]
                break
            jpeg = buf[start : end + 2]
            buf = buf[end + 2 :]
            arr = np.frombuffer(jpeg, dtype=np.uint8)
            image = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            if image is not None and image.size:
                yield np.ascontiguousarray(image)


def _ffmpeg_frames(path, interval, checkpoint=None, resume_state=None):
    """Sample frames via ffmpeg MJPEG pipe. Works when OpenCV cannot open the file."""
    import subprocess

    ffmpeg = _ffmpeg_bin()
    if not ffmpeg:
        raise ValueError(
            f"Cannot open video and ffmpeg was not found: {path}. "
            "Install with: brew install ffmpeg  "
            "(server must see /opt/homebrew/bin — restart after install)."
        )
    if not math.isfinite(interval) or interval <= 0:
        raise ValueError("Video sampling interval must be positive and finite")
    # MJPEG pipe avoids needing width/height up front (robust for odd containers).
    vf = f"fps=1/{interval}"
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "quiet", "-nostdin",
        "-err_detect", "ignore_err",
        "-i", str(path),
        "-vf", vf,
        "-f", "image2pipe", "-vcodec", "mjpeg",
        "-q:v", "3",
        "pipe:1",
    ]
    start = float((resume_state or {}).get('next_sample', 0))
    if start:
        position = cmd.index('-i')
        cmd[position:position] = ['-ss', str(start)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    index = 0
    try:
        assert proc.stdout is not None
        for frame in _read_mjpeg_frames(proc.stdout):
            if checkpoint:
                checkpoint()
            stamp = start + float(index) * float(interval)
            if resume_state is not None:
                resume_state.update(next_sample=stamp+interval, backend='ffmpeg')
            yield stamp, frame
            index += 1
        if index == 0 and start == 0:
            err = (proc.stderr.read() if proc.stderr else b"")[:500]
            detail = err.decode("utf-8", errors="replace").strip()
            raise ValueError(
                f"ffmpeg produced no frames for: {path}"
                + (f" ({detail})" if detail else "")
            )
    finally:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass


def _video_duration(path, *, timeout=30) -> float:
    import json
    import subprocess
    probe = _ffprobe_bin()
    if not probe:
        return 0.0
    try:
        out = subprocess.run([probe, "-v", "quiet", "-print_format", "json", "-show_format", str(path)],
                             capture_output=True, timeout=timeout).stdout
        value = float(json.loads(out or b"{}").get("format", {}).get("duration") or 0)
        return value if math.isfinite(value) and value > 0 else 0.0
    except Exception:
        return 0.0


def _keyframe_frames(path, interval, checkpoint=None, resume_state=None):
    """Sample a video from its keyframes only: (seconds, BGR) about every ``interval`` seconds.

    Decoding every frame to keep one every few seconds is what made video scans slow (190 ms to
    1.3 s per sample on 1080p/4K); a keyframe decodes on its own in ~5 ms. Encoders place keyframes
    every 0.5-2.5 s in practically every camera and web video, so samples stay about ``interval``
    apart. Where keyframes are further apart than twice the interval, the missing moments are read
    by seeking, so no stretch of the video goes unsampled. Frames come in time order at full size.
    Raises ValueError when ffmpeg cannot do this, so the caller falls back to full decoding.
    """
    import re
    import subprocess
    import threading

    ffmpeg = _ffmpeg_bin()
    if not ffmpeg:
        raise ValueError("ffmpeg not found")
    start = float((resume_state or {}).get("next_sample", 0) or 0)
    duration = _video_duration(path)
    spacing = interval * 0.9
    cmd = [ffmpeg, "-hide_banner", "-nostats", "-nostdin", "-loglevel", "info",
           "-skip_frame", "nokey"]
    if start:
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", str(path), "-map", "0:v:0", "-an", "-sn",
            "-vf", f"select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,{spacing:.3f})',showinfo",
            "-fps_mode", "vfr", "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    infos: list = []
    ready = threading.Condition()
    finished = [False]
    pattern = re.compile(rb"Parsed_showinfo.*?pts_time:\s*([-0-9.e]+).*?\bs:(\d+)x(\d+)")

    def read_info():
        assert proc.stderr is not None
        for line in proc.stderr:
            found = pattern.search(line)
            if found:
                with ready:
                    infos.append((float(found.group(1)), int(found.group(2)), int(found.group(3))))
                    ready.notify()
        with ready:
            finished[0] = True
            ready.notify()

    reader = threading.Thread(target=read_info, daemon=True)
    reader.start()
    last = start - interval if start else None
    produced = 0

    def fill(until):
        """Seek for the moments between the last sample and ``until`` that keyframes did not cover."""
        nonlocal last
        if last is None:
            if until <= 2 * interval:
                return
            last = -interval
        moment = last + interval
        while moment < until - interval * 0.5:
            if checkpoint:
                checkpoint()
            try:
                image = frame_at(path, moment, prefer_ffmpeg=True)
            except ValueError:
                image = None
            if image is not None:
                if resume_state is not None:
                    resume_state.update(next_sample=moment + interval, backend="keyframes")
                yield moment, image
            last = moment
            moment += interval

    try:
        assert proc.stdout is not None
        while True:
            if checkpoint:
                checkpoint()
            with ready:
                while produced >= len(infos) and not finished[0]:
                    ready.wait(timeout=1.0)
                    if checkpoint:
                        checkpoint()
                if produced >= len(infos):
                    break
                stamp, width, height = infos[produced]
            size = width * height * 3
            data = proc.stdout.read(size)
            if len(data) < size:
                break
            produced += 1
            stamp = max(0.0, start + stamp)
            if last is not None and stamp <= last:
                continue
            if last is None or stamp - last > 2 * interval:
                yield from fill(stamp)
            frame = np.frombuffer(data, dtype=np.uint8).reshape(height, width, 3).copy()
            if resume_state is not None:
                resume_state.update(next_sample=stamp + spacing, backend="keyframes")
            last = stamp
            yield stamp, frame
        if produced == 0 and not start:
            raise ValueError("No keyframes decoded")
        if duration and last is not None and duration - last > 2 * interval:
            yield from fill(duration)
    finally:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass


def video_frames(path, interval=3.0, checkpoint=None, adaptive=True, resume_state=None):
    """Yield (seconds, BGR) about every ``interval`` seconds, in time order.

    Keyframes first (fast, see _keyframe_frames). If that is not possible for this file, decode
    sequentially to EOF: OpenCV first (multiple backends), ffmpeg for codecs OpenCV cannot open
    (old WMV/AVI/MPG, odd Takeout exports). ``adaptive`` (sample more often during motion) applies
    to the sequential path only; keyframes already cluster at scene changes.
    """
    import cv2

    if not math.isfinite(interval) or interval <= 0:
        raise ValueError("Video sampling interval must be positive and finite")

    if (resume_state or {}).get("backend") in (None, "keyframes") and os.environ.get("LFS_KEYFRAME_SAMPLING", "1") != "0":
        yielded = False
        try:
            for item in _keyframe_frames(path, interval, checkpoint, resume_state):
                yielded = True
                yield item
            return
        except ValueError:
            if yielded:
                return          # partial output already used; keep what was sampled
            if resume_state is not None:
                resume_state.pop("backend", None)

    try:
        capture = _capture(path)
    except ValueError:
        yield from _ffmpeg_frames(path, interval, checkpoint, resume_state)
        return

    try:
        fps = float(capture.get(cv2.CAP_PROP_FPS))
        if not math.isfinite(fps) or fps <= 0:
            fps = 25.0
        next_sample = float((resume_state or {}).get('next_sample', 0))
        index, previous = 0, -1.0
        if next_sample and capture.set(cv2.CAP_PROP_POS_MSEC, next_sample * 1000):
            position = float(capture.get(cv2.CAP_PROP_POS_MSEC)) / 1000
            if math.isfinite(position) and abs(position-next_sample) <= 1/fps:
                index, previous = int(round(next_sample*fps)), next_sample-1/fps
            else:
                capture.set(cv2.CAP_PROP_POS_MSEC,0)
        prev_gray = None
        if (resume_state or {}).get('gray'):
            import base64
            prev_gray=np.frombuffer(base64.b64decode(resume_state['gray']),dtype=np.uint8).reshape(90,160)
        min_iv = max(0.33, interval / 3.0)
        max_iv = interval * 2.0
        current_iv = float(interval)
        while True:
            if checkpoint:
                checkpoint()
            if not capture.grab():
                break
            stamp = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
            if not math.isfinite(stamp) or stamp <= previous:
                stamp = index / fps
            stamp = max(stamp, previous)
            previous = stamp
            index += 1
            if stamp + 1e-6 < next_sample:
                continue
            ok, image = capture.retrieve()
            if not ok or image is None or not image.size:
                if index > 1:
                    break
                raise ValueError(f"Cannot decode video frame near {stamp:.3f}s")
            frame = np.ascontiguousarray(image)
            if adaptive:
                try:
                    small = cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA)
                    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                    if prev_gray is not None:
                        diff = float(np.mean(cv2.absdiff(gray, prev_gray))) / 255.0
                        if diff > 0.08:
                            current_iv = max(min_iv, interval * 0.4)
                        elif diff < 0.015:
                            current_iv = min(max_iv, interval * 1.8)
                        else:
                            current_iv = float(interval)
                    prev_gray = gray
                except Exception:
                    current_iv = float(interval)
            next_sample = stamp + current_iv
            if resume_state is not None:
                import base64
                resume_state.update(next_sample=next_sample, backend='opencv',
                                    gray=base64.b64encode(prev_gray.tobytes()).decode() if prev_gray is not None else None)
            yield float(stamp), frame
        if not index:
            raise ValueError("Video contains no decodable frames")
    finally:
        capture.release()


def frame_at(path, seconds, *, prefer_ffmpeg: bool = False):
    """Read the nearest seekable frame for a stored video face timestamp.

    prefer_ffmpeg=True is quieter for thumbnail generation (avoids OpenCV
    matroska demuxer spam on incomplete / odd containers).
    """
    import subprocess
    from pathlib import Path as _Path

    import cv2

    _silence_cv2_logs()
    suffix = _Path(path).suffix.lower()

    seconds = float(seconds)
    if not math.isfinite(seconds) or seconds < 0:
        raise ValueError("Frame timestamp must be nonnegative and finite")

    def _via_ffmpeg() -> np.ndarray:
        ffmpeg = _ffmpeg_bin()
        if not ffmpeg:
            raise ValueError(f"Cannot open video and ffmpeg is missing: {path}")
        cmd = [
            ffmpeg, "-hide_banner", "-loglevel", "quiet", "-nostdin",
            "-ss", f"{seconds:.3f}",
            "-i", str(path),
            "-frames:v", "1",
            "-f", "image2pipe", "-vcodec", "mjpeg",
            "-q:v", "3",
            "pipe:1",
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=45)
        if proc.returncode != 0 or not proc.stdout:
            raise ValueError(f"No decodable video frame at {seconds:.3f}s")
        arr = np.frombuffer(proc.stdout, dtype=np.uint8)
        image = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if image is None or not image.size:
            raise ValueError(f"No decodable video frame at {seconds:.3f}s")
        return np.ascontiguousarray(image)

    # Thumbnails: ffmpeg first (quiet). Indexing can still use OpenCV seek.
    if prefer_ffmpeg:
        try:
            return _via_ffmpeg()
        except Exception:
            if suffix in _SKIP_VIDEO_SUFFIXES:
                raise
            pass
    if suffix in _SKIP_VIDEO_SUFFIXES:
        raise ValueError(f"Unsupported or unreliable video container: {suffix}")

    try:
        capture = _capture(path)
    except ValueError:
        return _via_ffmpeg()

    try:
        if seconds:
            capture.set(cv2.CAP_PROP_POS_MSEC, seconds * 1000)
        ok, image = capture.read()
        if not ok or image is None or not image.size:
            # Fall back to ffmpeg rather than raising on flaky seeks
            try:
                return _via_ffmpeg()
            except Exception as exc:
                raise ValueError(f"No decodable video frame at {seconds:.3f}s") from exc
        return np.ascontiguousarray(image)
    finally:
        capture.release()


def video_cover_score(image):
    """Score the useful part of a frame, discounting blank screens, borders and logos."""
    import cv2

    height, width = image.shape[:2]
    top, left = height // 10, width // 10
    center = image[top:height - top, left:width - left]
    gray = cv2.cvtColor(cv2.resize(center, (96, 96), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    low, high = np.percentile(gray, (8, 92))
    usable = np.mean((gray > 16) & (gray < 245))
    if high < 24 or high - low < 12 or usable < .16:
        return 0.0

    detail = np.mean(np.minimum(np.abs(cv2.Laplacian(gray, cv2.CV_32F)), 24))
    return float(usable * (min(high - low, 145) / 145 + detail / 12))


def video_preview_frame(path, seconds, ffmpeg, *, max_side=640, timeout=1.5):
    """Read one small, oriented JPEG from the video stream, excluding attached cover art."""
    import subprocess

    import cv2

    try:
        if ffmpeg:
            proc = subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2",
                 "-ss", f"{seconds:.3f}", "-i", str(path), "-map", "0:V:0", "-frames:v", "1",
                 "-filter_threads", "1", "-vf",
                 f"scale='min({max_side},iw)':'min({max_side},ih)':force_original_aspect_ratio=decrease",
                 "-threads", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"],
                capture_output=True, timeout=timeout,
            )
            if proc.returncode or not proc.stdout:
                return None, 0.0
            jpeg = proc.stdout
            image = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
        else:
            image = frame_at(path, seconds)
            jpeg = None
        if image is not None and image.size:
            score = video_cover_score(image)
            if score > 0:
                return jpeg or thumbnail_bytes(image, max_size=max_side), score
    except (OSError, ValueError, subprocess.TimeoutExpired, cv2.error):
        pass
    return None, 0.0


def video_cover_jpeg(path, duration, face_timestamp=None, scene_timestamp=None):
    """Find a representative frame with a bounded number of inexpensive seeks."""
    import time

    duration = float(duration or 0) or _video_duration(path, timeout=1.5)
    known_duration = math.isfinite(duration) and duration > 0
    if known_duration:
        times = [duration * part for part in (.20, .42, .65, .82)]
    else:
        times = [1.0, 6.0, 20.0, 45.0]
    if scene_timestamp is not None and math.isfinite(scene_timestamp) and scene_timestamp > 0:
        if not known_duration or scene_timestamp < duration:
            times[1] = scene_timestamp
    if face_timestamp is not None and math.isfinite(face_timestamp) and face_timestamp >= 0:
        if not known_duration or face_timestamp < duration:
            times.insert(0, face_timestamp)
    extras = [duration * part for part in (.06, .33, .54, .73, .94)] if known_duration else [.25, 3.0, 10.0]

    ffmpeg = _ffmpeg_bin()
    deadline = time.monotonic() + 5
    best_score, best_jpeg = 0.0, None
    visited = set()
    for index, timestamp in enumerate([*times, *extras, 0.0]):
        stamp = round(timestamp, 3)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        if index >= len(times) and best_jpeg is not None:
            break
        if stamp in visited:
            continue
        visited.add(stamp)
        jpeg, score = video_preview_frame(path, stamp, ffmpeg, timeout=min(remaining, 1.5))
        if timestamp == face_timestamp:
            score *= 1.25
        if score > best_score:
            best_score = score
            best_jpeg = jpeg
    return best_jpeg


def frames_at(path, timestamps, checkpoint=None):
    """Read several probe frames with one decoder; preserve full source coordinates.

    Same OpenCV seek semantics as frame_at, with its codec fallback retained.
    Failed probes yield None so one bad seek does not cancel video indexing.
    """
    import cv2
    capture = None
    try:
        try:
            capture = _capture(path)
        except ValueError:
            pass
        for seconds in timestamps:
            if checkpoint:
                checkpoint()
            seconds = float(seconds)
            if not math.isfinite(seconds) or seconds < 0:
                raise ValueError("Frame timestamp must be nonnegative and finite")
            image = None
            if capture is not None:
                try:
                    if capture.set(cv2.CAP_PROP_POS_MSEC, seconds * 1000):
                        ok, candidate = capture.read()
                        if ok and candidate is not None and candidate.size:
                            image = np.ascontiguousarray(candidate)
                except cv2.error:
                    pass
            if image is None:
                try:
                    image = frame_at(path, seconds, prefer_ffmpeg=True)
                except Exception:
                    # A failed optional boundary probe must not fail the scan.
                    pass
            yield seconds, image
    finally:
        if capture is not None:
            capture.release()


def thumbnail_bytes(bgr, bbox=None, max_size=640):
    from io import BytesIO

    from PIL import Image

    image = np.asarray(bgr)
    if image.ndim != 3 or image.shape[2] != 3 or image.dtype != np.uint8 or not image.size:
        raise ValueError("Thumbnail requires a nonempty uint8 BGR image")
    if bbox is not None:
        x, y, width, height = map(float, bbox)
        if not all(math.isfinite(v) for v in (x, y, width, height)) or min(width, height) <= 0:
            raise ValueError("Invalid face bounding box")
        pad = max(width, height) * 0.18
        left, top = max(0, math.floor(x - pad)), max(0, math.floor(y - pad))
        right, bottom = min(image.shape[1], math.ceil(x + width + pad)), min(image.shape[0], math.ceil(y + height + pad))
        image = image[top:bottom, left:right]
        if not image.size:
            raise ValueError("Face bounding box is outside the image")
    rgb = Image.fromarray(np.ascontiguousarray(image[:, :, ::-1]))
    rgb.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
    buffer = BytesIO()
    rgb.save(buffer, format="JPEG", quality=88, optimize=True)
    return buffer.getvalue()


def write_thumbnail(path, jpeg):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".thumbnail-", suffix=".jpg", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(jpeg)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return str(path)


def save_thumbnail(bgr, path, bbox=None, max_size=640):
    return write_thumbnail(path, thumbnail_bytes(bgr, bbox=bbox, max_size=max_size))


def media_thumbnail(bgr, data_dir, media_id):
    return save_thumbnail(bgr, Path(data_dir) / "thumbnails" / f"media-{media_id}.jpg")


def face_thumbnail(bgr, bbox, data_dir, face_id):
    return save_thumbnail(bgr, Path(data_dir) / "thumbnails" / f"face-{face_id}.jpg", bbox, 256)
