"""Remove media from the index for good, with everything that hangs off it.

Deleting a media row removes its faces (foreign keys cascade), but the people those faces belonged
to keep stale counts, centroids and cover faces, a person can be left with no faces at all, and the
face and media thumbnails stay on disk. ``forget_media`` does the whole job in one place.
"""
from __future__ import annotations

from contextlib import nullcontext
from pathlib import Path
from sqlite3 import Connection
from typing import Iterable

from .services.ocr import reconcile_ocr
from .services.thumbnails import recorded_face_crop


def _ph(values) -> str:
    return ",".join("?" * len(values))


def forget_media(db, cluster, data_dir, media_ids: Iterable[int], *, transaction: Connection | None = None) -> dict:
    """Delete these media rows and their faces; refresh the people they touched, drop people left
    empty (unnamed ones; a name is the user's and stays), and delete the cached thumbnails.
    Returns counts. The original files are not touched here (callers do that first)."""
    ids = sorted({int(m) for m in media_ids})
    if not ids:
        return {"media": 0, "faces": 0, "people_removed": 0}
    faces: list[tuple[int, str | None]] = []
    people: set[int] = set()
    removed_people: list[int] = []
    with (db.connect() if transaction is None else nullcontext(transaction)) as conn:
        if transaction is None:
            conn.execute("BEGIN IMMEDIATE")
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            for face_id, person_id, crop in conn.execute(
                    f"SELECT id, person_id, thumbnail FROM faces WHERE media_id IN ({_ph(chunk)})", chunk):
                faces.append((int(face_id), crop))
                if person_id is not None:
                    people.add(int(person_id))
            conn.execute(f"DELETE FROM faces WHERE media_id IN ({_ph(chunk)})", chunk)
            conn.execute(f"DELETE FROM media WHERE id IN ({_ph(chunk)})", chunk)
        if people:
            cluster.refresh(conn, sorted(people))
            pids = sorted(people)
            for start in range(0, len(pids), 500):
                chunk = pids[start:start + 500]
                removed_people += [r[0] for r in conn.execute(
                    f"SELECT p.id FROM people p WHERE p.id IN ({_ph(chunk)}) AND TRIM(COALESCE(p.name,''))='' "
                    "AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id=p.id)", chunk)]
            for start in range(0, len(removed_people), 500):
                chunk = removed_people[start:start + 500]
                conn.execute(f"DELETE FROM people WHERE id IN ({_ph(chunk)})", chunk)
    if transaction is None:
        reconcile_ocr(Path(data_dir), ids)
    try:
        cluster.invalidate()
    except Exception:
        pass
    root = Path(data_dir)
    for face_id, thumbnail in faces:
        crop = recorded_face_crop(root, face_id, thumbnail)
        if crop is not None:
            crop.unlink(missing_ok=True)
    for media_id in ids:
        for name in (f"thumbnails/media-{media_id}.jpg", f"previews/media-{media_id}.jpg"):
            (root / name).unlink(missing_ok=True)
    return {"media": len(ids), "faces": len(faces), "people_removed": len(removed_people)}


def tidy_people(db, cluster) -> dict:
    """Repair what earlier deletions left behind: people whose counts or cover face point at faces
    that are gone, and unnamed people with no faces at all. Cheap; run at startup."""
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        stale = [r[0] for r in conn.execute(
            """SELECT p.id FROM people p WHERE
                 (p.face_count > 0 AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id=p.id AND f.deleted_at IS NULL))
              OR (p.representative_face_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.id=p.representative_face_id AND f.person_id=p.id))""")]
        if stale:
            cluster.refresh(conn, stale)
        empty = [r[0] for r in conn.execute(
            "SELECT p.id FROM people p WHERE TRIM(COALESCE(p.name,''))='' "
            "AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id=p.id)")]
        for start in range(0, len(empty), 500):
            chunk = empty[start:start + 500]
            conn.execute(f"DELETE FROM people WHERE id IN ({_ph(chunk)})", chunk)
    if stale or empty:
        try:
            cluster.invalidate()
        except Exception:
            pass
    return {"refreshed": len(stale), "removed": len(empty)}


COVER_VERSION = 2   # bump when the way a person's cover face is chosen changes


def refresh_covers_once(db, cluster) -> bool:
    """Recompute every person (cover face included) once after the cover rule changed."""
    import json
    row = db.one("SELECT value FROM settings WHERE key='cover_version'")
    if row and json.loads(row["value"]) == COVER_VERSION:
        return False
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        ids = [r[0] for r in conn.execute("SELECT id FROM people WHERE face_count > 0")]
        if ids:
            cluster.refresh(conn, ids)
        conn.execute("INSERT INTO settings(key, value) VALUES ('cover_version', ?) "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (json.dumps(COVER_VERSION),))
    cluster.invalidate()
    return True
