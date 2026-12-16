"""Jobs API routes."""

from __future__ import annotations

import asyncio
import json
import time
from typing import Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from ..deps import services, worker
from ..jobs.manager import job_row
from ..netlib import LibraryOffline
from ..schemas import IndexBody, JobBody
from ..services.libraries import on_battery
from ..services.presenters import _job_row, _require_csrf

router = APIRouter()

@router.post("/api/index")
def start_index(body: IndexBody, request: Request):
    _require_csrf(request)
    try:
        job = worker.start(body.library_id, force=body.force, retry_failed=body.retry_failed)
        return _job_row(job)
    except LibraryOffline as exc:
        raise HTTPException(409, str(exc)) from exc
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/api/index/status")
def index_status():
    return _job_row(worker.latest())


@router.post("/api/index/{job_id}/pause")
def pause_job(job_id: int, request: Request):
    _require_csrf(request)
    try:
        return _job_row(worker.control(job_id, "pause"))
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/api/index/{job_id}/resume")
def resume_job(job_id: int, request: Request):
    _require_csrf(request)
    try:
        svc = services()
        job = svc.jobs.get(job_id)
        if job and job["status"] == "paused" and job["library_id"] is not None:
            library = svc.db.one("SELECT * FROM libraries WHERE id=?", (job["library_id"],))
            if library and svc.libraries.options(library).get("pause_on_battery") and on_battery():
                raise HTTPException(409, "This library pauses scans on battery. Connect the charger or turn off Pause on battery in Library settings.")
            if library and library["paused"] and job["phase"] == "paused_in_library":
                svc.libraries.update(library["id"], paused=False)
                return _job_row(svc.jobs.get(job_id))
        return _job_row(worker.control(job_id, "resume"))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/api/index/{job_id}/cancel")
def cancel_job(job_id: int, request: Request):
    _require_csrf(request)
    try:
        return _job_row(worker.control(job_id, "cancel"))
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/api/index/reconcile")
def start_reconcile(request: Request):
    """Turned off. Global DBSCAN reconciliation merged people at the matching threshold, chained
    look-alikes together and wrote no audit record, so its merges could not be reviewed or undone.
    Person clean-up (groups, split, merge-matches) replaces it with audited, undoable steps."""
    _require_csrf(request)
    raise HTTPException(410, "Reconcile is turned off: it merged people without a record. "
                             "Use Check this person on a person's page instead.")


# ---------------------------------------------------------------------------
# Generic job queue (priority, pause/resume/cancel, SSE)
# ---------------------------------------------------------------------------

ENQUEUEABLE = {"embed_backfill", "find_people"}


@router.get("/api/jobs")
def list_jobs(status: Optional[str] = None, kind: Optional[str] = None, limit: int = 50):
    return {"items": [job_row(r) for r in services().jobs.list(status=status, kind=kind, limit=limit)],
            "watcher": services().watcher.status()}


@router.post("/api/jobs")
def create_job(body: JobBody, request: Request):
    _require_csrf(request)
    if body.kind not in ENQUEUEABLE:
        raise HTTPException(400, f"kind must be one of {sorted(ENQUEUEABLE)}")
    payload = dict(body.payload or {})
    job = services().jobs.enqueue(body.kind, payload, priority=body.priority,
                                  dedupe_key=body.kind)
    return job_row(job)


@router.get("/api/jobs/events")
async def job_events(request: Request, max_seconds: float = Query(0, ge=0, le=3600)):
    """Server-sent events: one ``job`` event per changed job (incl. legacy scans), ~4/s max."""
    jobs = services().jobs

    async def stream():
        sent: dict[int, str] = {}
        started = time.monotonic()
        last_beat = started
        yield "retry: 2000\n\n"
        while True:
            if await request.is_disconnected():
                return
            rows = await asyncio.to_thread(
                jobs.db.all,
                "SELECT * FROM jobs WHERE status IN ('queued','running','paused') OR id IN "
                "(SELECT id FROM jobs ORDER BY id DESC LIMIT 20)")
            for row in rows:
                data = json.dumps(job_row(row))
                if sent.get(row["id"]) != data:
                    sent[row["id"]] = data
                    yield f"event: job\nid: {row['id']}\ndata: {data}\n\n"
            now = time.monotonic()
            if now - last_beat > 15:
                last_beat = now
                yield ": keep-alive\n\n"
            if max_seconds and now - started >= max_seconds:
                return
            await asyncio.sleep(0.25)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@router.get("/api/jobs/{job_id}")
def get_job(job_id: int):
    row = services().jobs.get(job_id)
    if not row:
        raise HTTPException(404, "Job not found")
    return job_row(row)
