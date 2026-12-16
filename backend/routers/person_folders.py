"""Organize originals within their indexed library, preserving media and face IDs."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..deps import config, db, services
from ..netlib import is_protected
from ..services.media_locations import update_media_location
from ..services.presenters import _require_csrf

router = APIRouter()

_ROWS = """WITH owners AS (
    SELECT DISTINCT f.media_id, f.person_id AS pid FROM faces f
    WHERE f.deleted_at IS NULL AND f.review_state != 'rejected' AND f.person_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id=f.media_id AND e.person_id=f.person_id)
    )
    SELECT m.id,m.path,m.kind,m.size,m.mtime_ns,m.library_id,l.path AS root,l.name AS library,
           p.id AS pid,p.name FROM owners o JOIN media m ON m.id=o.media_id
    JOIN people p ON p.id=o.pid JOIN libraries l ON l.id=m.library_id
    WHERE m.deleted_at IS NULL AND m.missing=0 AND m.original_path IS NULL"""


def groups(rows):
    result = {}
    for row in rows:
        assigned_name = (row["name"] or "").strip()
        name = assigned_name or f"Person {row['pid']}"
        leaf = re.sub(r'[/\\:\x00-\x1f]', "_", name).strip(" .") or "Person"
        # Bound the UTF-8 filename even for multi-byte names.
        leaf = leaf.encode()[:180].decode(errors="ignore")
        dest = Path(row["root"]) / "People" / f"{leaf} ({row['pid']})"
        parent = Path(row["path"]).parent
        # Recognize existing person folders even after a profile is renamed or merged.
        organized = parent.parent == dest.parent and re.search(r" \([0-9]+\)$", parent.name)
        if organized or is_protected(row["root"]):
            continue
        key = (row["pid"], row["library_id"])
        group = result.setdefault(key, dict(person_id=key[0], library_id=key[1], name=name,
                                  named=bool(assigned_name), library=row["library"], destination=str(dest), photos=0, videos=0, files=[]))
        group[row["kind"] + "s"] += 1
        group["files"].append(row)
    return list(result.values())


def signature(group):
    items = [(r["id"], r["path"], r["size"], r["mtime_ns"]) for r in group["files"]]
    return hashlib.sha256(json.dumps([group["destination"], items]).encode()).hexdigest()


@router.get("/api/person-folders")
def preview():
    items = groups(db.all(_ROWS + " ORDER BY p.name,p.id,m.id"))
    cards = []
    for group in items:
        files = group["files"]
        sample = files[:4]
        if group["photos"] and group["videos"] and len({f["kind"] for f in sample}) == 1:
            sample[-1] = next(f for f in files if f["kind"] != sample[0]["kind"])
        cards.append({**{k: v for k, v in group.items() if k != "files"}, "token": signature(group),
                      "samples": [{"id": f["id"], "kind": f["kind"], "name": Path(f["path"]).name} for f in sample]})
    return {"items": cards}


class MoveGroup(BaseModel):
    person_id: int
    library_id: int
    token: str


@router.post("/api/person-folders/move")
def move(body: MoveGroup, request: Request):
    _require_csrf(request)
    # Review and move one person's files in one library per confirmation.
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(_ROWS + " AND p.id=? AND l.id=? ORDER BY m.id", (body.person_id, body.library_id))
        selected = groups(rows)
        if not selected or signature(selected[0]) != body.token:
            raise HTTPException(409, "The file list changed. Refresh the preview before moving.")
        group = selected[0]
        root = Path(group["files"][0]["root"]).resolve()
        dest = Path(group["destination"])
        if not root.is_dir() or not any(root.is_relative_to(p.resolve()) for p in config.roots):
            raise HTTPException(400, "Reconnect and authorize this library first.")
        if dest.resolve() != root / "People" / dest.name or is_protected(root):
            raise HTTPException(400, "Choose a writable local library.")
        dest.mkdir(parents=True, exist_ok=True)
        failed = []
        moved = []
        try:
            for row in group["files"]:
                src = Path(row["path"])
                target = dest / src.name
                try:
                    if src.is_symlink() or not src.resolve().is_relative_to(root) or not src.is_file():
                        raise ValueError("Source unavailable or outside library")
                    stat = src.stat()
                    if stat.st_size != row["size"] or stat.st_mtime_ns != row["mtime_ns"]:
                        raise ValueError("File changed since indexing")
                    if any(p.exists() for p in services().edits.sidecar_candidates(src)):
                        raise ValueError("Has an adjacent edit sidecar")
                    if conn.execute("SELECT 1 FROM media WHERE path=?", (str(target),)).fetchone():
                        raise ValueError("Destination already indexed")
                    # Reserve exclusively. Rename preserves file metadata and never crosses volumes.
                    with target.open("xb"):
                        pass
                    try:
                        os.replace(src, target)
                    except OSError:
                        target.unlink()
                        raise
                except (ValueError, OSError) as exc:
                    failed.append({"file": src.name, "reason": str(exc)})
                    continue
                moved.append((src, target))
                conn.execute("INSERT OR REPLACE INTO person_folder_moves VALUES (?,?,?,?,?, 'recorded')",
                             (row["id"], str(src), str(target), stat.st_size, stat.st_mtime_ns))
                update_media_location(conn, row["id"], target, body.library_id, root)
            conn.commit()
        except BaseException:
            for src, target in reversed(moved):
                if not src.exists():
                    os.rename(target, src)
            raise
    return {"moved": len(moved), "failed": failed}


@router.post("/api/person-folders/recover-history")
def recover_history(request: Request):
    """Recover only unambiguous paths from matching local SQLite snapshots."""
    _require_csrf(request)
    rows = db.all("""SELECT m.*,l.path root FROM media m JOIN libraries l ON m.library_id=l.id
                     LEFT JOIN person_folder_moves h ON h.media_id=m.id WHERE h.media_id IS NULL
                     AND m.deleted_at IS NULL AND m.content_hash IS NOT NULL AND m.content_hash!=''
                     AND substr(m.path,1,length(l.path)+8)=l.path||'/People/'""")
    wanted = {r["id"]: r for r in rows if Path(r["path"]).parent.parent == Path(r["root"]) / "People"
              and re.search(r" \([0-9]+\)$", Path(r["path"]).parent.name)}
    candidates = {}
    for backup in (config.data_dir / "backups").glob("*.sqlite"):
        if not wanted:
            break
        snap = sqlite3.connect(backup.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            for mid, path, name, size, mtime, fingerprint in snap.execute(
                    "SELECT id,path,name,size,mtime_ns,content_hash FROM media"):
                row = wanted.get(mid)
                if row and (name, size, mtime, fingerprint) == (
                        row["name"], row["size"], row["mtime_ns"], row["content_hash"]):
                    source = Path(path)
                    root = Path(row["root"])
                    if source.name == name and source.is_relative_to(root) and not source.is_relative_to(root / "People"):
                        candidates.setdefault(mid, set()).add(path)
        finally:
            snap.close()
    count = 0
    with db.connect() as conn:
        for mid, paths in candidates.items():
            if len(paths) == 1:
                row = wanted[mid]
                count += conn.execute("""INSERT OR IGNORE INTO person_folder_moves
                    SELECT id,?,path,size,mtime_ns,'backup' FROM media WHERE id=? AND path=? AND content_hash=?
                    AND size=? AND mtime_ns=?""", (next(iter(paths)), mid, row["path"], row["content_hash"],
                                                   row["size"], row["mtime_ns"])).rowcount
    return {"recovered": count, "unmatched": len(wanted) - count}


def undo_groups():
    grouped = {}
    for row in db.all("""SELECT h.*,l.path root FROM person_folder_moves h JOIN media m ON m.id=h.media_id
                         JOIN libraries l ON l.id=m.library_id WHERE m.path=h.dst AND m.deleted_at IS NULL
                         ORDER BY h.media_id"""):
        key = (str(Path(row["dst"]).parent), str(Path(row["src"]).parent), row["origin"])
        grouped.setdefault(key, []).append(row)
    return grouped


def undo_token(key, rows):
    return hashlib.sha256(json.dumps([key, [(r["media_id"], r["src"], r["dst"], r["mtime_ns"], r["size"])
                                           for r in rows]]).encode()).hexdigest()


@router.get("/api/person-folders/history")
def move_history():
    return {"items": [{"folder": key[0], "restore_to": key[1], "origin": key[2], "count": len(rows),
                       "token": undo_token(key, rows)} for key, rows in undo_groups().items()]}


class UndoGroup(BaseModel):
    token: str


@router.post("/api/person-folders/undo")
def undo_group(body: UndoGroup, request: Request):
    _require_csrf(request)
    selected = next((rows for key, rows in undo_groups().items() if undo_token(key, rows) == body.token), None)
    if not selected:
        raise HTTPException(409, "Move history changed. Refresh before restoring.")
    return _restore_rows(selected)


class UndoBatch(BaseModel):
    tokens: list[str]


@router.post("/api/person-folders/undo-batch")
def undo_batch(body: UndoBatch, request: Request):
    _require_csrf(request)
    requested = set(body.tokens)
    if not requested or len(requested) != len(body.tokens):
        raise HTTPException(400, "Select distinct restore groups.")
    selected = []
    for key, rows in undo_groups().items():
        token = undo_token(key, rows)
        if token in requested:
            selected.extend(rows)
            requested.remove(token)
    if requested:
        raise HTTPException(409, "Move history changed. Review the remaining files before restoring.")
    return _restore_rows(selected)


def _restore_rows(selected):
    restored = 0
    failed = []
    for row in selected:
        current, original = Path(row["dst"]), Path(row["src"])
        try:
            with db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                root = Path(row["root"]).resolve()
                if (not root.is_dir() or not any(root.is_relative_to(p.resolve()) for p in config.roots)
                        or not all(p.resolve() == p and p.is_relative_to(root) and not is_protected(p)
                                   for p in (original, current))):
                    raise ValueError("Library offline or path unavailable")
                membership = conn.execute("""SELECT m.library_id FROM media m JOIN person_folder_moves h ON m.id=h.media_id
                        WHERE m.id=? AND m.path=h.dst AND h.dst=? AND h.src=? AND m.deleted_at IS NULL""",
                        (row["media_id"], str(current), str(original))).fetchone()
                if not membership:
                    raise ValueError("File location changed")
                stat = current.stat()
                if not current.is_file() or (stat.st_size,stat.st_mtime_ns) != (row["size"],row["mtime_ns"]):
                    raise ValueError("File changed since move")
                if conn.execute("SELECT 1 FROM media WHERE path=?", (str(original),)).fetchone():
                    raise ValueError("Original location already indexed")
                if any(p.exists() for f in (current, original) for p in services().edits.sidecar_candidates(f)):
                    raise ValueError("Adjacent edit sidecar present")
                original.parent.mkdir(parents=True, exist_ok=True)
                with original.open("xb"):
                    pass
                try:
                    os.replace(current, original)
                except OSError:
                    original.unlink()
                    raise
                try:
                    update_media_location(conn, row["media_id"], original, membership["library_id"], root)
                    conn.execute("DELETE FROM person_folder_moves WHERE media_id=?", (row["media_id"],))
                    conn.commit()
                except BaseException:
                    if not current.exists():
                        os.rename(original, current)
                    raise
                restored += 1
        except (OSError, ValueError) as exc:
            failed.append({"file": current.name, "reason": str(exc)})
    return {"restored": restored, "failed": failed}
