"""Local, resumable 112px aligned training crops. Never writes source media."""

from __future__ import annotations

import csv
import errno
import json
import math
import os
import re
import sqlite3
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from .. import media_processing as media_io

SCHEMA = """CREATE TABLE samples (
 face_id INTEGER PRIMARY KEY, person_id INTEGER, person_name TEXT, media_id INTEGER,
 source TEXT, kind TEXT, stamp REAL, mtime_ns INTEGER, source_size INTEGER,
 bbox TEXT, landmarks TEXT, review_state TEXT, quality REAL,
 status TEXT DEFAULT 'pending', output TEXT, reason TEXT);
 CREATE INDEX pending_samples ON samples(status,media_id,stamp,face_id);
 CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);"""


ELIGIBLE_FROM = """FROM faces f JOIN people p ON p.id=f.person_id JOIN media m ON m.id=f.media_id
                WHERE f.deleted_at IS NULL AND m.deleted_at IS NULL AND m.missing=0
                  AND f.review_state!='rejected'
                  AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.person_id=p.id AND e.media_id=m.id)
                  AND NOT EXISTS (SELECT 1 FROM rejections r WHERE r.face_id=f.id AND r.person_id=p.id)"""


# Training-quality defaults: human-confirmed labels, sharp faces, one crop per video appearance.
DEFAULT_OPTIONS = {"confirmed_only": True, "min_quality": 0.4, "min_face_px": 40, "one_per_track": True,
                   "min_per_person": 5, "max_per_person": 0}
DATASET_PRESETS = {
    "all_assigned": {"confirmed_only": False, "min_quality": 0, "min_face_px": 0,
                     "one_per_track": False, "min_per_person": 1, "max_per_person": 0},
    "training_quality": DEFAULT_OPTIONS,
}
SAMPLE_COLUMNS = ("face_id,person_id,person_name,media_id,source,kind,stamp,mtime_ns,source_size,"
                  "bbox,landmarks,review_state,quality")


def normalize_options(raw=None) -> dict:
    opts = {**DEFAULT_OPTIONS, **{k: v for k, v in (raw or {}).items() if k in DEFAULT_OPTIONS and v is not None}}
    opts["confirmed_only"], opts["one_per_track"] = bool(opts["confirmed_only"]), bool(opts["one_per_track"])
    opts["min_quality"] = min(1.0, max(0.0, float(opts["min_quality"])))
    opts["min_face_px"] = min(1000, max(0, int(opts["min_face_px"])))
    opts["min_per_person"] = min(10000, max(1, int(opts["min_per_person"])))
    opts["max_per_person"] = min(1_000_000, max(0, int(opts["max_per_person"])))
    return opts


def _selection_ctes(opts: dict, *, preview: bool = False) -> tuple[str, list]:
    """Each face is counted against the first filter that removes it."""
    filters = ["WHEN f.landmarks IS NULL THEN 'missing_landmarks'"]
    params = []
    if opts["confirmed_only"]:
        filters.append("WHEN f.review_state != 'confirmed' OR f.manual != 1 THEN 'unconfirmed'")
    if opts["min_quality"] > 0:
        filters.append("WHEN COALESCE(f.quality,0) < ? THEN 'low_quality'")
        params.append(opts["min_quality"])
    if opts["min_face_px"] > 0:
        filters.append("WHEN (MIN(CAST(json_extract(f.bbox,'$[2]') AS REAL),"
                       "CAST(json_extract(f.bbox,'$[3]') AS REAL)) >= ?) IS NOT TRUE THEN 'small_face'")
        params.append(opts["min_face_px"])
    reasons = " ".join(filters)
    track_rank = ("ROW_NUMBER() OVER (PARTITION BY person_id,media_id,COALESCE(track_id,-face_id) "
                  "ORDER BY quality DESC,face_id)" if opts["one_per_track"] else "1")
    columns = "f.id face_id,p.id person_id,m.id media_id,f.quality,f.track_id"
    if not preview:
        columns += (",p.name person_name,m.path source,m.kind kind,f.timestamp stamp,m.mtime_ns,"
                    "m.size source_size,f.bbox,f.landmarks,f.review_state")
    sql = f"""WITH eligible AS (
        SELECT {columns},
            CASE {reasons} END AS reason
        {ELIGIBLE_FROM}
    ), tracks AS (
        SELECT *,{track_rank} AS track_rank FROM eligible WHERE reason IS NULL
    ), ranked AS (
        SELECT *,ROW_NUMBER() OVER (PARTITION BY person_id ORDER BY quality DESC,face_id) person_rank,
            COUNT(*) OVER (PARTITION BY person_id) person_total
        FROM tracks WHERE track_rank=1
    ), classified AS (
        SELECT *,CASE WHEN person_total < ? THEN 'below_minimum'
                      WHEN ? > 0 AND person_rank > ? THEN 'above_maximum' END AS person_reason
        FROM ranked
    )"""
    return sql, [*params, opts["min_per_person"], opts["max_per_person"], opts["max_per_person"]]


