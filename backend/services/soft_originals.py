"""Discovery and restore helpers for soft-kept pre-conversion originals."""

from __future__ import annotations

import os
import re
from pathlib import Path

from fastapi import HTTPException

from ..deps import config, db
from ..netlib import is_protected
from ..scanner import VIDEO


def _resolve_soft_original(media_id: int, original_path: str | None = None) -> tuple[dict, Path]:
    """Return (media row, path to *.lfs_original on disk)."""
    row = db.one("SELECT * FROM media WHERE id=?", (media_id,))
    if not row:
        raise HTTPException(404, "Media not found")
    recorded = row.get("original_path")
    if not recorded or (original_path and original_path != recorded):
        raise HTTPException(404, "No recorded pre-conversion original for this video")
    if not row.get("path") or row["kind"] != "video":
        raise HTTPException(404, "No recorded pre-conversion original for this video")
    path = Path(recorded)
    current = Path(row["path"])
    restored = _restored_path_from_soft(path)
    try:
        canonical = path.resolve(strict=True)
        if (canonical != path or path.parent != current.parent or restored.suffix.lower() not in VIDEO
                or not any(path.is_relative_to(root) for root in config.roots)
                or is_protected(path) or not path.is_file()):
            raise HTTPException(409, "The recorded original is outside its expected library location")
    except OSError as exc:
        raise HTTPException(404, "The recorded original is unavailable") from exc
    return row, path


def _restored_path_from_soft(soft: Path) -> Path:
    """Map ``file.ext.lfs_original`` or ``file.ext.{id}.lfs_original`` → ``file.ext``."""
    name = soft.name
    if not name.endswith(".lfs_original"):
        raise HTTPException(400, "Not a soft-kept original")
    base = name[: -len(".lfs_original")]
    # Strip optional .{{media_id}} inserted by video_compat
    parts = base.rsplit(".", 1)
    if len(parts) == 2 and parts[1].isdigit():
        # e.g. movie.wmv.42 → movie.wmv  OR  movie.mp4.42 → movie.mp4
        base = parts[0]
    return soft.with_name(base)


def _list_soft_originals() -> list[dict]:
    """All recoverable pre-conversion originals (*.lfs_original)."""
    items: list[dict] = []
    seen: set[str] = set()

    rows = db.all(
        """SELECT id, name, path, original_path, size, kind
           FROM media WHERE original_path IS NOT NULL AND deleted_at IS NULL"""
    )
    for row in rows:
        try:
            _, op = _resolve_soft_original(row["id"])
        except HTTPException:
            continue
        key = str(op.resolve())
        if key in seen:
            continue
        seen.add(key)
        try:
            st = op.stat()
            size = int(st.st_size)
        except OSError:
            size = 0
        items.append({
            "media_id": row["id"],
            "media_name": row.get("name"),
            "converted_path": row.get("path"),
            "original_path": str(op),
            "original_name": op.name,
            "size": size,
            "kind": row.get("kind") or "video",
        })

    items.sort(key=lambda x: -int(x.get("size") or 0))
    return items


def _list_converted_backups() -> list[dict]:
    """Discover *.lfs_converted backups left after restoring soft originals."""
    items: list[dict] = []
    seen: set[str] = set()
    # Walk parents of known media paths (videos + any path that might have backups)
    parents: set[str] = set()
    looked: set[str] = set()
    for row in db.all(
        "SELECT id, name, path, kind FROM media WHERE deleted_at IS NULL AND path IS NOT NULL"
    ):
        # One check per folder, not per file; folders on read-only network libraries are skipped.
        folder = os.path.dirname(row["path"])
        if folder in looked:
            continue
        looked.add(folder)
        if is_protected(folder):
            continue
        try:
            if os.path.isdir(folder):
                parents.add(os.path.realpath(folder))
        except OSError:
            continue
    for parent_s in parents:
        parent = Path(parent_s)
        try:
            for cand in parent.iterdir():
                if not cand.is_file():
                    continue
                match = re.fullmatch(r"(.+)\.lfs_converted(?:\.[1-9][0-9]*)?", cand.name)
                if not match or Path(match[1]).suffix.lower() not in VIDEO or cand.is_symlink():
                    continue
                key = str(cand.resolve())
                if key in seen:
                    continue
                seen.add(key)
                size = int(cand.stat().st_size)
                # The suffix identifies potential backups but does not prove provenance.
                items.append({
                    "path": str(cand),
                    "name": cand.name,
                    "size": size,
                    "media_id": None,
                    "media_name": None,
                    "kind": "unverified_backup",
                })
        except OSError:
            continue
    cache_root = Path(config.data_dir) / "video_cache"
    media = {int(row["id"]): row for row in db.all("SELECT id,name,path FROM media")}
    # Normalize lexically: resolving every source would touch remote libraries.
    indexed = {os.path.abspath(row["path"]) for row in media.values() if row.get("path")}
    if cache_root.is_dir():
        for cached in cache_root.glob("*.mp4"):
            match = re.fullmatch(r"(\d+)-[0-9a-f]{24}\.mp4", cached.name)
            if not match or cached.is_symlink() or not cached.is_file():
                continue
            if os.path.abspath(cached) in indexed:
                continue
            row = media.get(int(match[1]))
            try:
                size = cached.stat().st_size
            except OSError:
                continue
            items.append({"path": str(cached), "name": cached.name,
                "size": size, "media_id": int(match[1]) if row else None,
                "media_name": row.get("name") if row else None, "kind": "playback_cache"})
    items.sort(key=lambda x: -int(x.get("size") or 0))
    return items

