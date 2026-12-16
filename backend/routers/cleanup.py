"""Cleanup API routes."""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request

from ..deps import cluster, db, services, store
from ..schemas import AutoIdentityBody, MergeConfidentBody, NonFaceBody, SeparateBody
from ..services.presenters import (
    _cleanup_counts,
    _media_row,
    _person_row,
    _require_csrf,
    _settings,
)
from ..services.soft_originals import _list_converted_backups, _list_soft_originals

router = APIRouter()

def _issue_media(where: str) -> list[dict]:
    return [_media_row(r) for r in db.all(
        f"SELECT * FROM media WHERE {where} AND deleted_at IS NULL ORDER BY id DESC LIMIT 50")]


def _possible_people() -> tuple[list[dict], dict]:
    """People that may be the same person (face comparison; takes seconds on a large library)."""
    possible: list[dict] = []
    diagnostics: dict = {}
    try:
        from ..merge_evidence import suggestions
        for pair in suggestions(db, store, cluster, _settings().get('matching_threshold', .48), diagnostics):
            possible.append({**pair, 'a': _person_row(pair['a']), 'b': _person_row(pair['b'])})
    except Exception:
        logging.getLogger(__name__).exception("Duplicate-people evidence scan failed")
    return possible, diagnostics


@router.get("/api/cleanup")
def get_cleanup():
    """Everything at once (kept for compatibility). The Cleanup page uses the per-tab endpoints below,
    so it opens without waiting for the slow face comparison and folder scans."""
    counts = _cleanup_counts()
    failed_media = _issue_media("status='failed'")
    missing_media = _issue_media("missing=1")
    possible, diagnostics = _possible_people()

    # Frontend "Duplicate candidates" count uses `duplicates` — show pair count there
    counts["duplicates"] = len(possible)

    soft_originals = _list_soft_originals()
    counts["soft_originals"] = len(soft_originals)
    converted_backups = _list_converted_backups()
    counts["converted_backups"] = len(converted_backups)

    return {
        **counts,
        "possible_people": possible,
        "duplicate_diagnostics": diagnostics,
        "failed_media": failed_media,
        "missing_media": missing_media,
        "soft_originals": soft_originals,
        "converted_backups": converted_backups,
        "embedding_errors": None,
    }


# ---- Per-tab endpoints: each Cleanup tab loads only what it shows. All read-only. ----
@router.get("/api/cleanup/summary")
def cleanup_summary():
    """Quick counts from the database only (no face comparison, no folder scan)."""
    return _cleanup_counts()


@router.get("/api/cleanup/files")
def cleanup_files(kind: Literal["failed", "missing"]):
    """Up to 50 failed or missing files, newest first."""
    return {"items": _issue_media("status='failed'" if kind == "failed" else "missing=1")}


@router.get("/api/cleanup/people")
def cleanup_people():
    """People that may be the same person, ranked by how alike their best faces are."""
    possible, diagnostics = _possible_people()
    return {"items": possible, "diagnostics": diagnostics}


@router.get("/api/cleanup/originals")
def cleanup_originals():
    """Originals kept beside converted videos (*.lfs_original), found by scanning the library folders."""
    return {"items": _list_soft_originals()}


@router.get("/api/cleanup/converted")
def cleanup_converted():
    """Playback copies and older conversion backups."""
    return {"items": _list_converted_backups()}


@router.get("/api/same-person")
def same_person_suggestions():
    """People that are probably one individual: shown on the People page to merge or keep apart."""
    from ..merge_evidence import suggestions
    diagnostics: dict = {}
    items = [{**pair, "a": _person_row(pair["a"]), "b": _person_row(pair["b"])}
             for pair in suggestions(db, store, cluster, _settings().get("matching_threshold", .48), diagnostics)]
    return {"items": items, "diagnostics": diagnostics}


@router.post("/api/cleanup/check")
def cleanup_check(request: Request):
    _require_csrf(request)
    rows = db.all("SELECT m.id, m.path, l.path AS root FROM media m LEFT JOIN libraries l ON l.id=m.library_id "
                  "WHERE m.deleted_at IS NULL")
    # An offline library says nothing about its files: they stay as they are until it is back.
    online = {root: services().libraries.probe(root)[0] for root in {r["root"] for r in rows if r["root"]}}
    rows = [r for r in rows if not r["root"] or online[r["root"]]]
    # Files on a network share are slow to check, so look first and write afterwards without holding the database.
    with ThreadPoolExecutor(max_workers=16) as pool:
        missing = list(pool.map(lambda r: 0 if Path(r["path"]).is_file() else 1, rows))
    with db.connect() as conn:
        conn.executemany("UPDATE media SET missing=? WHERE id=?", [(flag, r["id"]) for flag, r in zip(missing, rows)])
    cluster.invalidate()
    return {"checked": True, "missing_updated": sum(missing), "skipped_offline": sum(not ok for ok in online.values())}