def selection(opts: dict) -> tuple[str, list]:
    ctes, params = _selection_ctes(opts)
    return f"{ctes} SELECT {SAMPLE_COLUMNS} FROM classified WHERE person_reason IS NULL", params


def selection_summary(db, opts: dict) -> tuple[dict, dict]:
    ctes, params = _selection_ctes(opts, preview=True)
    counts = db.one(f"""{ctes}
        SELECT COUNT(*) FILTER (WHERE person_reason IS NULL) selected,
            COUNT(DISTINCT person_id) FILTER (WHERE person_reason IS NULL) selected_people,
            (SELECT COUNT(*) FROM eligible) eligible,
            (SELECT COUNT(DISTINCT person_id) FROM eligible) people,
            (SELECT COUNT(*) FROM eligible WHERE reason='missing_landmarks') missing_landmarks,
            (SELECT COUNT(*) FROM eligible WHERE reason='unconfirmed') unconfirmed,
            (SELECT COUNT(*) FROM eligible WHERE reason='low_quality') low_quality,
            (SELECT COUNT(*) FROM eligible WHERE reason='small_face') small_face,
            (SELECT COUNT(*) FROM tracks WHERE track_rank>1) repeated_track,
            COUNT(*) FILTER (WHERE person_reason='below_minimum') below_minimum,
            COUNT(*) FILTER (WHERE person_reason='above_maximum') above_maximum
        FROM classified""", params)
    totals = {key: counts.pop(key) for key in ("selected", "selected_people", "eligible", "people")}
    return totals, counts


def folder_name(person_id: int, name) -> str:
    """person_000025 or person_000025_Sunny_Leone: unique by ID, readable by name, safe on every OS."""
    # Only characters that break paths are replaced, so names in any script stay readable.
    slug = re.sub(r'[\s\\/:*?"<>|\x00-\x1f]+', "_", str(name or "").strip()).strip("._")[:60]
    return f"person_{int(person_id):06d}" + (f"_{slug}" if slug else "")


MERGE_JOURNAL = ".folder-merge.json"


def crop_path(root, output, face_id):
    rel = Path(output or "")
    if (len(rel.parts) != 2 or not rel.parts[0].startswith("person_")
            or rel.name != f"face_{face_id:09d}.jpg"):
        raise ValueError(f"Invalid output path for face {face_id}")
    path = root / rel
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError(f"Symlink refused for face {face_id}")
    return path


def recover_folder_merge(root, conn):
    """SQLite decides which generation won. Restore crop locations and CSV to match it."""
    journal = root / MERGE_JOURNAL
    if not journal.exists():
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        if journal.exists():  # a concurrent merge may have finished while we waited
            for fid, old, new in json.loads(journal.read_text()):
                before, after = crop_path(root, old, fid), crop_path(root, new, fid)
                output = conn.execute("SELECT output FROM samples WHERE face_id=?", (fid,)).fetchone()
                if not output or output[0] not in (old, new):
                    raise ValueError(f"Cannot reconcile folder merge for face {fid}")
                wanted, other = (before, after) if output[0] == old else (after, before)
                if not wanted.is_file():
                    if not other.is_file():
                        raise ValueError(f"Missing training crop for face {fid}")
                    wanted.parent.mkdir(exist_ok=True)
                    os.replace(other, wanted)
            write_manifest(root, conn)
            journal.unlink(missing_ok=True)
    finally:
        conn.commit()


@contextmanager
def connect(root, *, create=False):
    path = Path(root) / ".face-hunger.sqlite"
    if Path(root).is_symlink() or path.is_symlink():
        raise ValueError("Symlink checkpoint refused")
    conn = sqlite3.connect(path.resolve().as_uri() + ("?mode=rwc" if create else "?mode=rw"), uri=True)
    conn.row_factory = sqlite3.Row
    try:
        recover_folder_merge(Path(root), conn)
        with conn:
            yield conn
    finally:
        conn.close()


