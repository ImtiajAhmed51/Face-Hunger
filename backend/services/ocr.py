"""On-device macOS Vision OCR extraction and SQLite FTS5 text-in-photo index."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
from contextlib import closing
from pathlib import Path
from typing import Optional

import cv2

from ..media_processing import load_image

logger = logging.getLogger(__name__)

_SOURCE = Path(__file__).resolve().parent.parent / "native" / "ocr_text.m"
_OCR_MAX_SIDE = 1600
_helper_lock = threading.Lock()
_db_lock = threading.Lock()


def _helper(cache_dir: Path) -> Path:
    revision = hashlib.sha256(_SOURCE.read_bytes()).hexdigest()[:12]
    binary = cache_dir / f"ocr-text-{revision}"
    if binary.is_file():
        return binary
    with _helper_lock:
        if binary.is_file():
            return binary
        cache_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache_dir) as scratch:
            out = Path(scratch) / "ocr-text"
            subprocess.run(
                ["/usr/bin/clang", "-fobjc-arc", str(_SOURCE), "-o", str(out),
                 "-framework", "Foundation", "-framework", "Vision"],
                check=True, capture_output=True, timeout=30,
            )
            out.replace(binary)
    return binary


def recognize_image_file(path: Path, data_dir: Path) -> list[str]:
    if sys.platform != "darwin":
        return []
    image = load_image(path, max_side=_OCR_MAX_SIDE)
    ok, jpeg = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 92])
    if not ok:
        return []
    helper = _helper(data_dir / "model_cache" / "ocr")
    proc = subprocess.run([str(helper)], input=jpeg.tobytes(), capture_output=True, check=True, timeout=20)
    if not proc.stdout:
        return []
    payload = json.loads(proc.stdout)
    return [str(line).strip() for line in (payload.get("lines") or []) if str(line).strip()]


class OcrIndex:
    def __init__(self, data_dir: Path):
        self.db_path = data_dir / "ocr.sqlite"
        self.data_dir = data_dir
        self._scan_thread: Optional[threading.Thread] = None
        self._stop_flag = threading.Event()
        self._progress = {"running": False, "processed": 0, "total": 0}
        self._ensure_schema()

    def _connect(self) -> sqlite3.Connection:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=5.0, uri=True)
        conn.row_factory = sqlite3.Row
        try:
            main = (self.data_dir / "index.sqlite").resolve().as_uri() + "?mode=ro"
            conn.execute("ATTACH DATABASE ? AS library", (main,))
        except sqlite3.Error:
            conn.close()
            raise
        return conn

    def _ensure_schema(self) -> None:
        with _db_lock, closing(self._connect()) as conn, conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS media_ocr (
                    media_id INTEGER PRIMARY KEY,
                    mtime_ns INTEGER NOT NULL,
                    size INTEGER NOT NULL,
                    text TEXT NOT NULL,
                    lines_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS ocr_fts USING fts5(
                    text,
                    content='media_ocr',
                    content_rowid='media_id',
                    tokenize='unicode61'
                );
                CREATE TRIGGER IF NOT EXISTS media_ocr_ai AFTER INSERT ON media_ocr BEGIN
                    INSERT INTO ocr_fts(rowid, text) VALUES (new.media_id, new.text);
                END;
                CREATE TRIGGER IF NOT EXISTS media_ocr_ad AFTER DELETE ON media_ocr BEGIN
                    INSERT INTO ocr_fts(ocr_fts, rowid, text) VALUES ('delete', old.media_id, old.text);
                END;
                CREATE TRIGGER IF NOT EXISTS media_ocr_au AFTER UPDATE ON media_ocr BEGIN
                    INSERT INTO ocr_fts(ocr_fts, rowid, text) VALUES ('delete', old.media_id, old.text);
                    INSERT INTO ocr_fts(rowid, text) VALUES (new.media_id, new.text);
                END;
            """)
            if "media_generation" not in {row[1] for row in conn.execute("PRAGMA table_info(media_ocr)")}:
                conn.execute("ALTER TABLE media_ocr ADD COLUMN media_generation TEXT")
                conn.execute("DELETE FROM media_ocr")
                conn.execute("INSERT INTO ocr_fts(ocr_fts) VALUES ('rebuild')")

    def prune_obsolete(self, media_ids: list[int] | None = None) -> int:
        """Use the committed library generations to retry cleanup after interruption."""
        removed = 0
        batches = [None] if media_ids is None else [
            media_ids[i:i + 500] for i in range(0, len(media_ids), 500)
        ]
        with _db_lock, closing(self._connect()) as conn, conn:
            for ids in batches:
                scope = "" if ids is None else f"AND media_id IN ({','.join('?' for _ in ids)})"
                removed += conn.execute(f"""
                    DELETE FROM media_ocr WHERE NOT EXISTS (
                        SELECT 1 FROM library.media m WHERE m.id=media_ocr.media_id
                        AND m.text_generation=media_ocr.media_generation
                    ) {scope}
                """, ids or ()).rowcount
        return removed

    def get_or_extract(self, media_id: int, path: Path) -> dict:
        try:
            stat = path.stat()
        except OSError:
            return {"media_id": media_id, "lines": [], "text": "", "available": sys.platform == "darwin"}

        with _db_lock, closing(self._connect()) as conn:
            media = conn.execute("SELECT text_generation FROM library.media WHERE id=? AND path=?",
                                 (media_id, str(path))).fetchone()
            if not media:
                return {"media_id": media_id, "lines": [], "text": "", "available": sys.platform == "darwin"}
            generation = media["text_generation"]
            row = conn.execute(
                "SELECT mtime_ns, size, text, lines_json FROM media_ocr WHERE media_id=? AND media_generation=?",
                (media_id, generation)
            ).fetchone()
            if row and row["mtime_ns"] == stat.st_mtime_ns and row["size"] == stat.st_size:
                return {
                    "media_id": media_id,
                    "lines": json.loads(row["lines_json"]),
                    "text": row["text"],
                    "available": sys.platform == "darwin",
                }

        if sys.platform != "darwin":
            return {"media_id": media_id, "lines": [], "text": "", "available": False}

        try:
            lines = recognize_image_file(path, self.data_dir)
            current = path.stat()
        except Exception:
            logger.debug("OCR could not read the source image")
            return {"media_id": media_id, "lines": [], "text": "", "available": True}

        if (current.st_dev, current.st_ino, current.st_mtime_ns, current.st_size) != (
            stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size
        ):
            return {"media_id": media_id, "lines": [], "text": "", "available": True}

        joined = "\n".join(lines)
        with _db_lock, closing(self._connect()) as conn, conn:
            written = conn.execute("""
                INSERT INTO media_ocr(media_id, mtime_ns, size, text, lines_json, media_generation)
                SELECT id, ?, ?, ?, ?, text_generation FROM library.media
                WHERE id=? AND path=? AND text_generation=?
                ON CONFLICT(media_id) DO UPDATE SET mtime_ns=excluded.mtime_ns, size=excluded.size,
                  text=excluded.text, lines_json=excluded.lines_json, media_generation=excluded.media_generation,
                  updated_at=CURRENT_TIMESTAMP
                """, (stat.st_mtime_ns, stat.st_size, joined, json.dumps(lines), media_id, str(path), generation)).rowcount
        if not written:
            return {"media_id": media_id, "lines": [], "text": "", "available": True}
        return {"media_id": media_id, "lines": lines, "text": joined, "available": True}

    def search(self, query: str, allowed: Optional[set[int]] = None, limit: int = 400) -> list[tuple[int, float]]:
        words = [w for w in re.findall(r"[\w]+", query.lower()) if len(w) >= 2][:8]
        if not words:
            return []
        fts_expr = " OR ".join(f'"{w}"*' for w in words)
        try:
            with _db_lock, closing(self._connect()) as conn:
                rows = conn.execute(
                    "SELECT ocr_fts.rowid AS media_id, bm25(ocr_fts) AS score FROM ocr_fts "
                    "JOIN media_ocr o ON o.media_id=ocr_fts.rowid "
                    "JOIN library.media m ON m.id=o.media_id AND m.text_generation=o.media_generation "
                    "WHERE ocr_fts MATCH ? AND m.deleted_at IS NULL ORDER BY score LIMIT ?",
                    (fts_expr, limit * 2),
                ).fetchall()
        except sqlite3.Error:
            return []
        hits = []
        for r in rows:
            mid = int(r["media_id"])
            if allowed is not None and mid not in allowed:
                continue
            hits.append((mid, float(-r["score"])))
            if len(hits) >= limit:
                break
        return hits

    def snippets(self, media_ids: list[int]) -> dict[int, str]:
        if not media_ids:
            return {}
        ph = ",".join("?" * len(media_ids))
        with _db_lock, closing(self._connect()) as conn:
            rows = conn.execute(
                f"SELECT o.media_id, o.text FROM media_ocr o JOIN library.media m "
                f"ON m.id=o.media_id AND m.text_generation=o.media_generation "
                f"WHERE o.media_id IN ({ph}) AND m.deleted_at IS NULL AND o.text != ''",
                tuple(media_ids),
            ).fetchall()
        return {int(r["media_id"]): str(r["text"])[:180] for r in rows}

    def stats(self, main_db) -> dict:
        total_photos = int(main_db.one(
            "SELECT COUNT(*) c FROM media WHERE kind='photo' AND deleted_at IS NULL AND missing=0"
        )["c"])
        with _db_lock, closing(self._connect()) as conn:
            counts = conn.execute("""SELECT COUNT(*), count(CASE WHEN o.text != '' THEN 1 END)
                FROM media_ocr o JOIN library.media m ON m.id=o.media_id AND m.text_generation=o.media_generation
                WHERE m.deleted_at IS NULL AND m.missing=0""").fetchone()
            indexed, with_text = map(int, counts)
        running = bool(self._scan_thread and self._scan_thread.is_alive())
        return {
            "available": sys.platform == "darwin",
            "running": running,
            "indexed": indexed,
            "with_text": with_text,
            "total_photos": total_photos,
            "processed": self._progress["processed"] if running else indexed,
            "batch_total": self._progress["total"] if running else total_photos,
        }

    def start_scan(self, main_db) -> dict:
        if sys.platform != "darwin":
            return self.stats(main_db)
        if self._scan_thread and self._scan_thread.is_alive():
            return self.stats(main_db)
        self._stop_flag.clear()

        def worker():
            try:
                rows = main_db.all(
                    "SELECT id, path FROM media WHERE kind='photo' AND deleted_at IS NULL AND missing=0 ORDER BY id DESC"
                )
                self.prune_obsolete()
                with _db_lock, closing(self._connect()) as conn:
                    cached = {row[0]: (row[1], row[2]) for row in conn.execute(
                        "SELECT media_id, mtime_ns, size FROM media_ocr"
                    )}
                todo = []
                for row in rows:
                    if self._stop_flag.is_set():
                        return
                    path = Path(row["path"])
                    try:
                        stat = path.stat()
                    except OSError:
                        continue
                    if cached.get(row["id"]) != (stat.st_mtime_ns, stat.st_size):
                        todo.append(row)
                self._progress = {"running": True, "processed": 0, "total": len(todo)}
                for idx, row in enumerate(todo, start=1):
                    if self._stop_flag.is_set():
                        break
                    p = Path(row["path"])
                    try:
                        if not p.is_file():
                            continue
                    except OSError:
                        continue
                    self.get_or_extract(int(row["id"]), p)
                    self._progress["processed"] = idx
            finally:
                self._progress["running"] = False

        self._scan_thread = threading.Thread(target=worker, name="vision-ocr-scan", daemon=True)
        self._scan_thread.start()
        return self.stats(main_db)

    def stop_scan(self, main_db) -> dict:
        self._stop_flag.set()
        return self.stats(main_db)


_instances: dict[str, OcrIndex] = {}


def get_ocr_index(data_dir: Path) -> OcrIndex:
    key = str(data_dir.resolve())
    inst = _instances.get(key)
    if inst is None:
        inst = OcrIndex(data_dir)
        _instances[key] = inst
    return inst


def reconcile_ocr(data_dir: Path, media_ids: list[int] | None = None) -> None:
    if media_ids == [] or not (data_dir / "ocr.sqlite").is_file():
        return
    try:
        get_ocr_index(data_dir).prune_obsolete(media_ids)
    except sqlite3.Error:
        logger.warning("OCR cleanup will be retried during reconciliation")
