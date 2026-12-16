"""Unknown people discovery and the naming assistant (Phase B).

Reading is free; every change is one explicit request that is audited and undoable
(POST /api/audit/{id}/undo). Nothing here assigns a face to anyone on its own.
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ..deps import config, db, services
from ..services.presenters import _require_csrf

router = APIRouter()


class FacesBody(BaseModel):
    face_ids: list[int] = Field(min_length=1, max_length=5000)


class CreatePersonBody(FacesBody):
    name: Optional[str] = Field(default=None, max_length=200)


class AssignBody(FacesBody):
    person_id: int


class BulkBody(BaseModel):
    groups: list[list[int]] = Field(min_length=1, max_length=2000)


class NameBody(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    merge_ids: list[int] = Field(default_factory=list, max_length=50)
    acknowledge_conflicts: bool = False


def _discovery():
    from ..discovery import cached_discover
    with db.connect() as conn:
        return cached_discover(conn, config.data_dir / "embeddings.bin")


def _lib():
    return services().library


# -- unknown people -------------------------------------------------------------------------------------
@router.get("/api/unknown-people")
def unknown_people(section: str = "all", page: int = 1, limit: int = 30):
    """``is_this``: unknown faces that look like someone you have (asked first). ``groups``: recurring
    unknown people with their evidence and a confidence label. Read-only."""
    data = _discovery()
    page, limit = max(1, page), max(1, min(limit, 100))
    start = (page - 1) * limit
    out = {"stats": data["stats"], "settings": data["settings"]}
    if section in ("all", "is_this"):
        out["is_this"] = data["is_this"][start:start + limit] if section == "is_this" else data["is_this"][:limit]
        out["is_this_total"] = len(data["is_this"])
    if section in ("all", "groups"):
        out["groups"] = data["groups"][start:start + limit] if section == "groups" else data["groups"][:limit]
        out["groups_total"] = len(data["groups"])
    return out


@router.get("/api/unknown-people/bulk-preview")
def bulk_preview():
    """Exactly what "Create all clear groups" would do: only groups labelled clear (never uncertain or
    conflicting ones), with the number of groups and faces."""
    groups = [g for g in _discovery()["groups"] if g["confidence"] == "clear"]
    return {"groups": groups, "group_count": len(groups), "face_count": sum(g["faces"] for g in groups),
            "settings": _discovery()["settings"]}


@router.post("/api/unknown-people/create-person")
def create_person(body: CreatePersonBody, request: Request):
    """A new person from these unknown faces (the faces you kept ticked); undo removes the person."""
    _require_csrf(request)
    name = (body.name or "").strip() or None
    if name:
        taken = _lib().person_with_name(name)
        if taken:
            raise HTTPException(409, {"code": "name_taken", "message": f"“{name}” is already a person. Use “This is {name}” instead.",
                                      "person": {"id": taken["id"], "name": taken["name"], "face_id": taken["representative_face_id"]}})
    try:
        result = _lib().move_faces(body.face_ids, name=name, expect_unassigned=True,
                                   summary=f"Created {name or 'a new person'} from {len(body.face_ids)} unknown face(s)")
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return result


def _assign_conflicts(face_ids: list[int], person_id: int) -> list[dict]:
    """Faces that cannot be this person: rejected for them before, the photo is excluded for them, or
    they are already in that photo / that moment of the video."""
    ph = ",".join("?" * len(face_ids))
    out = []
    for row in db.all(f"""SELECT f.id, f.media_id,
            EXISTS (SELECT 1 FROM rejections r WHERE r.face_id=f.id AND r.person_id=?) rejected,
            EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id=f.media_id AND e.person_id=?) excluded,
            EXISTS (SELECT 1 FROM faces g WHERE g.media_id=f.media_id AND g.person_id=? AND g.deleted_at IS NULL
                      AND g.review_state!='rejected'
                      AND ((g.timestamp IS NULL AND f.timestamp IS NULL) OR ABS(g.timestamp - f.timestamp) < 0.005)) present
        FROM faces f WHERE f.id IN ({ph})""", (person_id, person_id, person_id, *face_ids)):
        reason = "rejected before" if row["rejected"] else "photo excluded for this person" if row["excluded"] \
            else "this person is already in that picture" if row["present"] else None
        if reason:
            out.append({"face_id": row["id"], "media_id": row["media_id"], "reason": reason})
    return out


@router.post("/api/unknown-people/assign")
def assign(body: AssignBody, request: Request):
    """"Is this <person>?" -> Yes. Refused (409, listing the faces) when any face cannot be them."""
    _require_csrf(request)
    if not db.one("SELECT 1 AS x FROM people WHERE id=?", (body.person_id,)):
        raise HTTPException(404, "Person not found")
    conflicts = _assign_conflicts(list(dict.fromkeys(body.face_ids)), body.person_id)
    if conflicts:
        raise HTTPException(409, {"code": "conflicts", "message": "Some of these faces cannot be this person; untick them.",
                                  "conflicts": conflicts})
    try:
        return _lib().move_faces(body.face_ids, target_id=body.person_id, expect_unassigned=True,
                                 summary=f"Confirmed {len(body.face_ids)} unknown face(s) as Person {body.person_id}")
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/api/unknown-people/not-person")
def not_person(body: AssignBody, request: Request):
    """"Is this <person>?" -> No. Remembered, so these faces are not suggested for them again."""
    _require_csrf(request)
    return _lib().not_this_person(body.face_ids, body.person_id)


@router.post("/api/unknown-people/dismiss")
def dismiss(body: FacesBody, request: Request):
    """"Not a recurring person": hide this group (undo shows it again)."""
    _require_csrf(request)
    return _lib().dismiss_unknown(body.face_ids)


@router.post("/api/unknown-people/create-all")
def create_all(body: BulkBody, request: Request):
    """Create the clear groups you kept in the preview. Every group is checked again: only groups
    that are still labelled clear, with exactly the same faces, are created; anything else is skipped."""
    _require_csrf(request)
    clear = {frozenset(g["face_ids"]) for g in _discovery()["groups"] if g["confidence"] == "clear"}
    chosen, refused = [], []
    for faces in body.groups:
        (chosen if frozenset(faces) in clear else refused).append(faces)
    if not chosen:
        raise HTTPException(409, "None of these groups is (still) a clear group; refresh the preview")
    result = _lib().create_people_from_groups(chosen)
    result["skipped"] += [{"face_ids": f[:20], "reason": "no longer a clear group"} for f in refused]
    return result


# -- naming assistant ------------------------------------------------------------------------------------
@router.get("/api/naming/queue")
def naming_queue(offset: int = 0, limit: int = 20):
    from ..naming import queue
    with db.connect() as conn:
        return queue(conn, offset=max(0, offset), limit=max(1, min(limit, 100)))


@router.post("/api/naming/{person_id}/name")
def name_person(person_id: int, body: NameBody, request: Request):
    """Name an unnamed person (never renames someone you named). ``merge_ids``: unnamed people on the
    same card you agree are the same person; they are merged in first. A name that already belongs to
    someone is refused (409 with that person), so the same person is not named twice."""
    _require_csrf(request)
    name = body.name.strip()
    lib = _lib()
    taken = lib.person_with_name(name, other_than=person_id)
    if taken:
        raise HTTPException(409, {"code": "name_taken", "message": f"“{taken['name']}” is already a person: merge instead.",
                                  "person": {"id": taken["id"], "name": taken["name"], "face_id": taken["representative_face_id"]}})
    me = db.one("SELECT name FROM people WHERE id=?", (person_id,))
    if not me:
        raise HTTPException(404, "Person not found")
    if (me["name"] or "").strip():
        raise HTTPException(409, f"This person is already named “{me['name']}”")
    audits = []
    for other in dict.fromkeys(body.merge_ids):
        if other == person_id:
            continue
        row = db.one("SELECT name FROM people WHERE id=?", (other,))
        if not row or (row["name"] or "").strip():
            raise HTTPException(409, "Only unnamed people can be merged in here")
        preview = lib.merge_preview(other, person_id)
        if preview["requires_acknowledgement"] and not body.acknowledge_conflicts:
            raise HTTPException(409, {"code": "conflicts", "message": "Check the merge first", "preview": preview})
        audits.append(lib.merge_people(other, person_id, acknowledged=preview["red_conflicts"] or None)["audit_id"])
    result = lib.rename_person(person_id, name, only_unnamed=True)
    audits.append(result["audit_id"])
    return {"person_id": person_id, "name": name, "audit_ids": [a for a in audits if a is not None]}


@router.post("/api/naming/{person_id}/skip")
def skip(person_id: int, request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        conn.execute("INSERT OR IGNORE INTO assistant_dismissals(kind, item_id) VALUES ('naming_skip', ?)", (person_id,))
    return {"ok": True}


@router.delete("/api/naming/{person_id}/skip")
def unskip(person_id: int, request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        conn.execute("DELETE FROM assistant_dismissals WHERE kind='naming_skip' AND item_id=?", (person_id,))
    return {"ok": True}


@router.delete("/api/naming/skips")
def unskip_all(request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        removed = conn.execute("DELETE FROM assistant_dismissals WHERE kind='naming_skip'").rowcount
    return {"ok": True, "restored": removed}
