"""Compute person contour paths for the photo viewer using on-device macOS Vision."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import sqlite3
import subprocess
import sys
import tempfile
import threading
import zlib
from contextlib import closing
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np

from ..media_processing import frame_at, load_image

logger = logging.getLogger(__name__)
_inference = threading.Lock()
_SOURCE = Path(__file__).resolve().parent.parent / "native" / "person_mask.m"
_MASK_SIDE = 960
_HALO_VERSION = 6
_CACHE_LIMIT = 128


def _helper(cache: Path) -> Path:
    revision = hashlib.sha256(_SOURCE.read_bytes()).hexdigest()[:12]
    binary = cache / f"person-mask-{revision}"
    if not binary.is_file():
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as scratch:
            output = Path(scratch) / "person-mask"
            subprocess.run(["/usr/bin/clang", "-fobjc-arc", str(_SOURCE), "-o", str(output),
                            "-framework", "Foundation", "-framework", "Vision", "-framework", "CoreVideo"],
                           check=True, capture_output=True, timeout=30)
            output.replace(binary)
    return binary


@lru_cache(maxsize=32)
def _mask(path: Path, mtime_ns: int, size: int, cache: Path) -> np.ndarray:
    return _infer(load_image(path, max_side=_MASK_SIDE), cache)


def _infer_raw(image: np.ndarray, cache: Path) -> tuple[np.ndarray, dict[int, np.ndarray]]:
    ok, jpeg = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 94])
    if not ok:
        raise ValueError("Could not encode outline input")
    output = subprocess.run([str(_helper(cache))], input=jpeg.tobytes(), capture_output=True, check=True, timeout=15)
    if not output.stdout:
        return np.zeros((1, 1), dtype=np.uint8), {}
    data = json.loads(output.stdout)
    h, w = int(data["height"]), int(data["width"])
    labels = np.frombuffer(base64.b64decode(data["labels"]), dtype=np.uint8).reshape(h, w)
    alphas: dict[int, np.ndarray] = {}
    for entry in data.get("alphas") or ():
        raw = base64.b64decode(entry["alpha"])
        if len(raw) == h * w:
            alphas[int(entry["id"])] = np.frombuffer(raw, dtype=np.uint8).reshape(h, w)
    return labels, alphas


def _infer(image: np.ndarray, cache: Path) -> np.ndarray:
    labels, _ = _infer_raw(image, cache)
    return labels


def _halo_layer(alpha_u8: np.ndarray) -> tuple[str, list[float]] | None:
    mask_h, mask_w = alpha_u8.shape
    if mask_h < 4 or mask_w < 4:
        return None
    # Suppress tiny stray specks while preserving soft hair matte and detached hands/arms.
    solid = (alpha_u8 > 20).astype(np.uint8)
    num_cc, cc_labels, stats, _ = cv2.connectedComponentsWithStats(solid, connectivity=8)
    if num_cc <= 1:
        return None
    min_area = max(16, round(mask_h * mask_w * 0.00018))
    largest = int(stats[1:, cv2.CC_STAT_AREA].max())
    keep = np.zeros(num_cc, dtype=bool)
    for idx in range(1, num_cc):
        area = int(stats[idx, cv2.CC_STAT_AREA])
        if area >= min_area or area == largest:
            keep[idx] = True
    cleaned = np.where(keep[cc_labels] | (alpha_u8 <= 20), alpha_u8, np.uint8(0))
    if not np.any(cleaned > 64):
        return None

    scale = max(0.55, max(mask_h, mask_w) / 960.0)
    pad = max(12, round(44 * scale))
    ys, xs = np.nonzero(cleaned > 8)
    if not ys.size:
        return None
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(mask_h, int(ys.max()) + pad + 1)
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(mask_w, int(xs.max()) + pad + 1)

    a = cleaned[y0:y1, x0:x1].astype(np.float32) * (1.0 / 255.0)
    # Seal interior alpha dips/holes (e.g. touching faces, lips, hair gaps) so glow never bleeds inside the person.
    body_bin = (a >= 0.35).astype(np.uint8)
    close_r = max(2, round(6.0 * scale))
    close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * close_r + 1, 2 * close_r + 1))
    closed = cv2.morphologyEx(body_bin, cv2.MORPH_CLOSE, close_k)
    ext_contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    filled = np.zeros_like(body_bin)
    if ext_contours:
        cv2.drawContours(filled, ext_contours, -1, 1, cv2.FILLED)
    erode_r = max(1, round(1.5 * scale))
    erode_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * erode_r + 1, 2 * erode_r + 1))
    interior = cv2.erode(filled, erode_k).astype(np.float32)
    interior = cv2.GaussianBlur(interior, (0, 0), max(0.8, 1.1 * scale))
    solid_a = np.maximum(a, interior)

    rad = max(1, round(2.2 * scale))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * rad + 1, 2 * rad + 1))
    dil = cv2.dilate(solid_a, kernel)
    core = cv2.GaussianBlur(dil, (0, 0), 1.6 * scale)
    mid = cv2.GaussianBlur(dil, (0, 0), 5.5 * scale)
    wide = cv2.GaussianBlur(solid_a, (0, 0), 14.0 * scale)
    field = np.clip(core * 1.15 + mid * 0.85 + wide * 0.48, 0.0, 1.0)
    # Strictly outer-only backlight: 0 inside solid/filled body, crisp punchy pure-white rim with lush velvety bloom.
    cutout = np.clip(1.0 - np.power(solid_a, 0.55), 0.0, 1.0)
    glow = np.power(np.clip(field * cutout, 0.0, 1.0), 0.88)
    glow_u8 = np.clip(glow * 255.0 + 0.5, 0.0, 255.0).astype(np.uint8)

    nz_y, nz_x = np.nonzero(glow_u8 > 1)
    if not nz_y.size:
        return None
    gy0 = max(0, int(nz_y.min()) - 1)
    gy1 = min(glow_u8.shape[0], int(nz_y.max()) + 2)
    gx0 = max(0, int(nz_x.min()) - 1)
    gx1 = min(glow_u8.shape[1], int(nz_x.max()) + 2)
    cropped = glow_u8[gy0:gy1, gx0:gx1]

    bgra = np.empty((*cropped.shape, 4), dtype=np.uint8)
    bgra[..., :3] = 255
    bgra[..., 3] = cropped
    ok, png = cv2.imencode(".png", bgra, [cv2.IMWRITE_PNG_COMPRESSION, 3])
    if not ok:
        return None
    fx0, fy0 = x0 + gx0, y0 + gy0
    fw, fh = cropped.shape[1], cropped.shape[0]
    box = [
        round(fx0 * 1000.0 / mask_w, 2),
        round(fy0 * 1000.0 / mask_h, 2),
        round(fw * 1000.0 / mask_w, 2),
        round(fh * 1000.0 / mask_h, 2),
    ]
    url = "data:image/png;base64," + base64.b64encode(png.tobytes()).decode("ascii")
    return url, box


def _face_matches(labels: np.ndarray, faces: list[tuple[int, list[float]]], width: int, height: int) -> dict[int, int]:
    mask_h, mask_w = labels.shape
    sx, sy = mask_w / width, mask_h / height
    face_by_label = {}
    for face_id, (x, y, w, h) in faces:
        if not np.isfinite([x, y, w, h]).all() or w <= 0 or h <= 0:
            continue
        # Vote in the central part of the face to avoid background and nearby people.
        left, right = max(0, int((x + w * .25) * sx)), max(0, min(mask_w, int((x + w * .75) * sx) + 1))
        top, bottom = max(0, int((y + h * .25) * sy)), max(0, min(mask_h, int((y + h * .75) * sy) + 1))
        sample = labels[top:bottom, left:right]
        if not sample.size:
            continue
        counts = np.bincount(sample.ravel(), minlength=2)
        counts[0] = 0
        label = int(counts.argmax())
        if not label or label in face_by_label or counts[label] <= sample.size * .5:
            continue
        face_by_label[label] = face_id
    return face_by_label


def _smooth_path(contour: np.ndarray, mask_w: int, mask_h: int) -> str | None:
    points = cv2.approxPolyDP(contour, 1.0, True).reshape(-1, 2)
    if len(points) < 3:
        return None
    # Midpoint endpoints give the closing segment and the first segment the same tangent.
    scaled = points * np.array([1000 / mask_w, 1000 / mask_h])
    ends = (scaled + np.roll(scaled, -1, axis=0)) * .5
    segments = " ".join(f"{x:.1f},{y:.1f} {ex:.1f},{ey:.1f}" for (x, y), (ex, ey) in zip(scaled, ends))
    start_x, start_y = ends[-1]
    return f"M{start_x:.1f},{start_y:.1f}Q{segments}Z"


def _instances(labels: np.ndarray):
    for label in np.unique(labels[labels != 0]):
        contours, _ = cv2.findContours((labels == label).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        yield int(label), max(contours, key=cv2.contourArea)


def contour_paths(labels: np.ndarray, faces: list[tuple[int, list[float]]], width: int, height: int) -> list[dict]:
    mask_h, mask_w = labels.shape
    face_by_label = _face_matches(labels, faces, width, height)
    # Keep the largest body for each Vision instance and bridge only small gaps.
    bodies = np.zeros_like(labels)
    for label, contour in _instances(labels):
        cv2.drawContours(bodies, [contour], -1, label, cv2.FILLED)
    radius = max(1, round(min(mask_w, mask_h) * .014))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1))
    joined = cv2.morphologyEx((bodies != 0).astype(np.uint8), cv2.MORPH_CLOSE, kernel)
    groups, _ = cv2.findContours(joined, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    paths = []
    for contour in groups:
        path = _smooth_path(contour, mask_w, mask_h)
        if path is None:
            continue
        region = np.zeros_like(labels)
        cv2.drawContours(region, [contour], -1, 1, cv2.FILLED)
        face_ids = [face_by_label[label] for label in np.unique(bodies[region != 0]) if label in face_by_label]
        paths.append({"face_ids": sorted(face_ids), "path": path})
    return paths


def _multi_smooth_path(contours: list[np.ndarray], mask_w: int, mask_h: int) -> str | None:
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    min_area = max(24.0, mask_w * mask_h * 0.00035)
    chosen = [c for c in contours if c is largest or cv2.contourArea(c) >= min_area]
    parts = [p for c in chosen if (p := _smooth_path(c, mask_w, mask_h)) is not None]
    return "".join(parts) if parts else None


def subject_paths(labels: np.ndarray, faces: list[tuple[int, int | None, list[float]]],
                  width: int, height: int,
                  halos: dict[int, tuple[str, list[float]]] | None = None) -> list[dict]:
    mask_h, mask_w = labels.shape
    matches = _face_matches(labels, [(face_id, box) for face_id, _, box in faces], width, height)
    people = {face_id: person_id for face_id, person_id, _ in faces}
    items = []
    for raw_label in np.unique(labels[labels != 0]):
        label = int(raw_label)
        contours, _ = cv2.findContours((labels == label).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        path = _multi_smooth_path(list(contours), mask_w, mask_h)
        if path is not None:
            face_id = matches.get(label)
            item: dict = {"id": label, "face_id": face_id, "person_id": people.get(face_id), "path": path}
            if halos and label in halos:
                halo_url, halo_box = halos[label]
                item["halo"] = halo_url
                item["halo_box"] = halo_box
            items.append(item)
    return items


def _frame_input(path: Path, at: float) -> np.ndarray:
    image = frame_at(path, at, prefer_ffmpeg=True)
    height, width = image.shape[:2]
    scale = _MASK_SIDE / max(width, height)
    if scale < 1:
        image = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))),
                           interpolation=cv2.INTER_AREA)
    return image


def _cached_subject_mask(path: Path, cache: Path, at: float | None) -> np.ndarray:
    stat = path.stat()
    source_revision = hashlib.sha256(_SOURCE.read_bytes()).hexdigest()
    key = hashlib.sha256(repr((str(path), stat.st_mtime_ns, stat.st_size, _MASK_SIDE,
                               source_revision, at)).encode()).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    database = cache / "subjects.sqlite"
    try:
        with closing(sqlite3.connect(database, timeout=.2)) as conn, conn:
            conn.execute("CREATE TABLE IF NOT EXISTS masks (id INTEGER PRIMARY KEY, key TEXT UNIQUE, "
                         "height INTEGER, width INTEGER, labels BLOB)")
            row = conn.execute("SELECT height,width,labels FROM masks WHERE key=?", (key,)).fetchone()
            if row:
                return np.frombuffer(zlib.decompress(row[2]), dtype=np.uint8).reshape(row[:2])
    except (sqlite3.Error, ValueError, zlib.error):
        logger.debug("Could not read cached subject mask", exc_info=True)

    labels = (_mask(path, stat.st_mtime_ns, stat.st_size, cache) if at is None
              else _infer(_frame_input(path, at), cache))
    try:
        with closing(sqlite3.connect(database, timeout=.2)) as conn, conn:
            conn.execute("INSERT OR REPLACE INTO masks(key,height,width,labels) VALUES (?,?,?,?)",
                         (key, *labels.shape, zlib.compress(labels.tobytes(), level=1)))
            conn.execute("DELETE FROM masks WHERE id IN (SELECT id FROM masks ORDER BY id DESC LIMIT -1 OFFSET ?)",
                         (_CACHE_LIMIT,))
    except sqlite3.Error:
        logger.debug("Could not cache subject mask", exc_info=True)
    return labels


def _clockwise_wave_paths(labels: np.ndarray) -> list[dict]:
    mask_h, mask_w = labels.shape
    if mask_h < 4 or mask_w < 4 or not np.any(labels):
        return []
    bodies = np.zeros_like(labels, dtype=np.uint8)
    min_part = max(24.0, mask_w * mask_h * 0.00035)
    for raw_label in np.unique(labels[labels != 0]):
        cnts, _ = cv2.findContours((labels == raw_label).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not cnts:
            continue
        biggest = max(cnts, key=cv2.contourArea)
        for c in cnts:
            if c is biggest or cv2.contourArea(c) >= min_part:
                cv2.drawContours(bodies, [c], -1, 1, cv2.FILLED)
    radius = max(1, round(min(mask_w, mask_h) * 0.015))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1))
    joined = cv2.morphologyEx(bodies, cv2.MORPH_CLOSE, kernel)
    groups, _ = cv2.findContours(joined, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_group = max(64.0, mask_w * mask_h * 0.002)
    valid = [g for g in groups if cv2.contourArea(g) >= min_group]
    valid.sort(key=lambda c: int(c[:, :, 0].min()))

    waves: list[dict] = []
    scale_xy = np.array([1000.0 / mask_w, 1000.0 / mask_h], dtype=np.float64)
    for contour in valid:
        pts = cv2.approxPolyDP(contour, 1.2, True).reshape(-1, 2)
        if len(pts) < 3:
            continue
        scaled = pts.astype(np.float64) * scale_xy
        nxt = np.roll(scaled, -1, axis=0)
        # Positive signed area in screen coordinates (x right, y down) is clockwise:
        # bottom-left -> up left side -> over head -> down right side -> across bottom.
        signed2 = float(np.sum(scaled[:, 0] * nxt[:, 1] - nxt[:, 0] * scaled[:, 1]))
        if signed2 < 0:
            scaled = scaled[::-1]
        start_idx = int(np.argmax(scaled[:, 1] - 0.25 * scaled[:, 0]))
        scaled = np.roll(scaled, -start_idx, axis=0)
        diffs = np.roll(scaled, -1, axis=0) - scaled
        length = float(np.sum(np.hypot(diffs[:, 0], diffs[:, 1])))
        ends = (scaled + np.roll(scaled, -1, axis=0)) * 0.5
        # Start at ends[-1] so the first curve passes right through scaled[0] (bottom-left).
        segments = " ".join(f"{x:.1f},{y:.1f} {ex:.1f},{ey:.1f}" for (x, y), (ex, ey) in zip(scaled, ends))
        sx, sy = ends[-1]
        waves.append({"path": f"M{sx:.1f},{sy:.1f}Q{segments}Z", "length": round(length, 1)})
    return waves


def _cached_subject_bundle(path: Path, cache: Path, at: float | None) -> tuple[
    np.ndarray, dict[int, tuple[str, list[float]]], tuple[str, list[float]] | None
]:
    stat = path.stat()
    source_revision = hashlib.sha256(_SOURCE.read_bytes()).hexdigest()
    key = hashlib.sha256(repr((str(path), stat.st_mtime_ns, stat.st_size, _MASK_SIDE,
                               source_revision, _HALO_VERSION, at)).encode()).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    database = cache / "subjects.sqlite"
    try:
        with closing(sqlite3.connect(database, timeout=.2)) as conn, conn:
            conn.execute("CREATE TABLE IF NOT EXISTS subject_bundles_v3 ("
                         "id INTEGER PRIMARY KEY, key TEXT UNIQUE, height INTEGER, width INTEGER, "
                         "labels BLOB, halos TEXT, scene TEXT)")
            row = conn.execute("SELECT height,width,labels,halos,scene FROM subject_bundles_v3 WHERE key=?", (key,)).fetchone()
            if row:
                labels = np.frombuffer(zlib.decompress(row[2]), dtype=np.uint8).reshape(row[:2])
                raw_halos = json.loads(row[3]) if row[3] else {}
                halos = {int(k): (v[0], list(v[1])) for k, v in raw_halos.items()}
                raw_scene = json.loads(row[4]) if row[4] else None
                scene = (raw_scene[0], list(raw_scene[1])) if raw_scene else None
                return labels, halos, scene
    except (sqlite3.Error, ValueError, zlib.error, json.JSONDecodeError):
        logger.debug("Could not read cached subject bundle", exc_info=True)

    image = load_image(path, max_side=_MASK_SIDE) if at is None else _frame_input(path, at)
    labels, alphas = _infer_raw(image, cache)
    halos: dict[int, tuple[str, list[float]]] = {}
    for inst_id, alpha_u8 in alphas.items():
        built = _halo_layer(alpha_u8)
        if built is not None:
            halos[inst_id] = built
    for raw_label in np.unique(labels[labels != 0]):
        inst_id = int(raw_label)
        if inst_id not in halos:
            synth = cv2.GaussianBlur(((labels == inst_id).astype(np.uint8) * 255), (3, 3), 0.8)
            built = _halo_layer(synth)
            if built is not None:
                halos[inst_id] = built

    scene: tuple[str, list[float]] | None = None
    if alphas:
        union_alpha = np.maximum.reduce(list(alphas.values()))
        scene = _halo_layer(union_alpha)
    elif np.any(labels):
        synth_union = cv2.GaussianBlur(((labels != 0).astype(np.uint8) * 255), (3, 3), 0.8)
        scene = _halo_layer(synth_union)

    try:
        with closing(sqlite3.connect(database, timeout=.2)) as conn, conn:
            conn.execute("INSERT OR REPLACE INTO subject_bundles_v3(key,height,width,labels,halos,scene) VALUES (?,?,?,?,?,?)",
                         (key, *labels.shape, zlib.compress(labels.tobytes(), level=1),
                          json.dumps({str(k): [v[0], v[1]] for k, v in halos.items()}),
                          json.dumps([scene[0], scene[1]]) if scene else None))
            conn.execute("DELETE FROM subject_bundles_v3 WHERE id IN "
                         "(SELECT id FROM subject_bundles_v3 ORDER BY id DESC LIMIT -1 OFFSET ?)",
                         (_CACHE_LIMIT,))
    except sqlite3.Error:
        logger.debug("Could not cache subject bundle", exc_info=True)
    return labels, halos, scene


def subject_scene(path: Path, data_dir: Path, faces: list[tuple[int, int | None, list[float]]],
                  width: int, height: int, at: float | None = None) -> dict:
    empty = {"items": [], "waves": [], "scene_halo": None, "scene_box": None}
    if sys.platform != "darwin" or not width or not height or not _inference.acquire(timeout=2):
        return empty
    try:
        labels, halos, scene = _cached_subject_bundle(path, data_dir / "model_cache" / "person-outlines", at)
        items = subject_paths(labels, faces, width, height, halos)
        waves = _clockwise_wave_paths(labels)
        return {
            "items": items,
            "waves": waves,
            "scene_halo": scene[0] if scene else None,
            "scene_box": scene[1] if scene else None,
        }
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, cv2.error) as exc:
        logger.debug("Subject Lift unavailable: %s", exc)
        return empty
    finally:
        _inference.release()


def subject_masks(path: Path, data_dir: Path, faces: list[tuple[int, int | None, list[float]]],
                  width: int, height: int, at: float | None = None) -> list[dict]:
    return subject_scene(path, data_dir, faces, width, height, at)["items"]