def create_snapshot(services, destination: str, options=None) -> Path:
    opts = normalize_options(options)
    parent = Path(destination).expanduser().resolve(strict=True)
    if not parent.is_dir():
        raise ValueError("Choose an existing destination folder.")
    # Exporting into a watched library would feed generated crops back into indexing.
    roots = [Path(r["path"]).expanduser().resolve() for r in services.db.all("SELECT path FROM libraries")]
    roots.append(services.config.data_dir.resolve())
    if any(parent.is_relative_to(root) for root in roots):
        raise ValueError("Choose a folder outside indexed libraries and application data.")
    root = parent / f"face-dataset-{uuid.uuid4().hex}"
    root.mkdir()
    try:
        with connect(root, create=True) as target, services.db.connect() as source:
            target.executescript(SCHEMA)
            target.execute("INSERT INTO metadata VALUES ('format','face-hunger-aligned-112-v1')")
            target.execute("INSERT INTO metadata VALUES ('options',?)", (json.dumps(opts),))
            sql, params = selection(opts)
            cursor = source.execute(sql + " ORDER BY media_id,COALESCE(stamp,0),face_id", params)
            while rows := cursor.fetchmany(500):
                target.executemany(
                    """INSERT INTO samples(face_id,person_id,person_name,media_id,source,kind,
                    stamp,mtime_ns,source_size,bbox,landmarks,review_state,quality) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    [tuple(row) for row in rows],
                )
        return root
    except BaseException:
        (root / ".face-hunger.sqlite").unlink(missing_ok=True)
        root.rmdir()
        raise


def aligned_crop(image, landmarks, bbox):
    import cv2
    import numpy as np
    from skimage.transform import SimilarityTransform

    points = np.asarray(json.loads(landmarks) if isinstance(landmarks, str) else landmarks, dtype=np.float32)
    box = np.asarray(json.loads(bbox) if isinstance(bbox, str) else bbox, dtype=float)
    if image is None or image.size == 0 or points.shape != (5, 2) or box.shape != (4,):
        raise ValueError("invalid_landmarks_or_frame")
    if not np.isfinite(points).all() or not np.isfinite(box).all() or min(box[2:]) < 12:
        raise ValueError("invalid_landmarks_or_small_face")
    height, width = image.shape[:2]
    if (points < 0).any() or (points[:, 0] >= width).any() or (points[:, 1] >= height).any():
        raise ValueError("landmarks_outside_frame")
    if np.linalg.norm(points[0] - points[1]) < 2 or np.linalg.matrix_rank(points - points.mean(axis=0)) < 2:
        raise ValueError("degenerate_landmarks")
    # A stored landmark must belong to the stored face, not another region.
    if ((points < box[:2] - box[2:] * 0.3) | (points > box[:2] + box[2:] * 1.3)).any():
        raise ValueError("landmarks_outside_face")
    # Same five-point template and similarity transform used by InsightFace
    # ArcFace norm_crop(112), without importing inference/model-loading packages.
    template = np.array(
        [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float32
    )
    if hasattr(SimilarityTransform, "from_estimate"):
        transform = SimilarityTransform.from_estimate(points, template)
    else:
        transform = SimilarityTransform()
        if not transform.estimate(points, template):
            raise ValueError("alignment_failed")
    if not np.isfinite(transform.params).all():
        raise ValueError("alignment_failed")
    crop = cv2.warpAffine(image, transform.params[:2], (112, 112), borderValue=0)
    if crop.shape != (112, 112, 3):
        raise ValueError("invalid_aligned_crop")
    return crop


def write_crop(path: Path, crop):
    import cv2

    ok, encoded = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 95])
    if not ok:
        raise ValueError("jpeg_encoding_failed")
    path.parent.mkdir(exist_ok=True)
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError("symlink_output_refused")
    fd, temp = tempfile.mkstemp(prefix=".crop-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded.tobytes())
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def write_manifest(root: Path, conn):
    # One manifest row per snapshotted face, including skipped/failed reasons.
    fields = [
        "face_id",
        "person_id",
        "person_name",
        "media_id",
        "kind",
        "stamp",
        "review_state",
        "quality",
        "status",
        "output",
        "reason",
    ]
    temp = root / ".manifest.tmp"
    with temp.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for row in conn.execute("SELECT * FROM samples ORDER BY person_id,face_id"):
            writer.writerow({key: row[key] for key in fields})
    os.replace(temp, root / "manifest.csv")


def run_dataset(services, ctx):
    root = Path(ctx.payload["root"])
    if root.is_symlink() or (root / ".face-hunger.sqlite").is_symlink():
        raise ValueError("Symlink dataset refused")
    if not root.is_dir():
        raise ValueError("The dataset folder was moved or deleted. Create a new dataset.")
    root = root.resolve(strict=True)
    if not root.name.startswith("face-dataset-"):
        raise ValueError("Invalid dataset folder")
    with connect(root) as conn:
        if conn.execute("SELECT value FROM metadata WHERE key='format'").fetchone()[0] != "face-hunger-aligned-112-v1":
            raise ValueError("Unsupported dataset format")
        stored_options = conn.execute("SELECT value FROM metadata WHERE key='options'").fetchone()
        require_human_label = normalize_options(json.loads(stored_options[0]) if stored_options else None)["confirmed_only"]
        total = conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0]
        counts = dict(conn.execute("SELECT status,COUNT(*) FROM samples GROUP BY status").fetchall())
        last_key, image = None, None  # at most one decoded image/frame in memory
        started, done_here = time.monotonic(), 0
        recent = [r[0] for r in conn.execute(
            "SELECT face_id FROM samples WHERE status='done' ORDER BY rowid DESC LIMIT 12").fetchall()]
        try:
            while row := conn.execute(
                "SELECT * FROM samples WHERE status='pending' ORDER BY media_id,stamp,face_id LIMIT 1"
            ).fetchone():
                ctx.checkpoint()
                status, reason, output = "done", None, None
                folder = folder_name(row["person_id"], row["person_name"])
                # Say what is happening right now; decoding a video frame is the slow step.
                ctx.progress(current=f"{folder}/face_{row['face_id']:09d}.jpg",
                             step="Reading a video frame" if row["kind"] == "video" else "Reading a photo")
                # Labels are a snapshot; refuse a stale label if the user reassigns while running.
                current = services.db.one(
                    """SELECT f.person_id,f.review_state,f.manual,f.deleted_at,m.missing,m.path,m.deleted_at AS media_deleted,
                    m.mtime_ns,f.bbox,f.landmarks,
                    EXISTS(SELECT 1 FROM exclusions e WHERE e.person_id=f.person_id AND e.media_id=f.media_id) AS excluded,
                    EXISTS(SELECT 1 FROM rejections r WHERE r.person_id=f.person_id AND r.face_id=f.id) AS rejected
                    FROM faces f JOIN media m ON m.id=f.media_id WHERE f.id=?""",
                    (row["face_id"],),
                )
                if (
                    not current
                    or current["person_id"] != row["person_id"]
                    or current["review_state"] == "rejected"
                    or (require_human_label and (current["review_state"] != "confirmed" or current["manual"] != 1))
                    or current["deleted_at"]
                    or current["media_deleted"]
                    or current["missing"]
                    or current["path"] != row["source"]
                    or current["mtime_ns"] != row["mtime_ns"]
                    or current["bbox"] != row["bbox"]
                    or current["landmarks"] != row["landmarks"]
                    or current["excluded"]
                    or current["rejected"]
                ):
                    status, reason = "skipped", "assignment_or_media_changed"
                elif not row["landmarks"]:
                    status, reason = "skipped", "missing_landmarks"
                else:
                    try:
                        source = Path(row["source"])
                        stat = source.stat()
                        if stat.st_mtime_ns != row["mtime_ns"] or stat.st_size != row["source_size"]:
                            raise ValueError("source_changed")
                        stamp = float(row["stamp"] or 0)
                        if not math.isfinite(stamp) or stamp < 0:
                            raise ValueError("invalid_timestamp")
                        key = (row["media_id"], stamp)
                        if key != last_key:
                            image = None
                            last_key = None
                            image = (
                                media_io.frame_at(str(source), stamp, prefer_ffmpeg=True)
                                if row["kind"] == "video"
                                else media_io.load_image(str(source))
                            )
                            last_key = key
                        crop = aligned_crop(image, row["landmarks"], row["bbox"])
                        output = f"{folder}/face_{row['face_id']:09d}.jpg"
                        write_crop(root / output, crop)
                    except Exception as exc:
                        if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
                            raise OSError("Disk full; free space and retry this dataset.") from exc
                        status = "failed"
                        # Avoid persisting full local paths in the public manifest.
                        reason = (
                            type(exc).__name__
                            + ": "
                            + (str(exc) if isinstance(exc, ValueError) else "source_or_output_unavailable")
                        )
                conn.execute(
                    "UPDATE samples SET status=?,output=?,reason=? WHERE face_id=?",
                    (status, output if status == "done" else None, reason, row["face_id"]),
                )
                conn.commit()  # successful crops survive a crash even before job progress flushes
                counts["pending"] = counts.get("pending", 0) - 1
                counts[status] = counts.get(status, 0) + 1
                done_here += 1
                if status == "done":
                    recent = [row["face_id"], *recent][:12]
                elapsed = max(1e-6, time.monotonic() - started)
                rate = done_here / elapsed
                ctx.progress(
                    step="Saved" if status == "done" else f"Skipped: {reason}",
                    recent=recent,
                    rate_per_min=round(rate * 60, 1),
                    eta_seconds=int(counts.get("pending", 0) / rate) if done_here >= 5 else None,
                    total=total,
                    processed=total - counts.get("pending", 0),
                    written=counts.get("done", 0),
                    failed=counts.get("failed", 0),
                    skipped=counts.get("skipped", 0),
                    output_dir=str(root),
                )
        finally:
            write_manifest(root, conn)
        counts = dict(conn.execute("SELECT status,COUNT(*) FROM samples GROUP BY status").fetchall())
        return {
            "total": total,
            "processed": total,
            "written": counts.get("done", 0),
            "failed": counts.get("failed", 0),
            "skipped": counts.get("skipped", 0),
            "output_dir": str(root),
        }
