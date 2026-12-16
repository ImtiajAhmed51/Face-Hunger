"""Explicit on-device training dataset jobs; existing generic export stays removed."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from pathlib import Path
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from ..deps import services
from ..jobs.manager import PRIORITY, job_row
from ..media_http import media_response
from ..services.face_dataset import (
    DATASET_PRESETS,
    MERGE_JOURNAL,
    connect,
    create_snapshot,
    crop_path,
    folder_name,
    normalize_options,
    recover_folder_merge,
    selection_summary,
    write_manifest,
)
from ..services.presenters import _require_csrf
from .fs import is_local_client

router = APIRouter()
_CREATE_LOCK = threading.Lock()


class DatasetOptions(BaseModel):
    confirmed_only: Optional[bool] = None
    min_quality: Optional[float] = Field(default=None, ge=0, le=1)
    min_face_px: Optional[int] = Field(default=None, ge=0, le=1000)
    one_per_track: Optional[bool] = None
    min_per_person: Optional[int] = Field(default=None, ge=1, le=10000)
    max_per_person: Optional[int] = Field(default=None, ge=0, le=1_000_000)


class DatasetBody(DatasetOptions):
    destination: str = Field(default="", max_length=4096)
    # Labels can still change while a scan runs; each face is re-checked before it is written, so this is allowed on request.
    while_scanning: bool = False


# Where a dataset goes when no folder is chosen, and the only place another device may write to.
DEFAULT_DESTINATION = Path.home() / "Pictures" / "Face Hunger datasets"


def _job_info(row):
    if not row:
        return None
    job = job_row(row)
    root = (json.loads(row["payload"] or "{}") or {}).get("root")
    job["folder_exists"] = bool(root) and (Path(root) / ".face-hunger.sqlite").is_file()
    if job["status"] == "queued":
        # The job runner does one thing at a time; say what the dataset is waiting for.
        job["waiting_for"] = [{"id": r["id"], "kind": r["kind"]} for r in services().db.all(
            "SELECT id, kind FROM jobs WHERE status='running' AND kind!='face_dataset' ORDER BY id")]
    return job


def readiness(options=None):
    db = services().db
    counts = db.one("""SELECT COUNT(*) total, COALESCE(SUM(f.person_id IS NULL),0) unassigned
        FROM faces f JOIN media m ON m.id=f.media_id
        WHERE f.deleted_at IS NULL AND m.deleted_at IS NULL AND m.missing=0 AND f.review_state!='rejected'""")
    opts = normalize_options(options)
    totals, excluded = selection_summary(db, opts)
    blockers = db.all("""SELECT id,kind,status FROM jobs
        WHERE kind IN ('index','auto_identity') AND status IN ('queued','running') ORDER BY id""")
    return {**counts, **totals, "blockers": blockers, "options": opts, "excluded": excluded}


def require_stable_labels(options=None, while_scanning=False):
    state = readiness(options)
    if state["blockers"] and not while_scanning:
        raise HTTPException(
            409,
            "Finish indexing/reconciliation and automatic identity consolidation before creating a training dataset. Person labels are still changing.",
        )
    if not state["eligible"]:
        raise HTTPException(409, "No assigned faces are available. Unassigned faces need person labels before training.")
    if not state["selected"]:
        raise HTTPException(409, "No faces match these filters. Loosen them, or confirm more faces in Face review.")


@router.get("/api/face-dataset")
def dataset_status(request: Request, options: Annotated[DatasetOptions, Query()]):
    rows = services().jobs.list(kind="face_dataset", limit=1)
    return {"job": _job_info(rows[0]) if rows else None, "summary": readiness(options.model_dump()),
            "local": is_local_client(request), "default_destination": str(DEFAULT_DESTINATION), "presets": DATASET_PRESETS}


@router.post("/api/face-dataset")
def create_dataset(body: DatasetBody, request: Request):
    _require_csrf(request)
    destination = body.destination.strip()
    if not is_local_client(request):
        # Another device cannot see this Mac's folders, so it may only use the standard dataset folder.
        if destination and Path(destination).expanduser() != DEFAULT_DESTINATION:
            raise HTTPException(403, f"From another device the dataset is saved in {DEFAULT_DESTINATION} on the Mac. "
                                     "Open Face Hunger on the Mac to choose a different folder.")
        destination = ""
    if not destination:
        DEFAULT_DESTINATION.mkdir(parents=True, exist_ok=True)
        destination = str(DEFAULT_DESTINATION)
    with _CREATE_LOCK:
        options = body.model_dump(exclude={"destination", "while_scanning"})
        require_stable_labels(options, body.while_scanning)
        active = services().db.one("SELECT id FROM jobs WHERE kind='face_dataset' AND status IN ('queued','running','paused')")
        if active:
            raise HTTPException(409, "A dataset is already being built. Finish or cancel it first.")
        try:
            root = create_snapshot(services(), destination, options)
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc)) from exc
        row = services().jobs.enqueue(
            "face_dataset", {"root": str(root)}, priority=PRIORITY["normal"], dedupe_key=f"face_dataset:{root.name}"
        )
    return job_row(row)


@router.post("/api/face-dataset/{job_id}/{action}")
def control_dataset(job_id: int, action: Literal["pause", "resume", "cancel", "retry"], request: Request):
    _require_csrf(request)
    with _CREATE_LOCK:
        job = services().jobs.get(job_id)
        if not job or job["kind"] != "face_dataset":
            raise HTTPException(404, "Dataset job not found")
        if action != "retry":
            return job_row(services().jobs.control(job_id, action))
        if job["status"] not in ("failed", "cancelled", "completed", "interrupted"):
            raise HTTPException(409, "Pause/resume the active job instead.")
        if services().db.one("SELECT id FROM jobs WHERE kind='face_dataset' AND status IN ('queued','running','paused')"):
            raise HTTPException(409, "Another dataset is active.")
        payload = json.loads(job["payload"])
        try:
            with connect(payload["root"]) as conn:
                conn.execute("UPDATE samples SET status='pending',reason=NULL,output=NULL WHERE status='failed'")
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise HTTPException(409, "The dataset folder was moved or deleted. Create a new dataset.") from exc
        return job_row(
            services().jobs.enqueue("face_dataset", payload, priority=PRIORITY["normal"], dedupe_key=f"face_dataset:{job_id}")
        )


# -- browsing a dataset in the app -------------------------------------------------------------------
def _dataset_root(job_id: int) -> Path:
    job = services().jobs.get(job_id)
    if not job or job["kind"] != "face_dataset":
        raise HTTPException(404, "Dataset job not found")
    root = Path(json.loads(job["payload"] or "{}").get("root") or "")
    if not root.name.startswith("face-dataset-") or not (root / ".face-hunger.sqlite").is_file():
        raise HTTPException(404, "This dataset folder was moved or deleted.")
    return root


@router.get("/api/face-dataset/{job_id}/people")
def dataset_people(job_id: int):
    """One row per person folder that already has saved crops, largest first."""
    root = _dataset_root(job_id)
    with connect(root) as conn:
        rows = conn.execute("""SELECT person_id, person_name, COUNT(*) AS count, MIN(face_id) AS cover
            FROM samples WHERE status='done' GROUP BY person_id ORDER BY count DESC, person_id""").fetchall()
    return {"root": str(root), "items": [{"person_id": r["person_id"], "name": r["person_name"], "count": r["count"],
                                          "cover": r["cover"], "folder": folder_name(r["person_id"], r["person_name"])}
                                         for r in rows]}


@router.get("/api/face-dataset/{job_id}/faces")
def dataset_faces(job_id: int, person_id: int, page: int = Query(1, ge=1), limit: int = Query(120, ge=1, le=500)):
    root = _dataset_root(job_id)
    with connect(root) as conn:
        total = conn.execute("SELECT COUNT(*) FROM samples WHERE status='done' AND person_id=?", (person_id,)).fetchone()[0]
        rows = conn.execute("""SELECT face_id, media_id, kind, stamp, quality, review_state FROM samples
            WHERE status='done' AND person_id=? ORDER BY quality DESC, face_id LIMIT ? OFFSET ?""",
                            (person_id, limit, (page - 1) * limit)).fetchall()
    return {"total": total, "page": page, "limit": limit, "items": [dict(r) for r in rows]}


@router.get("/api/face-dataset/{job_id}/image/{face_id}")
def dataset_image(job_id: int, face_id: int):
    """A saved 112 x 112 crop. Only files the dataset itself recorded are served, never other paths."""
    root = _dataset_root(job_id).resolve()
    with connect(root) as conn:
        row = conn.execute("SELECT output FROM samples WHERE face_id=? AND status='done'", (face_id,)).fetchone()
    path = (root / row["output"]).resolve() if row and row["output"] else None
    if not path or not path.is_relative_to(root) or path.suffix != ".jpg" or not path.is_file():
        raise HTTPException(404, "Crop not found")
    return media_response(path)


# -- one person, several folders -----------------------------------------------------------------------
class MergeFoldersBody(BaseModel):
    target_person_id: int
    source_person_ids: list[int] = Field(min_length=1, max_length=200)
    # Also merge them under People, so the library and the next dataset agree.
    merge_people: bool = False


@router.get("/api/face-dataset/{job_id}/similar")
def dataset_similar(job_id: int, limit: int = Query(40, ge=1, le=200), min_similarity: float = Query(0.5, ge=0, le=1)):
    """Folder pairs whose people look alike (cosine of their face centroids), most alike first."""
    import numpy as np

    root = _dataset_root(job_id)
    with connect(root) as conn:
        counts = dict(conn.execute("SELECT person_id, COUNT(*) FROM samples WHERE status='done' GROUP BY person_id").fetchall())
    if len(counts) < 2:
        return {"items": []}
    db = services().db
    rows = db.all(f"SELECT id, name, centroid FROM people WHERE centroid IS NOT NULL AND id IN ({','.join('?' * len(counts))})",
                  tuple(counts))
    separated = {(r["person_a"], r["person_b"]) for r in db.all("SELECT person_a, person_b FROM separate_people")}
    ids = [r["id"] for r in rows]
    if len(ids) < 2:
        return {"items": []}
    vectors = np.stack([np.frombuffer(r["centroid"], dtype=np.float32) for r in rows])
    vectors = vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-9)
    sims = vectors @ vectors.T
    i, j = np.triu_indices(len(ids), k=1)
    order = np.argsort(-sims[i, j])
    names = {r["id"]: r["name"] for r in rows}
    items = []
    for k in order:
        a, b, s = ids[i[k]], ids[j[k]], float(sims[i[k], j[k]])
        if s < min_similarity or len(items) >= limit:
            break
        if (min(a, b), max(a, b)) in separated:
            continue
        items.append({"a": {"person_id": a, "name": names[a], "count": counts[a], "folder": folder_name(a, names[a])},
                      "b": {"person_id": b, "name": names[b], "count": counts[b], "folder": folder_name(b, names[b])},
                      "similarity": round(s, 3)})
    return {"items": items}


@router.post("/api/face-dataset/{job_id}/folders/merge")
def dataset_merge(job_id: int, body: MergeFoldersBody, request: Request):
    """Move the crops of several folders into one person's folder; nothing outside the dataset is touched
    unless merge_people asks for the same merge under People."""
    _require_csrf(request)
    sources = sorted({pid for pid in body.source_person_ids if pid != body.target_person_id})
    if not sources:
        raise HTTPException(400, "Choose at least one other folder to merge.")
    with _CREATE_LOCK:
        job = services().jobs.get(job_id)
        if job and job["status"] in ("queued", "running", "paused"):
            raise HTTPException(409, "Wait until the dataset has finished, then merge folders.")
        root = _dataset_root(job_id).resolve()
        target_name = services().db.one("SELECT name FROM people WHERE id=?", (body.target_person_id,))
        with connect(root) as conn:
            present = {r[0] for r in conn.execute("SELECT DISTINCT person_id FROM samples").fetchall()}
            if body.target_person_id not in present or not set(sources) <= present:
                raise HTTPException(404, "Those folders are not in this dataset.")
            name = target_name["name"] if target_name else conn.execute(
                "SELECT person_name FROM samples WHERE person_id=? LIMIT 1", (body.target_person_id,)).fetchone()[0]
            folder = folder_name(body.target_person_id, name)
            marks = ",".join("?" * len(sources))
            conn.execute("BEGIN IMMEDIATE")
            moves = []
            # Include the retained person's crops in preflight; a renamed person may also
            # need their old folder consolidated into the current target folder.
            rows = conn.execute(f"SELECT face_id,output FROM samples WHERE person_id IN ({marks},?) AND status='done'",
                                (*sources, body.target_person_id))
            try:
                for row in rows:
                    fid = row["face_id"]
                    old = crop_path(root, row["output"], fid)
                    dest = crop_path(root, f"{folder}/{old.name}", fid)
                    if not old.is_file() or old.stat().st_size == 0:
                        raise ValueError(f"Missing training crop for face {fid}. Restore the crop or create a fresh dataset.")
                    if old != dest:
                        if dest.exists():
                            raise ValueError(f"Destination already contains the crop for face {fid}.")
                        moves.append((fid, row["output"], str(dest.relative_to(root))))
            except (OSError, ValueError) as exc:
                raise HTTPException(409, str(exc)) from exc

            journal = root / MERGE_JOURNAL
            temp = journal.with_suffix(".tmp")
            temp.write_text(json.dumps(moves))
            os.replace(temp, journal)
            moved = len(moves)
            try:
                (root / folder).mkdir(exist_ok=True)
                for fid, old_output, new_output in moves:
                    os.replace(root / old_output, root / new_output)
                    conn.execute("UPDATE samples SET output=? WHERE face_id=?", (new_output, fid))
                conn.execute(f"UPDATE samples SET person_id=?, person_name=? WHERE person_id IN ({marks},?)",
                             (body.target_person_id, name, *sources, body.target_person_id))
                history = conn.execute("SELECT value FROM metadata WHERE key='merges'").fetchone()
                merges = json.loads(history[0]) if history else []
                merges.append({"target": body.target_person_id, "sources": sources, "moved": moved})
                conn.execute("INSERT OR REPLACE INTO metadata VALUES ('merges', ?)", (json.dumps(merges),))
                write_manifest(root, conn)
                conn.commit()
            except Exception as exc:
                conn.rollback()
                recover_folder_merge(root, conn)
                if isinstance(exc, OSError):
                    raise HTTPException(409, "Folder merge interrupted. Check the dataset disk and retry.") from exc
                raise
            journal.unlink(missing_ok=True)
            for old_folder in {Path(old).parent for _, old, _ in moves}:
                try:
                    (root / old_folder).rmdir()
                except OSError:
                    pass  # retain folders that contain other files
    merged_people, people_error = [], None
    if body.merge_people:
        for pid in sources:
            try:
                result = services().library.merge_people(pid, body.target_person_id)
                merged_people.append({"person_id": pid, "audit_id": result.get("audit_id")})
            except KeyError:
                continue  # already merged or deleted under People
            except Exception as exc:  # the folders are already merged; report the People step on its own
                people_error = f"The folders were merged, but merging under People failed: {exc}"
                break
    return {"target": {"person_id": body.target_person_id, "folder": folder}, "moved": moved,
            "merged_people": merged_people, "people_error": people_error}


# -- removing unwanted faces -------------------------------------------------------------------------------
class RemoveFacesBody(BaseModel):
    face_ids: list[int] = Field(default_factory=list, max_length=100_000)
    person_ids: list[int] = Field(default_factory=list, max_length=1000)  # whole folders
    # Also mark them "not this person" in Face review, so they never come back.
    reject_in_library: bool = False


@router.post("/api/face-dataset/{job_id}/faces/remove")
def dataset_remove(job_id: int, body: RemoveFacesBody, request: Request):
    """Delete chosen crops (generated files only, never originals) and keep them out of a retry."""
    _require_csrf(request)
    if not body.face_ids and not body.person_ids:
        raise HTTPException(400, "Choose faces or folders to remove.")
    with _CREATE_LOCK:
        job = services().jobs.get(job_id)
        if job and job["status"] in ("queued", "running", "paused"):
            raise HTTPException(409, "Wait until the dataset has finished, then remove faces.")
        root = _dataset_root(job_id).resolve()
        with connect(root) as conn:
            rows = []
            if body.face_ids:
                ids = list(dict.fromkeys(body.face_ids))
                for start in range(0, len(ids), 900):
                    chunk = ids[start:start + 900]
                    rows += conn.execute(f"SELECT face_id, person_id, output, status FROM samples WHERE face_id IN "
                                         f"({','.join('?' * len(chunk))})", chunk).fetchall()
            if body.person_ids:
                pids = list(dict.fromkeys(body.person_ids))
                rows += conn.execute(f"SELECT face_id, person_id, output, status FROM samples WHERE person_id IN "
                                     f"({','.join('?' * len(pids))})", pids).fetchall()
            rows = list({r["face_id"]: r for r in rows if r["status"] != "removed"}.values())
            removed, folders = 0, set()
            for row in rows:
                if row["output"]:
                    path = (root / row["output"]).resolve()
                    if path.is_relative_to(root) and path.suffix == ".jpg" and path.is_file():
                        path.unlink()
                        removed += 1
                    folders.add(path.parent)
            conn.executemany("UPDATE samples SET status='removed', output=NULL, reason='removed_by_user' WHERE face_id=?",
                             [(r["face_id"],) for r in rows])
            for folder in folders:  # an emptied person folder goes too; one holding other files stays
                if folder != root and folder.is_relative_to(root):
                    try:
                        folder.rmdir()
                    except OSError:
                        pass
            write_manifest(root, conn)
    rejected, reject_error = 0, None
    if body.reject_in_library and rows:
        from .faces import _review_faces
        db = services().db
        ids = [r["face_id"] for r in rows]
        live = [r["id"] for start in range(0, len(ids), 900)
                for r in db.all(f"SELECT id FROM faces WHERE deleted_at IS NULL AND id IN ({','.join('?' * len(ids[start:start + 900]))})",
                                tuple(ids[start:start + 900]))]
        try:
            for start in range(0, len(live), 500):
                _review_faces(live[start:start + 500], "no", audited=True)
                rejected += len(live[start:start + 500])
        except Exception as exc:  # the crops are already gone; report the review step on its own
            reject_error = f"The faces were removed from the dataset, but marking them in Face review failed: {exc}"
    return {"removed": removed, "rejected": rejected, "reject_error": reject_error}
