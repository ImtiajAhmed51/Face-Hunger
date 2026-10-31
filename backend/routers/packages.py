"""Encrypted .fhpack packages: export, inspect, import."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from ..deps import services
from ..jobs.manager import PRIORITY, job_row
from ..ops.fhpack import PackageError, WrongPassphrase
from ..schemas import PackageImportBody
from ..services.presenters import _require_csrf

router = APIRouter()


@router.get("/api/packages")
def list_packages():
    s = services()
    jobs = s.db.all("SELECT * FROM jobs WHERE kind IN ('package_export','package_import') ORDER BY id DESC LIMIT 6")
    for row in jobs:
        row["payload"] = "{}"  # never echo scope details or secret tokens
    return {"items": s.packages.list(), "jobs": [job_row(r) for r in jobs]}


@router.post("/api/packages/import")
def import_package(body: PackageImportBody, request: Request):
    """Verify the whole package, then merge it. Conflicts: skip | keep_both (default) | overwrite."""
    _require_csrf(request)
    s = services()
    try:
        s.packages.inspect(s.packages.resolve(body.source), body.passphrase)  # fail fast on a wrong passphrase
    except WrongPassphrase as exc:
        raise HTTPException(403, str(exc)) from exc
    except PackageError as exc:
        raise HTTPException(400, str(exc)) from exc
    payload = {"source": body.source, "conflict": body.conflict, "secret": s.packages.hold(body.passphrase)}
    return job_row({**s.jobs.enqueue("package_import", payload, priority=PRIORITY["normal"]), "payload": "{}"})