@router.post("/api/cleanup/separate")
def cleanup_separate(body: SeparateBody, request: Request):
    _require_csrf(request)
    a, b = sorted((body.person_a, body.person_b))
    if a == b:
        raise HTTPException(400, "Cannot separate a person from itself")
    with db.connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO separate_people(person_a, person_b) VALUES (?,?)",
            (a, b),
        )
    cluster.invalidate()
    return {"ok": True}


def _nonface_candidates(min_detection: float, min_size: int, min_quality: float):
    """Faces that are almost certainly not faces (or too tiny/weak to identify).

    Never touches faces the user has confirmed, created manually, or that belong to a named person.
    """
    import json

    import numpy as np

    from ..engine import Engine

    rows = db.all(
        """SELECT f.id, f.person_id, f.review_state, f.manual, f.detection, f.quality, f.bbox, f.landmarks,
                  m.width, m.height
           FROM faces f JOIN media m ON m.id=f.media_id
           LEFT JOIN people p ON p.id=f.person_id
           WHERE f.deleted_at IS NULL AND m.deleted_at IS NULL
             AND f.review_state='unreviewed' AND f.manual=0
             AND TRIM(COALESCE(p.name,''))=''""")
    found = []
    for row in rows:
        reason = None
        try:
            bbox = json.loads(row["bbox"])
            if float(row["detection"]) < min_detection:
                reason = "low detection score"
            elif min(bbox[2:]) < min_size:
                reason = "too small"
            elif float(row["quality"] if row["quality"] is not None else .5) < min_quality:
                reason = "very low quality"
            elif row["landmarks"] and not Engine._valid_landmarks(
                    np.asarray(json.loads(row["landmarks"])), bbox, row["width"] or 1e9, row["height"] or 1e9):
                reason = "landmarks do not form a face"
        except (ValueError, TypeError, KeyError, IndexError):
            reason = "unreadable record"
        if reason:
            found.append({"id": row["id"], "person_id": row["person_id"], "reason": reason})
    return found


@router.post("/api/cleanup/nonfaces")
def cleanup_nonfaces(body: NonFaceBody, request: Request):
    """Dry-run by default. With apply=true, mark likely non-faces as rejected (reversible via Undo)."""
    _require_csrf(request)
    found = _nonface_candidates(body.min_detection, body.min_size, body.min_quality)
    reasons: dict[str, int] = {}
    for item in found:
        reasons[item["reason"]] = reasons.get(item["reason"], 0) + 1
    result = {"found": len(found), "reasons": reasons, "sample_face_ids": [i["id"] for i in found[:24]],
              "applied": False, "audit_id": None}
    if not body.apply or not found:
        return result
    lib = services().library
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        ids = [i["id"] for i in found]
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            conn.execute(f"UPDATE faces SET review_state='rejected' WHERE id IN ({','.join('?' * len(chunk))}) "
                         "AND review_state='unreviewed' AND manual=0", chunk)
        people = sorted({i["person_id"] for i in found if i["person_id"] is not None})
        cluster.refresh(conn, people)
        entry = lib._log(conn, "cleanup.nonfaces", f"Rejected {len(ids)} likely non-face detection(s)",
                         {"face_ids": ids, "people": people}, len(ids))
    cluster.invalidate()
    return {**result, "applied": True, "audit_id": entry}


@router.post("/api/cleanup/merge-confident")
def cleanup_merge_confident(body: MergeConfidentBody, request: Request):
    """Merge only 'high' confidence duplicate-people pairs. Dry-run by default; every merge is undoable."""
    _require_csrf(request)
    from ..merge_evidence import suggestions
    pairs = [p for p in suggestions(db, store, cluster, _settings().get("matching_threshold", .48))
             if p["confidence"] == "high"]
    plan, used = [], set()
    for pair in pairs:
        a, b = pair["a"], pair["b"]
        if a["id"] in used or b["id"] in used:
            continue
        # Never auto-merge named people into each other; keep the named / larger one as the target.
        if (a.get("name") or "").strip() and (b.get("name") or "").strip():
            continue
        target, source = (a, b) if ((a.get("name") or "").strip() or a["face_count"] >= b["face_count"]) else (b, a)
        plan.append({"source": source["id"], "target": target["id"], "scores": pair["scores"]})
        used.update((a["id"], b["id"]))
        if len(plan) >= body.limit:
            break
    if not body.apply:
        return {"would_merge": len(plan), "plan": plan, "applied": False}
    audit_ids = []
    for item in plan:
        audit_ids.append(services().library.merge_people(item["source"], item["target"])["audit_id"])
    return {"would_merge": len(plan), "plan": plan, "applied": True, "audit_ids": audit_ids}


@router.post("/api/cleanup/auto-identity")
def cleanup_auto_identity(body: AutoIdentityBody, request: Request):
    """Let the system decide which People are the same individual. Dry-run unless apply=true."""
    _require_csrf(request)
    from .. import auto_identity
    return auto_identity.run(services(), level=body.level, apply=body.apply)
