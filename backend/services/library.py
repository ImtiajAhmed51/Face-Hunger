"""Albums, favorites, smart collections, people merge/split and the audit log with undo.

Every batch action writes one ``audit_log`` row holding exactly what is needed
to reverse it. ``undo(entry_id)`` replays that inverse inside one transaction
and marks the row undone; undoing twice is refused. Actions are idempotent
where it matters (adding an item already in an album records nothing for it),
so an undo never removes something the action did not add.
"""

from __future__ import annotations

import json
from datetime import date, datetime, timezone
from typing import Iterable, Optional

import numpy as np

from ..ops.logging import request_id


def _now() -> str:
    """Same format as presenters._now (importing it here would be circular)."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class UndoError(ValueError):
    pass


def _ph(values) -> str:
    return ",".join("?" * len(values))


CONFLICT_TITLES = {
    "different_names": "Different names",
    "kept_apart": "You said they are not the same person",
    "same_picture": "Both are in the same picture",
    "rejected_before": "Faces rejected before",
    "unlike_faces": "Some faces look different",
    "low_similarity": "Not very alike",
}


def _verify_backup(path, live_path) -> None:
    """A backup is only trusted when it opens, passes SQLite's integrity check and holds the same
    faces and people as the live database had."""
    import sqlite3
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True) as copy, \
            sqlite3.connect(f"file:{live_path}?mode=ro", uri=True) as live:
        if copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError(f"Backup {path} failed its integrity check; nothing was changed")
        for table in ("faces", "people"):
            if copy.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] != live.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]:
                raise RuntimeError(f"Backup {path} does not match the live {table}; nothing was changed")


class LibraryService:
    def __init__(self, services):
        self.s = services

    @property
    def db(self):
        return self.s.db

    # -- audit ---------------------------------------------------------------
    def _log(self, conn, action: str, summary: str, undo: dict, count: int = 0) -> int:
        entry = conn.execute(
            "INSERT INTO audit_log(action, summary, undo, item_count, request_id) VALUES (?,?,?,?,?)",
            (action, summary, json.dumps(undo), count, request_id.get())).lastrowid
        self._confidence_changed()
        return entry

    def _confidence_changed(self) -> None:
        """Faces or people changed: refresh which suggestions are confident (debounced, after commit)."""
        schedule = getattr(self.s, "schedule_confidence", None)
        if callable(schedule):
            try:
                schedule()
            except Exception:
                pass

    def audit_count(self, *, before: Optional[int] = None) -> int:
        row = self.db.one(
            "SELECT COUNT(*) AS n FROM audit_log" + (" WHERE id < ?" if before is not None else ""),
            (before,) if before is not None else (),
        )
        return int(row["n"]) if row else 0

    def audit(self, *, limit: int = 100, offset: int = 0, before: Optional[int] = None) -> list[dict]:
        clauses = []
        params: list[int] = []
        if before is not None:
            clauses.append("WHERE id < ?")
            params.append(before)
        if offset > 0:
            clauses.append("ORDER BY id DESC LIMIT ? OFFSET ?")
            params.extend((limit, offset))
        else:
            clauses.append("ORDER BY id DESC LIMIT ?")
            params.append(limit)
        rows = self.db.all(
            "SELECT id, at, action, summary, item_count, undone_at, request_id, undo FROM audit_log "
            + " ".join(clauses),
            tuple(params),
        )
        plan = []
        for row in rows:
            payload = row.pop("undo")
            try:
                plan.append(self._audit_preview_plan(payload, row["action"]))
            except (ValueError, TypeError, AttributeError):
                plan.append(None)
        faces = self._audit_related_rows("faces", "id, thumbnail IS NOT NULL AS has_thumb, person_id",
                                         (fid for item in plan if item for fid in item[0]))
        groups = []
        for row, item in zip(rows, plan):
            roles = dict(item[2]) if item else {}
            if item and row["action"] in ("faces.move", "faces.review"):
                for fid in sorted(item[0]):
                    if fid in faces and faces[fid]["person_id"] is not None:
                        roles.setdefault(faces[fid]["person_id"], "now")
            groups.append(list(roles.items())[:4])
        people = self._audit_related_rows("people", "id, name, representative_face_id, face_count",
                                          (pid for group in groups for pid, _ in group))
        return [{**row, "undoable": row["undone_at"] is None,
                 "preview": self._audit_preview(item, roles, faces, people) if item else None}
                for row, item, roles in zip(rows, plan, groups)]

    def _audit_related_rows(self, table, columns, ids):
        distinct = sorted(set(ids))
        return {row["id"]: row for i in range(0, len(distinct), 500)
                for batch in [distinct[i:i + 500]]
                for row in self.db.all(f"SELECT {columns} FROM {table} WHERE id IN ({_ph(batch)})", tuple(batch))}

    PREVIEW_FACES = 8

    def _audit_preview_plan(self, payload, action):
        if not payload:
            return None
        data = json.loads(payload)
        if not isinstance(data, dict):
            return None
        faces: list[int] = []
        people: list[tuple[int, str]] = []          # (person id, role)

        def add_person(pid, role):
            if isinstance(pid, int) and all(p != pid for p, _ in people):
                people.append((pid, role))

        def collect(items):
            for item in items or []:
                if isinstance(item, int):
                    faces.append(item)
                elif isinstance(item, dict) and isinstance(item.get("id"), int):
                    faces.append(item["id"])
                elif isinstance(item, list) and item and isinstance(item[0], int):
                    faces.append(item[0])

        collect(data.get("faces"))
        collect(data.get("kept"))
        collect(data.get("confirmed"))
        if action == "faces.reidentify":
            counts: dict[int, int] = {}
            for item in data.get("faces") or []:
                if isinstance(item, list) and len(item) >= 4 and isinstance(item[3], int):
                    counts[item[3]] = counts.get(item[3], 0) + 1
            for pid, _ in sorted(counts.items(), key=lambda x: -x[1])[:4]:
                add_person(pid, "to")
        else:
            source = data.get("source")
            if isinstance(source, dict):
                add_person(source.get("id"), "from")
            add_person(data.get("target_id"), "into")
            add_person(data.get("person_id"), "person")
            for item in (data.get("faces") or [])[:50]:
                if isinstance(item, dict):
                    add_person(item.get("person_id"), "person")
        total = len(dict.fromkeys(faces))
        sample = list(dict.fromkeys(faces))[:self.PREVIEW_FACES]
        media = []
        for key in ("media", "media_ids", "items", "added", "removed"):
            for item in data.get(key) or []:
                mid = item if isinstance(item, int) else (item.get("media_id") or item.get("id")) if isinstance(item, dict) else None
                if isinstance(mid, int):
                    media.append(mid)
            if media:
                break
        source = data.get("source")
        fallback = source.get("name") if isinstance(source, dict) else None
        return sample, total, people, fallback, list(dict.fromkeys(media))

    def _audit_preview(self, item, roles, faces, people):
        sample, total, _, fallback, media = item
        shown = [fid for fid in sample if fid in faces and faces[fid]["has_thumb"]]
        named = []
        for pid, role in roles:
            p = people.get(pid)
            named.append({"id": pid, "role": role,
                          "name": (p["name"] if p else None) or (fallback if role == "from" else None),
                          "face_id": p["representative_face_id"] if p else (shown[0] if role == "from" and shown else None),
                          "exists": bool(p and p["face_count"])})
        if not shown and not named and not media:
            return None
        return {"faces": shown, "face_total": total, "people": named,
                "media": media[:self.PREVIEW_FACES], "media_total": len(media)}

    def undo(self, entry_id: int) -> dict:
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM audit_log WHERE id=?", (entry_id,)).fetchone()
            if row is None:
                raise KeyError("Audit entry not found")
            if row["undone_at"] == "purged":
                raise UndoError("The duplicate bin was emptied; these files are gone")
            if row["undone_at"] is not None:
                raise UndoError("Already undone")
            data = json.loads(row["undo"])
            handler = getattr(self, f"_undo_{row['action'].replace('.', '_')}", None)
            if handler is None:
                raise UndoError(f"{row['action']} cannot be undone")
            handler(conn, data)
            conn.execute("UPDATE audit_log SET undone_at=CURRENT_TIMESTAMP WHERE id=?", (entry_id,))
            self._log(conn, "undo", f"Undid: {row['summary']}", {"of": entry_id}, row["item_count"])
        self.s.cluster.invalidate()
        self._confidence_changed()
        return {"ok": True, "undone": entry_id, "summary": row["summary"]}

    # -- albums -----------------------------------------------------------------
    def _undo_faces_review(self, conn, data):
        ids = [face["id"] for face in data["faces"]]
        current = {r["id"]: r for r in conn.execute(f"SELECT * FROM faces WHERE id IN ({_ph(ids)})", ids)}
        for face in data["faces"]:
            row = current.get(face["id"])
            if not row or row["person_id"] != face["person_id"] or row["review_state"] != data["after"] or row["deleted_at"]:
                raise UndoError("Some faces changed since this review; undo their later corrections first")
        conn.executemany("UPDATE faces SET review_state=?,manual=? WHERE id=?",
                         [(f["review_state"], f["manual"], f["id"]) for f in data["faces"]])
        for table in ("rejections", "hard_negatives", "face_match_feedback"):
            conn.execute(f"DELETE FROM {table} WHERE face_id IN ({_ph(ids)})", ids)
            self._insert(conn, table, data.get(table, []))
        for pid in {f["person_id"] for f in data["faces"] if f["person_id"]}:
            rep = conn.execute("""SELECT id FROM faces WHERE person_id=? AND deleted_at IS NULL AND review_state!='rejected'
                ORDER BY CASE review_state WHEN 'confirmed' THEN 0 ELSE 1 END, quality DESC, detection DESC, id LIMIT 1""", (pid,)).fetchone()
            conn.execute("UPDATE people SET representative_face_id=? WHERE id=?", (rep["id"] if rep else None, pid))

    def _undo_cleanup_nonfaces(self, conn, data):
        ids = data["face_ids"]
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            conn.execute(f"UPDATE faces SET review_state='unreviewed' WHERE id IN ({_ph(chunk)}) AND review_state='rejected' AND manual=0", chunk)
        if data.get("people"):
            self.s.cluster.refresh(conn, data["people"])

    def _undo_cluster_noise(self, conn, data):
        for face in data["faces"]:
            row = conn.execute("SELECT person_id,manual,review_state,deleted_at FROM faces WHERE id=?", (face["id"],)).fetchone()
            if not row or row[0] is not None or row[1] or row[2] != "unreviewed" or row[3]:
                raise UndoError("Some faces changed since reconciliation; undo their later corrections first")
            conn.execute("UPDATE faces SET person_id=?,similarity=? WHERE id=?",
                         (face["person_id"], face.get("similarity"), face["id"]))
        self.s.cluster.refresh(conn, [f["person_id"] for f in data["faces"]])

    def create_album(self, name: str, media_ids: Iterable[int] = ()) -> dict:
        with self.db.connect() as conn:
            album_id = conn.execute("INSERT INTO albums(name) VALUES (?)", (name,)).lastrowid
            added = self._add(conn, album_id, list(dict.fromkeys(media_ids)))
            entry = self._log(conn, "album.create", f"Created album “{name}”",
                              {"album_id": album_id, "initial": self._album_state(conn, album_id)}, len(added))
        return {"album_id": album_id, "added": len(added), "audit_id": entry}

    def _add(self, conn, album_id: int, media_ids: list[int]) -> list[int]:
        if not media_ids:
            return []
        present = {r[0] for r in conn.execute(
            f"SELECT media_id FROM album_media WHERE album_id=? AND media_id IN ({_ph(media_ids)})", (album_id, *media_ids))}
        existing = {r[0] for r in conn.execute(f"SELECT id FROM media WHERE id IN ({_ph(media_ids)})", tuple(media_ids))}
        new = [m for m in media_ids if m not in present and m in existing]
        start = conn.execute("SELECT COALESCE(MAX(position), 0) FROM album_media WHERE album_id=?", (album_id,)).fetchone()[0]
        conn.executemany("INSERT INTO album_media(album_id, media_id, position) VALUES (?,?,?)",
                         [(album_id, m, start + i + 1) for i, m in enumerate(new)])
        conn.execute("UPDATE albums SET updated_at=CURRENT_TIMESTAMP, cover_media_id=COALESCE(cover_media_id, ?) WHERE id=?",
                     (new[0] if new else None, album_id))
        return new

    def add_to_album(self, album_id: int, media_ids: list[int]) -> dict:
        with self.db.connect() as conn:
            album = conn.execute("SELECT name FROM albums WHERE id=?", (album_id,)).fetchone()
            if album is None:
                raise KeyError("Album not found")
            added = self._add(conn, album_id, list(dict.fromkeys(media_ids)))
            entry = self._log(conn, "album.add", f"Added {len(added)} item(s) to “{album['name']}”",
                              {"album_id": album_id, "media_ids": added}, len(added))
        return {"added": len(added), "audit_id": entry}

    def remove_from_album(self, album_id: int, media_ids: list[int]) -> dict:
        with self.db.connect() as conn:
            album = conn.execute("SELECT name, cover_media_id FROM albums WHERE id=?", (album_id,)).fetchone()
            if album is None:
                raise KeyError("Album not found")
            rows = [dict(r) for r in conn.execute(
                f"SELECT media_id, position, added_at FROM album_media WHERE album_id=? AND media_id IN ({_ph(media_ids)})",
                (album_id, *media_ids))] if media_ids else []
            conn.execute(f"DELETE FROM album_media WHERE album_id=? AND media_id IN ({_ph(media_ids)})", (album_id, *media_ids))
            if album["cover_media_id"] in {r["media_id"] for r in rows}:
                conn.execute("UPDATE albums SET cover_media_id=(SELECT media_id FROM album_media WHERE album_id=? "
                             "ORDER BY position LIMIT 1) WHERE id=?", (album_id, album_id))
            entry = self._log(conn, "album.remove", f"Removed {len(rows)} item(s) from “{album['name']}”",
                              {"album_id": album_id, "rows": rows, "cover": album["cover_media_id"]}, len(rows))
        return {"removed": len(rows), "audit_id": entry}

    def rename_album(self, album_id: int, name: str) -> dict:
        with self.db.connect() as conn:
            album = conn.execute("SELECT name FROM albums WHERE id=?", (album_id,)).fetchone()
            if album is None:
                raise KeyError("Album not found")
            conn.execute("UPDATE albums SET name=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", (name, album_id))
            entry = self._log(conn, "album.rename", f"Renamed album “{album['name']}” to “{name}”",
                              {"album_id": album_id, "name": album["name"]})
        return {"audit_id": entry}

    def delete_album(self, album_id: int) -> dict:
        with self.db.connect() as conn:
            album = conn.execute("SELECT * FROM albums WHERE id=?", (album_id,)).fetchone()
            if album is None:
                raise KeyError("Album not found")
            rows = [dict(r) for r in conn.execute("SELECT media_id, position, added_at FROM album_media WHERE album_id=?",
                                                  (album_id,))]
            conn.execute("DELETE FROM albums WHERE id=?", (album_id,))  # cascades album_media
            entry = self._log(conn, "album.delete", f"Deleted album “{album['name']}” (photos untouched)",
                              {"album": dict(album), "rows": rows}, len(rows))
        return {"audit_id": entry}

    @staticmethod
    def _album_state(conn, album_id: int) -> dict | None:
        album = conn.execute("SELECT generation, name, cover_media_id FROM albums WHERE id=?", (album_id,)).fetchone()
        if album is None:
            return None
        members = conn.execute("SELECT media_id, position FROM album_media WHERE album_id=? ORDER BY position, media_id",
                               (album_id,))
        return {**dict(album), "members": [list(row) for row in members]}

    def _undo_album_create(self, conn, d):
        if not d.get("initial") or self._album_state(conn, d["album_id"]) != d["initial"]:
            raise UndoError("This album has changed or was replaced. Review it before deleting it.")
        conn.execute("DELETE FROM albums WHERE id=?", (d["album_id"],))

    def _undo_album_add(self, conn, d):
        if d["media_ids"]:
            conn.execute(f"DELETE FROM album_media WHERE album_id=? AND media_id IN ({_ph(d['media_ids'])})",
                         (d["album_id"], *d["media_ids"]))

    def _undo_album_remove(self, conn, d):
        conn.executemany("INSERT OR IGNORE INTO album_media(album_id, media_id, position, added_at) VALUES (?,?,?,?)",
                         [(d["album_id"], r["media_id"], r["position"], r["added_at"]) for r in d["rows"]])
        conn.execute("UPDATE albums SET cover_media_id=? WHERE id=?", (d["cover"], d["album_id"]))

    def _undo_album_rename(self, conn, d):
        conn.execute("UPDATE albums SET name=? WHERE id=?", (d["name"], d["album_id"]))

    def _undo_album_delete(self, conn, d):
        album = d["album"]
        cols = list(album)
        conn.execute(f"INSERT INTO albums({','.join(cols)}) VALUES ({_ph(cols)})", tuple(album[c] for c in cols))
        self._undo_album_remove(conn, {"album_id": album["id"], "rows": d["rows"], "cover": album["cover_media_id"]})

    def albums(self) -> list[dict]:
        return self.db.all("""SELECT a.*, (SELECT COUNT(*) FROM album_media am JOIN media m ON m.id=am.media_id
                                         WHERE am.album_id=a.id AND m.deleted_at IS NULL) AS item_count
                              FROM albums a ORDER BY a.updated_at DESC, a.id DESC""")

    # -- favorites -------------------------------------------------------------------
    def set_favorite(self, media_ids: list[int], favorite: bool) -> dict:
        ids = list(dict.fromkeys(media_ids))
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = {r[0] for r in conn.execute(f"SELECT id FROM media WHERE id IN ({_ph(ids)})", tuple(ids))} if ids else set()
            current = {r[0] for r in conn.execute(f"SELECT media_id FROM favorites WHERE media_id IN ({_ph(ids)})", tuple(ids))} if ids else set()
            changed = [m for m in ids if m in existing and (m in current) != favorite]
            if favorite:
                conn.executemany("INSERT OR IGNORE INTO favorites(media_id) SELECT id FROM media WHERE id=?", [(m,) for m in changed])
            elif changed:
                conn.execute(f"DELETE FROM favorites WHERE media_id IN ({_ph(changed)})", tuple(changed))
            verb = "Favorited" if favorite else "Unfavorited"
            entry = self._log(conn, "favorite.set", f"{verb} {len(changed)} item(s)",
                              {"media_ids": changed, "favorite": favorite}, len(changed))
        return {"changed": len(changed), "audit_id": entry, "skipped_ids": [m for m in ids if m not in existing]}

    def _undo_favorite_set(self, conn, d):
        if not d["media_ids"]:
            return
        if d["favorite"]:
            conn.execute(f"DELETE FROM favorites WHERE media_id IN ({_ph(d['media_ids'])})", tuple(d["media_ids"]))
        else:
            conn.executemany("INSERT OR IGNORE INTO favorites(media_id) VALUES (?)", [(m,) for m in d["media_ids"]])

    # -- media batch delete / restore ----------------------------------------------------
    def soft_delete(self, media_ids: list[int], deleted: bool) -> dict:
        ids = list(dict.fromkeys(media_ids))
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if not ids:
                rows = []
            else:
                cond = "deleted_at IS NULL" if deleted else "deleted_at IS NOT NULL"
                rows = [dict(r) for r in conn.execute(
                    f"SELECT id, deleted_at, library_id, path FROM media WHERE {cond} AND id IN ({_ph(ids)})", tuple(ids))]
            if rows and not deleted:
                if any(row["library_id"] in self.s.libraries.offline_ids for row in rows):
                    raise UndoError("Reconnect the original library before restoring")
                self.s.dedupe.restore_binned_media(conn, rows)
            changed = [r["id"] for r in rows]
            if changed:
                stamp = _now() if deleted else None  # same format as the single-item delete
                conn.execute(f"UPDATE media SET deleted_at=? WHERE id IN ({_ph(changed)})", (stamp, *changed))
            verb = "Moved {n} item(s) to Deleted" if deleted else "Restored {n} item(s)"
            entry = self._log(conn, "media.delete" if deleted else "media.restore", verb.format(n=len(changed)),
                              {"rows": [{"id": row["id"], "deleted_at": row["deleted_at"]} for row in rows]}, len(changed))
        self.s.cluster.invalidate()
        return {"changed": len(changed), "audit_id": entry}

    def _undo_media_delete(self, conn, d):
        conn.executemany("UPDATE media SET deleted_at=NULL WHERE id=?", [(r["id"],) for r in d["rows"]])

    def _undo_media_restore(self, conn, d):
        conn.executemany("UPDATE media SET deleted_at=? WHERE id=?", [(r["deleted_at"], r["id"]) for r in d["rows"]])

    # -- people: merge / split with confidence -----------------------------------------
    def _centroid(self, person_id: int) -> Optional[np.ndarray]:
        rows = self.db.all("SELECT embedding_offset, embedding_sha, quality FROM faces WHERE person_id=? AND deleted_at IS NULL "
                           "AND review_state != 'rejected' ORDER BY quality DESC LIMIT 200", (person_id,))
        vecs = []
        for r in rows:
            try:
                vecs.append(self.s.store.read(r["embedding_offset"], r["embedding_sha"]))
            except Exception:
                continue
        if not vecs:
            return None
        c = np.mean(vecs, axis=0)
        return c / max(float(np.linalg.norm(c)), 1e-12)

    def _person_summary(self, conn, person_id: int) -> dict:
        row = conn.execute("SELECT id, name, face_count, representative_face_id FROM people WHERE id=?", (person_id,)).fetchone()
        if row is None:
            raise KeyError("Person not found")
        stats = conn.execute("""SELECT COUNT(*) faces, COUNT(DISTINCT f.media_id) media,
                COUNT(DISTINCT CASE WHEN m.kind='photo' THEN f.media_id END) photos,
                COUNT(DISTINCT CASE WHEN m.kind='video' THEN f.media_id END) videos,
                SUM(f.manual=1 AND f.review_state='confirmed') yours,
                MIN(m.captured_at) date_from, MAX(m.captured_at) date_to
            FROM faces f JOIN media m ON m.id=f.media_id
            WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected'
              AND m.deleted_at IS NULL AND m.missing=0""", (person_id,)).fetchone()
        # Best faces, one per photo/video first, so the samples show different pictures.
        picks, seen = [], set()
        for fid, media_id in conn.execute("""SELECT f.id, f.media_id FROM faces f JOIN media m ON m.id=f.media_id
                WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected' AND m.deleted_at IS NULL
                ORDER BY f.manual DESC, f.quality DESC, f.id LIMIT 400""", (person_id,)):
            if media_id not in seen:
                seen.add(media_id)
                picks.append(fid)
            if len(picks) >= 6:
                break
        name = (row["name"] or "").strip()
        return {"id": row["id"], "name": name or None, "display_name": name or f"Person {row['id']}",
                "face_id": row["representative_face_id"], "faces": stats["faces"] or 0, "media": stats["media"] or 0,
                "photos": stats["photos"] or 0, "videos": stats["videos"] or 0, "confirmed_by_you": int(stats["yours"] or 0),
                "date_from": (stats["date_from"] or "")[:10] or None, "date_to": (stats["date_to"] or "")[:10] or None,
                "sample_face_ids": picks}

    def merge_conflicts(self, conn, source_id: int, target_id: int) -> list[dict]:
        """What speaks against merging these two people. Red ones need an explicit confirmation."""
        out = []
        a = conn.execute("SELECT name FROM people WHERE id=?", (source_id,)).fetchone()
        b = conn.execute("SELECT name FROM people WHERE id=?", (target_id,)).fetchone()
        na, nb = ((a["name"] if a else "") or "").strip(), ((b["name"] if b else "") or "").strip()
        if na and nb and na.lower() != nb.lower():
            out.append({"code": "different_names", "level": "red", "title": CONFLICT_TITLES["different_names"],
                        "detail": f"You named them “{na}” and “{nb}”. Merging keeps “{nb}” and drops “{na}”."})
        if conn.execute("SELECT 1 FROM separate_people WHERE (person_a=? AND person_b=?) OR (person_a=? AND person_b=?)",
                        (source_id, target_id, target_id, source_id)).fetchone():
            out.append({"code": "kept_apart", "level": "red", "title": CONFLICT_TITLES["kept_apart"],
                        "detail": "You said earlier that these two are not the same person."})
        together = conn.execute("""SELECT a.media_id, a.id, b.id FROM faces a JOIN faces b ON b.media_id=a.media_id
                WHERE a.person_id=? AND b.person_id=? AND a.deleted_at IS NULL AND b.deleted_at IS NULL
                  AND a.review_state!='rejected' AND b.review_state!='rejected'
                  AND ((a.timestamp IS NULL AND b.timestamp IS NULL) OR ABS(a.timestamp - b.timestamp) < 0.005)
                ORDER BY a.media_id LIMIT 500""", (source_id, target_id)).fetchall()
        if together:
            media = sorted({r[0] for r in together})
            out.append({"code": "same_picture", "level": "red", "title": CONFLICT_TITLES["same_picture"],
                        "detail": f"They appear side by side in {len(media)} photo(s)/video frame(s). One person can't "
                                  "be in the same picture twice, so these are probably two different people.",
                        "count": len(media), "samples": [{"media_id": r[0], "face_ids": [r[1], r[2]]} for r in together[:6]]})
        rejected = conn.execute("""SELECT r.face_id FROM rejections r JOIN faces f ON f.id=r.face_id
                WHERE f.deleted_at IS NULL AND ((f.person_id=? AND r.person_id=?) OR (f.person_id=? AND r.person_id=?))""",
                                (source_id, target_id, target_id, source_id)).fetchall()
        if rejected:
            out.append({"code": "rejected_before", "level": "orange", "title": CONFLICT_TITLES["rejected_before"],
                        "detail": f"{len(rejected)} of their faces were marked “not this person” for the other one.",
                        "count": len(rejected), "face_ids": [r[0] for r in rejected[:12]]})
        return out

    def merge_preview(self, source_id: int, target_id: int, limit: int = 24) -> dict:
        """Everything to decide a merge of ``source_id`` into ``target_id``: both people, what changes,
        why it is suggested, and what speaks against it. Read-only. The original fields (similarity,
        confidence, least_similar, face_count) are kept for older callers."""
        with self.db.connect() as conn:
            source = self._person_summary(conn, source_id)
            target = self._person_summary(conn, target_id)
            conflicts = self.merge_conflicts(conn, source_id, target_id)
            shared = conn.execute("""SELECT COUNT(DISTINCT a.media_id) FROM faces a JOIN faces b ON b.media_id=a.media_id
                    WHERE a.person_id=? AND b.person_id=? AND a.deleted_at IS NULL AND b.deleted_at IS NULL""",
                                  (source_id, target_id)).fetchone()[0]
            rows_s = conn.execute("""SELECT id, embedding_offset, embedding_sha, manual, review_state FROM faces
                WHERE person_id=? AND deleted_at IS NULL AND review_state!='rejected' ORDER BY quality DESC LIMIT 3000""",
                                  (source_id,)).fetchall()
            rows_t = conn.execute("""SELECT id, embedding_offset, embedding_sha, manual, review_state FROM faces
                WHERE person_id=? AND deleted_at IS NULL AND review_state!='rejected' ORDER BY quality DESC LIMIT 3000""",
                                  (target_id,)).fetchall()
            centroids = conn.execute("SELECT id, centroid FROM people WHERE face_count>0 AND centroid IS NOT NULL").fetchall()
        Xs, ok_s = self.s.store.read_many([r["embedding_offset"] for r in rows_s], [r["embedding_sha"] for r in rows_s])
        Xt, ok_t = self.s.store.read_many([r["embedding_offset"] for r in rows_t], [r["embedding_sha"] for r in rows_t])
        rows_s = [r for r, k in zip(rows_s, ok_s) if k]
        rows_t = [r for r, k in zip(rows_t, ok_t) if k]
        Xs, Xt = Xs[ok_s], Xt[ok_t]

        def unit(v):
            return v / max(1e-12, float(np.linalg.norm(v)))

        why: dict = {"sentences": []}
        similarity = least = None
        if len(Xs) and len(Xt):
            cs, ct = unit(Xs[:200].mean(0)), unit(Xt[:200].mean(0))
            similarity = float(cs @ ct)
            cross = Xs @ ct
            top = np.sort(Xt @ cs)[-3:].mean() if len(Xt) else similarity
            why["average_faces"] = round(similarity, 4)
            why["closest_faces"] = round(float(top), 4)
            yours_s = [i for i, r in enumerate(rows_s) if r["manual"] == 1 and r["review_state"] == "confirmed"]
            yours_t = [i for i, r in enumerate(rows_t) if r["manual"] == 1 and r["review_state"] == "confirmed"]
            if yours_s and yours_t:
                why["your_confirmed_faces"] = round(float(unit(Xs[yours_s].mean(0)) @ unit(Xt[yours_t].mean(0))), 4)
            # Two-way: each is the other's closest person.
            ids = [r[0] for r in centroids]
            if source_id in ids and target_id in ids and len(ids) > 2:
                C = np.stack([np.frombuffer(r[1], dtype="<f4") for r in centroids]).astype(np.float32)
                C /= np.maximum(1e-9, np.linalg.norm(C, axis=1, keepdims=True))
                i_s, i_t = ids.index(source_id), ids.index(target_id)
                S = C @ C[[i_s, i_t]].T
                S[i_s, 0] = S[i_t, 1] = -1.0
                why["two_way"] = bool(int(np.argmax(S[:, 0])) == i_t and int(np.argmax(S[:, 1])) == i_s)
            order = np.argsort(cross)
            least = [{"face_id": rows_s[i]["id"], "similarity": round(float(cross[i]), 4)} for i in order[:limit]]
            unlike = int((cross < 0.35).sum())
            pct = lambda v: f"{round(v * 100)}%"  # noqa: E731
            why["sentences"].append(f"Their average faces are {pct(similarity)} alike.")
            if top > similarity + 0.03:
                why["sentences"].append(f"Their most alike faces are {pct(float(top))} alike (people look different "
                                        "across years and angles, so this counts too).")
            if "your_confirmed_faces" in why:
                why["sentences"].append(f"The faces you confirmed for each are {pct(why['your_confirmed_faces'])} alike.")
            if why.get("two_way"):
                why["sentences"].append("Each is the other's closest match among all people.")
            if unlike:
                conflicts.append({"code": "unlike_faces", "level": "orange", "title": CONFLICT_TITLES["unlike_faces"],
                                  "detail": f"{unlike} of {source['display_name']}'s faces look little like "
                                            f"{target['display_name']} (under 35%). Check them below.",
                                  "count": unlike, "face_ids": [f["face_id"] for f in least[:12] if f["similarity"] < 0.35]})
            if similarity < 0.45:
                conflicts.append({"code": "low_similarity", "level": "orange", "title": CONFLICT_TITLES["low_similarity"],
                                  "detail": f"Their average faces are only {pct(similarity)} alike."})
        label = None if similarity is None else "high" if similarity >= 0.6 else "medium" if similarity >= 0.4 else "low"
        # Who keeps the profile when merging from a list: a named one, else the one with more faces.
        keep = max((source, target), key=lambda p: (bool(p["name"]), p["faces"], -p["id"]))
        return {
            "similarity": None if similarity is None else round(similarity, 4), "confidence": label,
            "least_similar": least or [], "face_count": source["faces"],
            "source": source, "target": target,
            "affected": {"faces": source["faces"], "media": source["media"], "confirmed_by_you": source["confirmed_by_you"],
                         "shared_media": int(shared or 0)},
            "why": why, "conflicts": conflicts,
            "requires_acknowledgement": any(c["level"] == "red" for c in conflicts),
            "red_conflicts": [c["code"] for c in conflicts if c["level"] == "red"],
            "suggested_keep": keep["id"],
        }

    @staticmethod
    def _row_json(row) -> dict:
        return {k: (v.hex() if isinstance(v, (bytes, bytearray, memoryview)) else v) for k, v in dict(row).items()}

    def merge_people(self, source_id: int, target_id: int, acknowledged: Optional[list[str]] = None) -> dict:
        """Move every face of ``source_id`` to ``target_id`` and drop the source. ``acknowledged``: the
        red conflicts (see ``merge_conflicts``) you explicitly confirmed; they are kept in the audit entry."""
        with self.db.connect() as conn:
            source = conn.execute("SELECT * FROM people WHERE id=?", (source_id,)).fetchone()
            target = conn.execute("SELECT * FROM people WHERE id=?", (target_id,)).fetchone()
            if source is None or target is None:
                raise KeyError("Person not found")
            pair = (source_id, target_id)
            undo = {
                "source": self._row_json(source), "target_id": target_id, "target_name": target["name"],
                "faces": [r[0] for r in conn.execute("SELECT id FROM faces WHERE person_id=?", (source_id,))],
                # Exact snapshots of everything the merge rewrites or cascades away.
                "exclusions": [dict(r) for r in conn.execute("SELECT * FROM exclusions WHERE person_id IN (?,?)", pair)],
                "rejections": [dict(r) for r in conn.execute("SELECT * FROM rejections WHERE person_id IN (?,?)", pair)],
                "hard_negatives": [dict(r) for r in conn.execute("SELECT * FROM hard_negatives WHERE person_id=?", (source_id,))],
            }
            conn.execute("UPDATE faces SET person_id=? WHERE person_id=?", (target_id, source_id))
            conn.execute("UPDATE OR IGNORE exclusions SET person_id=? WHERE person_id=?", (target_id, source_id))
            conn.execute("DELETE FROM exclusions WHERE person_id=?", (source_id,))
            conn.execute("UPDATE OR IGNORE rejections SET person_id=? WHERE person_id=?", (target_id, source_id))
            conn.execute("DELETE FROM rejections WHERE person_id=?", (source_id,))
            if not (target["name"] or "").strip() and (source["name"] or "").strip():
                conn.execute("UPDATE people SET name=? WHERE id=?", (source["name"], target_id))
            conn.execute("DELETE FROM people WHERE id=?", (source_id,))
            self.s.cluster.refresh(conn, [target_id])
            name = (source["name"] or "").strip() or f"Person {source_id}"
            tname = (target["name"] or "").strip() or f"Person {target_id}"
            if acknowledged:
                undo["acknowledged_conflicts"] = list(acknowledged)
            note = f" (you confirmed despite: {', '.join(CONFLICT_TITLES.get(c, c) for c in acknowledged)})" if acknowledged else ""
            entry = self._log(conn, "people.merge", f"Merged {name} into {tname}{note}", undo, len(undo["faces"]))
        self.s.cluster.invalidate()
        return {"person_id": target_id, "audit_id": entry}

    @staticmethod
    def _insert(conn, table: str, rows: list[dict]) -> None:
        for row in rows:
            cols = list(row)
            conn.execute(f"INSERT OR IGNORE INTO {table}({','.join(cols)}) VALUES ({_ph(cols)})", tuple(row[c] for c in cols))

    def _undo_people_merge(self, conn, d):
        src = dict(d["source"])
        if src.get("centroid") is not None:
            src["centroid"] = bytes.fromhex(src["centroid"])
        cols = list(src)
        conn.execute(f"INSERT OR REPLACE INTO people({','.join(cols)}) VALUES ({_ph(cols)})", tuple(src[c] for c in cols))
        target = d["target_id"]
        # Undo may run long after the merge: only what the merge itself moved goes back. Faces the user
        # moved elsewhere since stay there, and the target's own (or later) decisions are kept.
        if d["faces"]:
            conn.execute(f"UPDATE faces SET person_id=? WHERE id IN ({_ph(d['faces'])}) AND person_id=?",
                         (src["id"], *d["faces"], target))
        for table in ("exclusions", "rejections"):
            before = {tuple(sorted(r.items())) for r in d[table] if r["person_id"] == target}
            own = [r for r in d[table] if r["person_id"] == src["id"]]
            for row in own:
                moved = dict(row, person_id=target)
                if tuple(sorted(moved.items())) in before:
                    continue          # the target had this decision itself before the merge
                where = " AND ".join(f"{column} IS ?" for column in moved)
                conn.execute(f"DELETE FROM {table} WHERE {where}", tuple(moved.values()))
            self._insert(conn, table, own)
        self._insert(conn, "hard_negatives", d["hard_negatives"])
        if not (d["target_name"] or "").strip():
            # The merge copied the source's name onto an unnamed target: take it back only if unchanged.
            conn.execute("UPDATE people SET name=? WHERE id=? AND COALESCE(name,'')=COALESCE(?,'')",
                         (d["target_name"], target, src.get("name")))
        self.s.cluster.refresh(conn, [src["id"], target])

    # -- names ------------------------------------------------------------------------------------------
    def rename_person(self, person_id: int, name: Optional[str], *, only_unnamed: bool = False) -> dict:
        """Name (or clear the name of) a person; audited and undoable. ``only_unnamed``: the naming
        assistant never renames someone you already named."""
        name = (name or "").strip() or None
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT id, name FROM people WHERE id=?", (person_id,)).fetchone()
            if row is None:
                raise KeyError("Person not found")
            before = (row["name"] or "").strip() or None
            if only_unnamed and before:
                raise ValueError(f"This person is already named “{before}”")
            if before == name:
                return {"person_id": person_id, "audit_id": None, "name": name}
            conn.execute("UPDATE people SET name=? WHERE id=?", (name, person_id))
            label = f"Person {person_id}"
            summary = (f"Named {label} “{name}”" if not before else f"Renamed “{before}” to “{name}”") if name \
                else f"Removed the name “{before}”"
            entry = self._log(conn, "people.rename", summary, {"person_id": person_id, "before": before, "after": name}, 1)
        self.s.cluster.invalidate()
        return {"person_id": person_id, "audit_id": entry, "name": name}

    def _undo_people_rename(self, conn, d):
        # Only if nobody renamed them since.
        conn.execute("UPDATE people SET name=? WHERE id=? AND COALESCE(name,'')=COALESCE(?,'')",
                     (d["before"], d["person_id"], d["after"]))

    def person_with_name(self, name: str, *, other_than: Optional[int] = None):
        """An existing person with this name (case-insensitive), so a name is not given twice."""
        return self.db.one("SELECT id, name, face_count, representative_face_id FROM people "
                           "WHERE lower(trim(name))=lower(trim(?)) AND id IS NOT ? AND face_count>0 "
                           "ORDER BY face_count DESC LIMIT 1", (name, other_than))

    # -- unknown people: "not a recurring person" ---------------------------------------------------------
    def dismiss_unknown(self, face_ids: list[int]) -> dict:
        ids = sorted({int(f) for f in face_ids})
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            new = [f for f in ids if not conn.execute(
                "SELECT 1 FROM assistant_dismissals WHERE kind='unknown_face' AND item_id=?", (f,)).fetchone()]
            conn.executemany("INSERT INTO assistant_dismissals(kind, item_id) VALUES ('unknown_face', ?)", [(f,) for f in new])
            entry = self._log(conn, "unknown.dismiss", f"Hid {len(ids)} unknown face(s): not a recurring person",
                              {"faces": new}, len(ids)) if new else None
        return {"dismissed": len(new), "audit_id": entry}

    def _undo_unknown_dismiss(self, conn, d):
        for start in range(0, len(d["faces"]), 900):
            chunk = d["faces"][start:start + 900]
            conn.execute(f"DELETE FROM assistant_dismissals WHERE kind='unknown_face' AND item_id IN ({_ph(chunk)})", tuple(chunk))

    def not_this_person(self, face_ids: list[int], person_id: int) -> dict:
        """"Is this <person>?" -> No: remember it (a rejection, as in review), so it is not asked again."""
        ids = sorted({int(f) for f in face_ids})
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            new = [f for f in ids if not conn.execute("SELECT 1 FROM rejections WHERE face_id=? AND person_id=?",
                                                      (f, person_id)).fetchone()]
            conn.executemany("INSERT INTO rejections(face_id, person_id) VALUES (?, ?)", [(f, person_id) for f in new])
            entry = self._log(conn, "unknown.not_person", f"{len(ids)} unknown face(s) are not Person {person_id}",
                              {"faces": new, "person_id": person_id}, len(ids)) if new else None
        return {"recorded": len(new), "audit_id": entry}

    def _undo_unknown_not_person(self, conn, d):
        for start in range(0, len(d["faces"]), 900):
            chunk = d["faces"][start:start + 900]
            conn.execute(f"DELETE FROM rejections WHERE person_id=? AND face_id IN ({_ph(chunk)})", (d["person_id"], *chunk))

    def create_people_from_groups(self, groups: list[list[int]]) -> dict:
        """Bulk "create all clear groups": one verified backup first, then one person and one audit
        entry per group (each undoable on its own). A group whose faces changed meanwhile is skipped."""
        from .. import migrations
        with self.db.connect() as conn:
            path = migrations.backup_database(conn, self.db.path, "pre-bulk-unknown")
        _verify_backup(path, self.db.path)
        created, skipped = [], []
        for faces in groups:
            try:
                result = self.move_faces(faces, expect_unassigned=True,
                                         summary=f"Created a person from {len(faces)} unknown face(s) (bulk)")
                created.append({"person_id": result["person_id"], "audit_id": result["audit_id"], "faces": len(faces)})
            except (KeyError, ValueError) as exc:
                skipped.append({"face_ids": faces[:20], "reason": str(exc)})
        return {"backup": str(path), "created": created, "skipped": skipped}

    # -- automatic confirmations ----------------------------------------------------------------------
    def _human_confirmed(self, conn) -> set[int]:
        """Faces a person confirmed: moved by hand, answered "yes" in any review (one by one, grid,
        "confirm them all", quick review), or kept with "Belongs here". Never undone ones."""
        conn.execute(self.KEEP_TABLE)
        ids = {r[0] for r in conn.execute("SELECT id FROM faces WHERE manual=1")}
        ids |= {r[0] for r in conn.execute("SELECT face_id FROM face_match_feedback WHERE correct=1")}
        for row in conn.execute("SELECT undo FROM audit_log WHERE action='faces.review' AND undone_at IS NULL AND summary LIKE '%: yes'"):
            ids |= {int(face["id"]) for face in json.loads(row[0]).get("faces", [])}
        for row in conn.execute("SELECT undo FROM audit_log WHERE action='people.keep' AND undone_at IS NULL"):
            data = json.loads(row[0])
            ids |= {int(f) for f in data.get("kept", [])} | {int(f) for f in data.get("confirmed", [])}
        ids |= {r[0] for r in conn.execute("SELECT face_id FROM cleanup_kept")}
        return ids

    def reset_automatic_confirmations(self, dry_run: bool = False) -> dict:
        """Turn faces the app confirmed on its own (auto-confirm while indexing) back into suggestions.

        Confirmed faces are trusted everywhere (clean-up checks, automatic merging, training data), so
        machine guesses must not carry that label. Everything a person decided stays as it is.
        Undoable: undo re-confirms the faces that are still unreviewed."""
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            human = self._human_confirmed(conn)
            confirmed = [r[0] for r in conn.execute("SELECT id FROM faces WHERE review_state='confirmed' AND deleted_at IS NULL")]
            automatic = [f for f in confirmed if f not in human]
            result = {"confirmed": len(confirmed), "yours": len(confirmed) - len(automatic), "reset": len(automatic)}
            if dry_run or not automatic:
                return {**result, "dry_run": dry_run}
            for start in range(0, len(automatic), 900):
                chunk = automatic[start:start + 900]
                conn.execute(f"UPDATE faces SET review_state='unreviewed' WHERE id IN ({_ph(chunk)})", tuple(chunk))
            people = [r[0] for r in conn.execute("SELECT id FROM people WHERE face_count>0")]
            self.s.cluster.refresh(conn, people)
            entry = self._log(conn, "faces.reset_auto_confirmed",
                              f"Made {len(automatic)} automatically confirmed face(s) suggestions again", {"faces": automatic}, len(automatic))
        self.s.cluster.invalidate()
        return {**result, "audit_id": entry, "dry_run": False}

    def auto_confirm_confident(self) -> dict:
        """Confirm every confident suggestion (see ``review_confidence``). These stay automatic
        (``manual=0``): never anchors, references or covers, and "reset automatic confirmations" or
        undo turns them back into suggestions."""
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT value FROM settings WHERE key='review_auto_confirm'").fetchone()
            if row is not None and not json.loads(row[0]):
                return {"confirmed": 0, "enabled": False}
            rows = conn.execute("""SELECT f.id, f.person_id FROM faces f JOIN face_confidence fc
                ON fc.face_id=f.id AND fc.person_id=f.person_id AND fc.confident=1
                WHERE f.review_state='unreviewed' AND f.manual=0 AND f.deleted_at IS NULL""").fetchall()
            if not rows:
                return {"confirmed": 0, "enabled": True}
            ids = [r[0] for r in rows]
            for start in range(0, len(ids), 900):
                chunk = ids[start:start + 900]
                conn.execute(f"UPDATE faces SET review_state='confirmed' WHERE id IN ({_ph(chunk)}) "
                             "AND review_state='unreviewed' AND manual=0", tuple(chunk))
            self.s.cluster.refresh(conn, sorted({r[1] for r in rows}))
            entry = self._log(conn, "faces.auto_confirm", f"Confirmed {len(ids)} confident face(s) automatically",
                              {"faces": ids}, len(ids))
        self.s.cluster.invalidate()
        return {"confirmed": len(ids), "audit_id": entry, "enabled": True}

    def _undo_faces_auto_confirm(self, conn, d):
        faces = d["faces"]
        for start in range(0, len(faces), 900):
            chunk = faces[start:start + 900]
            conn.execute(f"UPDATE faces SET review_state='unreviewed' WHERE id IN ({_ph(chunk)}) "
                         "AND review_state='confirmed' AND manual=0", tuple(chunk))
        people = [r[0] for r in conn.execute("SELECT id FROM people WHERE face_count>0")]
        self.s.cluster.refresh(conn, people)

    def _undo_faces_reset_auto_confirmed(self, conn, d):
        faces = d["faces"]
        for start in range(0, len(faces), 900):
            chunk = faces[start:start + 900]
            conn.execute(f"UPDATE faces SET review_state='confirmed' WHERE id IN ({_ph(chunk)}) AND review_state='unreviewed'", tuple(chunk))
        self.s.cluster.refresh(conn, [r[0] for r in conn.execute("SELECT id FROM people WHERE face_count>0")])

    # -- re-identify: place every undecided face again from scratch ------------------------------
    def reidentify(self, threshold: float, dry_run: bool = False, only_unassigned: bool = False, checkpoint=None) -> dict:
        """Rebuild who-is-who from the stored embeddings (see ``backend/reidentify.py``).

        Faces a person confirmed or rejected, names, rejections and "separate" pairs stay exactly as
        they are; every other face becomes a suggestion for the person it now matches, a new person,
        or nobody. One audit entry; undo puts every face that was not changed since back."""
        from .. import reidentify as planner
        # Plan on a read snapshot (seconds on a large library) without blocking a running scan; then
        # apply in one short write. A face changed in between (by you or the scan) is left alone.
        with self.db.connect() as conn:
            conn.execute("BEGIN")
            human = self._human_confirmed(conn)
            result = planner.plan(conn, self.s.config.data_dir / "embeddings.bin", threshold, human=human,
                                  checkpoint=checkpoint, only_unassigned=only_unassigned)
            conn.rollback()
        stats = {**result["stats"], "threshold": threshold}
        if dry_run or not result["changes"]:
            return {**stats, "dry_run": dry_run}
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            created: dict[int, int] = {}
            applied = []
            for change in result["changes"]:
                target = change["after"]
                if isinstance(target, tuple):
                    if target[1] not in created:
                        created[target[1]] = conn.execute("INSERT INTO people(face_count) VALUES (0)").lastrowid
                    target = created[target[1]]
                before_person, before_state = change["before"]
                if conn.execute("UPDATE faces SET person_id=?, review_state='unreviewed', similarity=? "
                                "WHERE id=? AND person_id IS ? AND review_state=? AND deleted_at IS NULL",
                                (target, change["score"] if target is not None else None, change["id"],
                                 before_person, before_state)).rowcount:
                    applied.append([change["id"], before_person, before_state, target])
            touched = {a[1] for a in applied} | {a[3] for a in applied}
            self.s.cluster.refresh(conn, [p for p in touched if p is not None])
            empty = [pid for pid in created.values() if not conn.execute(
                "SELECT 1 FROM faces WHERE person_id=? LIMIT 1", (pid,)).fetchone()]
            if empty:
                conn.execute(f"DELETE FROM people WHERE id IN ({_ph(empty)})", tuple(empty))
            created = {k: v for k, v in created.items() if v not in empty}
            stats["skipped_changed_meanwhile"] = len(result["changes"]) - len(applied)
            if not applied:
                return {**stats, "created_people": 0, "dry_run": False}
            undo = {"faces": applied, "created": sorted(created.values()), "threshold": threshold}
            summary = (f"Found people for {len(applied)} new face(s) ({len(created)} new people)" if only_unassigned
                       else f"Re-identified {len(applied)} face(s) at {threshold:.2f} ({len(created)} new people)")
            entry = self._log(conn, "faces.reidentify", summary, undo, len(applied))
        self.s.cluster.invalidate()
        return {**stats, "created_people": len(created), "audit_id": entry, "dry_run": False}

    def _undo_faces_reidentify(self, conn, d):
        # Only faces still where re-identify put them (and still undecided) go back.
        rows = d["faces"]
        for start in range(0, len(rows), 900):
            chunk = rows[start:start + 900]
            conn.executemany(
                "UPDATE faces SET person_id=?, review_state=? WHERE id=? AND person_id IS ? AND review_state='unreviewed'",
                [(before, state, face, after) for face, before, state, after in chunk])
        touched = {r[1] for r in rows} | {r[3] for r in rows}
        self.s.cluster.refresh(conn, [p for p in touched if p is not None])
        if d["created"]:
            conn.execute(f"DELETE FROM people WHERE id IN ({_ph(d['created'])}) AND face_count=0 "
                         "AND (name IS NULL OR trim(name)='')", tuple(d["created"]))

    # -- person clean-up: "these faces belong here" -------------------------------------------------
    KEEP_TABLE = ("CREATE TABLE IF NOT EXISTS cleanup_kept(person_id INTEGER NOT NULL, face_id INTEGER NOT NULL, "
                  "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(person_id, face_id))")

    def kept_faces(self, person_id: int) -> set[int]:
        with self.db.connect() as conn:
            conn.execute(self.KEEP_TABLE)
            return {r[0] for r in conn.execute("SELECT face_id FROM cleanup_kept WHERE person_id=?", (person_id,))}

    def keep_faces(self, person_id: int, face_ids: list[int]) -> dict:
        """The user looked at a group and said it is this person: remember it (the clean-up check stops
        offering it as someone else) and confirm the faces that were still unreviewed. Undoable."""
        ids = list(dict.fromkeys(int(f) for f in face_ids))
        with self.db.connect() as conn:
            conn.execute(self.KEEP_TABLE)
            rows = [dict(r) for r in conn.execute(
                f"SELECT id, person_id, review_state FROM faces WHERE id IN ({_ph(ids)})", tuple(ids))] if ids else []
            if not rows or any(r["person_id"] != person_id for r in rows):
                raise ValueError("Every face must currently belong to this person")
            new = [r["id"] for r in rows if not conn.execute(
                "SELECT 1 FROM cleanup_kept WHERE person_id=? AND face_id=?", (person_id, r["id"])).fetchone()]
            conn.executemany("INSERT OR IGNORE INTO cleanup_kept(person_id, face_id) VALUES (?,?)", [(person_id, f) for f in ids])
            confirmed = [r for r in rows if r["review_state"] == "unreviewed"]
            if confirmed:
                conn.execute(f"UPDATE faces SET review_state='confirmed' WHERE id IN ({_ph([r['id'] for r in confirmed])})",
                             tuple(r["id"] for r in confirmed))
                self.s.cluster.refresh(conn, [person_id])
            entry = self._log(conn, "people.keep", f"Kept {len(ids)} face(s) in this person",
                              {"person_id": person_id, "kept": new, "confirmed": [r["id"] for r in confirmed]}, len(ids))
        self.s.cluster.invalidate()
        return {"person_id": person_id, "audit_id": entry, "kept": len(ids), "confirmed": len(confirmed)}

    def _undo_people_keep(self, conn, d):
        conn.execute(self.KEEP_TABLE)
        if d["kept"]:
            conn.execute(f"DELETE FROM cleanup_kept WHERE person_id=? AND face_id IN ({_ph(d['kept'])})", (d["person_id"], *d["kept"]))
        if d["confirmed"]:
            # Only faces still confirmed by this keep (not changed since) go back to unreviewed.
            conn.execute(f"UPDATE faces SET review_state='unreviewed' WHERE id IN ({_ph(d['confirmed'])}) "
                         "AND person_id=? AND review_state='confirmed'", (*d["confirmed"], d["person_id"]))
            self.s.cluster.refresh(conn, [d["person_id"]])

    def move_faces(self, face_ids: list[int], *, target_id: Optional[int] = None, name: Optional[str] = None,
                   expect_person: Optional[int] = None, expect_unassigned: bool = False,
                   summary: Optional[str] = None) -> dict:
        """Reassign faces to a person, or to a new person (``target_id`` None) — a split.
        ``expect_unassigned``: refuse unless every face is still without a person, not deleted and not
        rejected (an unknown-people suggestion acted on after the faces changed)."""
        ids = list(dict.fromkeys(face_ids))
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            found = [dict(r) for r in conn.execute(
                f"SELECT id, person_id, manual, review_state, similarity, deleted_at FROM faces WHERE id IN ({_ph(ids)})",
                tuple(ids))] if ids else []
            if len(found) != len(ids):
                raise KeyError("One or more faces not found")
            if expect_person is not None and any(r["person_id"] != expect_person for r in found):
                raise ValueError("Every face must currently belong to this person")
            if expect_unassigned and any(r["person_id"] is not None or r["deleted_at"] or r["review_state"] == "rejected"
                                         for r in found):
                raise ValueError("Some of these faces were placed, rejected or deleted meanwhile; refresh and try again")
            rows = [{k: r[k] for k in ("id", "person_id", "manual", "review_state", "similarity")} for r in found]
            created = None
            if target_id is None:
                target_id = created = conn.execute("INSERT INTO people(name) VALUES (?)", ((name or "").strip() or None,)).lastrowid
            elif not conn.execute("SELECT 1 FROM people WHERE id=?", (target_id,)).fetchone():
                raise KeyError("Target person not found")
            conn.execute(f"UPDATE faces SET person_id=?, manual=1, similarity=NULL, review_state='confirmed' WHERE id IN ({_ph(ids)})",
                         (target_id, *ids))
            touched = {r["person_id"] for r in rows if r["person_id"]} | {target_id}
            self.s.cluster.refresh(conn, list(touched))
            action, default = ("people.split", f"Split {len(ids)} face(s) into a new person") if created else \
                ("faces.move", f"Moved {len(ids)} face(s)")
            entry = self._log(conn, action, summary or default, {"faces": rows, "created": created, "target": target_id}, len(ids))
        self.s.cluster.invalidate()
        return {"person_id": target_id, "audit_id": entry}

    def _undo_people_split(self, conn, d):
        touched = {d["target"]}
        for r in d["faces"]:
            conn.execute("UPDATE faces SET person_id=?, manual=?, review_state=?, similarity=? WHERE id=?",
                         (r["person_id"], r["manual"], r["review_state"], r.get("similarity"), r["id"]))
            if r["person_id"]:
                touched.add(r["person_id"])
        if d["created"] and not conn.execute("SELECT 1 FROM faces WHERE person_id=? LIMIT 1", (d["created"],)).fetchone():
            conn.execute("DELETE FROM people WHERE id=?", (d["created"],))
            touched.discard(d["created"])
        self.s.cluster.refresh(conn, list(touched))

    _undo_faces_move = _undo_people_split

    def _undo_edits_batch(self, conn, d):
        self.s.edits.undo_batch(conn, d)

    def _undo_duplicates_resolve(self, conn, d):
        from .dedupe import undo_hook

        undo_hook(self.s.dedupe, conn, d)

    # -- smart collections ------------------------------------------------------------
    def collections(self) -> list[dict]:
        rows = self.db.all("SELECT * FROM saved_searches WHERE is_collection=1 ORDER BY name COLLATE NOCASE")
        out = []
        for r in rows:
            query = json.loads(r["query"])
            result = self.s.search.run({**query, "limit": 4, "page": 1})
            out.append({"id": r["id"], "name": r["name"], "query": query, "item_count": result["total"],
                        "preview_ids": [i["id"] for i in result["items"]]})
        return out

    def collection_items(self, collection_id: int, page: int = 1, limit: int = 60) -> dict:
        row = self.db.one("SELECT * FROM saved_searches WHERE id=? AND is_collection=1", (collection_id,))
        if row is None:
            raise KeyError("Collection not found")
        # Re-run on every read: the collection is the query, so new matching files appear by themselves.
        return self.s.search.run({**json.loads(row["query"]), "page": page, "limit": limit})

    # -- memories ---------------------------------------------------------------------------
    def memories(self, today: Optional[date] = None, per_section: int = 12) -> list[dict]:
        today = today or date.today()
        sections = []
        md = today.strftime("%m-%d")
        years = self.db.all(
            """SELECT substr(captured_at, 1, 4) AS year, COUNT(*) AS n FROM media
               WHERE deleted_at IS NULL AND captured_at IS NOT NULL AND substr(captured_at, 6, 5) = ?
                 AND substr(captured_at, 1, 4) < ? AND COALESCE(date_source, '') != 'mtime'
               GROUP BY year ORDER BY year DESC""", (md, str(today.year)))
        for y in years:
            ids = [r["id"] for r in self.db.all(
                """SELECT m.id FROM media m LEFT JOIN quality_scores q ON q.media_id=m.id
                     AND q.formula_version=(SELECT MAX(formula_version) FROM quality_scores)
                   WHERE m.deleted_at IS NULL AND substr(m.captured_at, 1, 10) = ? AND COALESCE(m.date_source, '') != 'mtime'
                   ORDER BY COALESCE(q.score, 0) DESC, m.id LIMIT ?""", (f"{y['year']}-{md}", per_section))]
            ago = today.year - int(y["year"])
            sections.append({"kind": "on_this_day", "title": f"{ago} year{'s' if ago != 1 else ''} ago today",
                             "year": int(y["year"]), "total": y["n"], "media_ids": ids})
        # Events from this week in earlier years (trips and gatherings), best-shot covers.
        week = [(today.toordinal() + k) for k in range(-3, 4)]
        mds = {date.fromordinal(o).strftime("%m-%d") for o in week}
        events = self.db.all(
            f"""SELECT * FROM events WHERE item_count >= 5 AND substr(start_at, 6, 5) IN ({_ph(mds)})
                AND substr(start_at, 1, 4) < ? ORDER BY item_count DESC LIMIT 4""", (*mds, str(today.year)))
        for e in events:
            ids = [r["media_id"] for r in self.db.all(
                """SELECT em.media_id FROM event_media em LEFT JOIN quality_scores q ON q.media_id=em.media_id
                     AND q.formula_version=(SELECT MAX(formula_version) FROM quality_scores)
                   WHERE em.event_id=? ORDER BY COALESCE(q.score, 0) DESC LIMIT ?""", (e["id"], per_section))]
            sections.append({"kind": "event", "title": e["name"], "event_id": e["id"], "year": int(e["start_at"][:4]),
                             "total": e["item_count"], "media_ids": ids})

        # Around this week in earlier years (when exact MM-DD didn't already cover that year)
        seen_years = {s["year"] for s in sections if s["kind"] == "on_this_day"}
        week_years = self.db.all(
            f"""SELECT substr(captured_at, 1, 4) AS year, COUNT(*) AS n FROM media
                WHERE deleted_at IS NULL AND missing = 0 AND captured_at IS NOT NULL
                  AND substr(captured_at, 6, 5) IN ({_ph(mds)})
                  AND substr(captured_at, 1, 4) < ? AND COALESCE(date_source, '') != 'mtime'
                GROUP BY year HAVING n >= 3 ORDER BY year DESC LIMIT 4""",
            (*mds, str(today.year)),
        )
        for wy in week_years:
            yr = int(wy["year"])
            if yr in seen_years:
                continue
            ids = [r["id"] for r in self.db.all(
                f"""SELECT m.id FROM media m LEFT JOIN quality_scores q ON q.media_id=m.id
                      AND q.formula_version=(SELECT MAX(formula_version) FROM quality_scores)
                    WHERE m.deleted_at IS NULL AND m.missing = 0 AND substr(m.captured_at, 1, 4) = ?
                      AND substr(m.captured_at, 6, 5) IN ({_ph(mds)}) AND COALESCE(m.date_source, '') != 'mtime'
                    ORDER BY COALESCE(q.score, 0) DESC, m.id LIMIT ?""",
                (str(yr), *mds, per_section),
            )]
            if ids:
                sections.append({
                    "kind": "this_week",
                    "title": f"This week in {yr}",
                    "year": yr,
                    "total": wy["n"],
                    "media_ids": ids,
                })

        # Smart "Together" memories for top named pairs
        pairs = self.db.all(
            """SELECT f1.person_id AS p1, p1.name AS n1, f2.person_id AS p2, p2.name AS n2,
                      COUNT(DISTINCT f1.media_id) AS shared
               FROM faces f1
               JOIN faces f2 ON f1.media_id = f2.media_id AND f1.person_id < f2.person_id
               JOIN people p1 ON p1.id = f1.person_id
               JOIN people p2 ON p2.id = f2.person_id
               JOIN media m ON m.id = f1.media_id
               WHERE m.deleted_at IS NULL AND m.missing = 0
                 AND f1.deleted_at IS NULL AND f1.review_state != 'rejected'
                 AND f2.deleted_at IS NULL AND f2.review_state != 'rejected'
                 AND p1.name IS NOT NULL AND TRIM(p1.name) != ''
                 AND p2.name IS NOT NULL AND TRIM(p2.name) != ''
               GROUP BY f1.person_id, f2.person_id
               HAVING shared >= 3
               ORDER BY shared DESC LIMIT 2"""
        )
        for pair in pairs:
            ids = [r["id"] for r in self.db.all(
                """SELECT DISTINCT m.id, COALESCE(q.score, 0) AS sc FROM media m
                   JOIN faces f1 ON f1.media_id = m.id AND f1.person_id = ? AND f1.deleted_at IS NULL AND f1.review_state != 'rejected'
                   JOIN faces f2 ON f2.media_id = m.id AND f2.person_id = ? AND f2.deleted_at IS NULL AND f2.review_state != 'rejected'
                   LEFT JOIN quality_scores q ON q.media_id = m.id
                     AND q.formula_version = (SELECT MAX(formula_version) FROM quality_scores)
                   WHERE m.deleted_at IS NULL AND m.missing = 0
                   ORDER BY sc DESC, m.captured_at DESC LIMIT ?""",
                (pair["p1"], pair["p2"], per_section),
            )]
            if ids:
                sections.append({
                    "kind": "together",
                    "title": f"{pair['n1'].strip()} & {pair['n2'].strip()}",
                    "year": today.year,
                    "total": pair["shared"],
                    "media_ids": ids,
                })
        return sections

