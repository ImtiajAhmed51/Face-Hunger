"""People API routes."""

from __future__ import annotations

import shutil
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ..deps import cluster, config, db, services, store
from ..schemas import MergeBody, MoveMediaBody, NameBody
from ..services.presenters import _face_row, _now, _page, _person_row, _require_csrf, _review_threshold
from .person_folders import router as folder_router

router = APIRouter()
router.include_router(folder_router)

@router.get("/api/people")
def list_people(
    q: str = "",
    page: int = 1,
    limit: int = 48,
    sort: str = "faces",
):
    """sort: faces (default) | photos | videos | name"""
    page = max(1, page)
    limit = max(1, min(limit, 200))
    offset = (page - 1) * limit
    sort_key = (sort or "faces").strip().lower()
    # Subqueries count distinct media of each kind that still have active faces for the person.
    photo_order = """(
        SELECT COUNT(DISTINCT m.id) FROM faces f
        JOIN media m ON m.id = f.media_id
        WHERE f.person_id = people.id AND f.deleted_at IS NULL AND f.review_state != 'rejected'
          AND m.deleted_at IS NULL AND m.missing = 0 AND m.kind = 'photo'
    ) DESC"""
    video_order = """(
        SELECT COUNT(DISTINCT m.id) FROM faces f
        JOIN media m ON m.id = f.media_id
        WHERE f.person_id = people.id AND f.deleted_at IS NULL AND f.review_state != 'rejected'
          AND m.deleted_at IS NULL AND m.missing = 0 AND m.kind = 'video'
    ) DESC"""
    if sort_key == "photos":
        order_sql = f"{photo_order}, people.face_count DESC, people.id"
    elif sort_key == "videos":
        order_sql = f"{video_order}, people.face_count DESC, people.id"
    elif sort_key == "name":
        order_sql = "COALESCE(people.name, '') COLLATE NOCASE ASC, people.id"
    else:
        # faces (default)
        order_sql = "people.face_count DESC, people.id"

    params: list[Any] = []
    base_where = "people.face_count > 0"
    if q.strip():
        like = f"%{q.strip()}%"
        base_where += " AND (people.name LIKE ? OR CAST(people.id AS TEXT) LIKE ?)"
        params.extend([like, like])

    total = int((db.one(
        f"SELECT COUNT(*) AS c FROM people WHERE {base_where}",
        tuple(params),
    ) or {}).get("c") or 0)
    rows = db.all(
        f"""SELECT people.* FROM people WHERE {base_where}
            ORDER BY {order_sql}
            LIMIT ? OFFSET ?""",
        (*params, limit, offset),
    )
    return _page([_person_row(r) for r in rows], total, page, limit)


@router.get("/api/people/{person_id}")
def get_person(person_id: int):
    row = db.one("SELECT * FROM people WHERE id=?", (person_id,))
    if not row:
        raise HTTPException(404, "Person not found")
    return _person_row(row)


@router.get("/api/people/{person_id}/faces")
def person_faces(person_id: int, page: int = 1, limit: int = 60, deleted: bool = False):
    """Bounded face pages, including every video track, without per-media requests."""
    if not db.one("SELECT id FROM people WHERE id=?", (person_id,)):
        raise HTTPException(404, "Person not found")
    page, limit = max(1, page), max(1, min(limit, 120))
    where = "f.person_id=? AND f.deleted_at IS " + ("NOT NULL" if deleted else "NULL AND m.deleted_at IS NULL")
    total = db.one(f"SELECT COUNT(*) c FROM faces f JOIN media m ON m.id=f.media_id WHERE {where}", (person_id,))["c"]
    rows = db.all(
        f"""SELECT f.*, p.name AS _person_name,
            EXISTS(SELECT 1 FROM exclusions e WHERE e.person_id=f.person_id AND e.media_id=f.media_id) AS _excluded
            FROM faces f JOIN media m ON m.id=f.media_id LEFT JOIN people p ON p.id=f.person_id
            WHERE {where} ORDER BY COALESCE(m.captured_at,m.indexed_at) DESC, m.id DESC, f.timestamp, f.id
            LIMIT ? OFFSET ?""", (person_id, limit, (page - 1) * limit))
    threshold = _review_threshold()
    return _page([_face_row(row, threshold) for row in rows], total, page, limit)


@router.get("/api/clusters")
def list_clusters(q: str = "", page: int = 1, limit: int = 36, samples: int = 12):
    """People as visual clusters: each item includes sample face ids for thumbnails."""
    page = max(1, page)
    limit = max(1, min(limit, 100))
    samples = max(1, min(samples, 24))
    offset = (page - 1) * limit
    base_where = "face_count > 0"
    params: list[Any] = []
    if q.strip():
        like = f"%{q.strip()}%"
        base_where += " AND (name LIKE ? OR CAST(id AS TEXT) LIKE ?)"
        params.extend([like, like])
    total = int((db.one(f"SELECT COUNT(*) AS c FROM people WHERE {base_where}", tuple(params)) or {}).get("c") or 0)
    people = db.all(
        f"""SELECT * FROM people WHERE {base_where}
            ORDER BY face_count DESC, id
            LIMIT ? OFFSET ?""",
        (*params, limit, offset),
    )
    items = []
    for row in people:
        person = _person_row(row)
        face_rows = db.all(
            """SELECT f.id FROM faces f
               JOIN media m ON m.id = f.media_id
               WHERE f.person_id = ? AND f.deleted_at IS NULL AND f.review_state != 'rejected'
                 AND m.deleted_at IS NULL AND m.missing = 0
               ORDER BY CASE f.review_state WHEN 'confirmed' THEN 0 ELSE 1 END,
                        f.quality DESC, f.detection DESC, f.id
               LIMIT ?""",
            (row["id"], samples),
        )
        person["sample_face_ids"] = [r["id"] for r in face_rows]
        items.append(person)
    return _page(items, total, page, limit)


@router.patch("/api/people/{person_id}")
def rename_person(person_id: int, body: NameBody, request: Request):
    _require_csrf(request)
    row = db.one("SELECT * FROM people WHERE id=?", (person_id,))
    if not row:
        raise HTTPException(404, "Person not found")
    # Audited: a rename can be undone (POST /api/audit/{audit_id}/undo).
    result = services().library.rename_person(person_id, body.name)
    return {**_person_row(db.one("SELECT * FROM people WHERE id=?", (person_id,))), "audit_id": result["audit_id"]}



@router.post("/api/people/{person_id}/merge")
def merge_person(person_id: int, body: MergeBody, request: Request):
    _require_csrf(request)
    if person_id == body.target_id:
        raise HTTPException(400, "Cannot merge a person into itself")
    acknowledged = _check_conflicts(person_id, body.target_id, body.acknowledge_conflicts)
    try:
        result = services().library.merge_people(person_id, body.target_id, acknowledged=acknowledged)
    except KeyError as exc:
        raise HTTPException(404, "Person not found") from exc
    return {**_person_row(db.one("SELECT * FROM people WHERE id=?", (body.target_id,))), "audit_id": result["audit_id"]}


def _check_conflicts(source_id: int, target_id: int, acknowledged: bool) -> list[str] | None:
    """A merge with a red conflict (same picture, kept apart, different names) needs the explicit
    confirmation; it is then recorded in the audit entry. Returns the confirmed conflict codes."""
    if not db.one("SELECT 1 AS x FROM people WHERE id=?", (source_id,)) or not db.one("SELECT 1 AS x FROM people WHERE id=?", (target_id,)):
        raise HTTPException(404, "Person not found")
    with db.connect() as conn:
        red = [c for c in services().library.merge_conflicts(conn, source_id, target_id) if c["level"] == "red"]
    if red and not acknowledged:
        raise HTTPException(409, {"code": "conflicts", "message": "This merge needs your explicit confirmation.",
                                  "conflicts": red, "source_id": source_id, "target_id": target_id})
    return [c["code"] for c in red] or None


@router.delete("/api/people/{person_id}")
def soft_delete_person(person_id: int, request: Request):
    _require_csrf(request)
    row = db.one("SELECT * FROM people WHERE id=?", (person_id,))
    if not row:
        raise HTTPException(404, "Person not found")
    now = _now()
    with db.connect() as conn:
        conn.execute(
            "UPDATE faces SET deleted_at=? WHERE person_id=? AND deleted_at IS NULL",
            (now, person_id),
        )
        cluster.refresh(conn, [person_id])
    cluster.invalidate()
    return {"ok": True}


@router.post("/api/people/{person_id}/restore")
def restore_person(person_id: int, request: Request):
    _require_csrf(request)
    row = db.one("SELECT * FROM people WHERE id=?", (person_id,))
    if not row:
        raise HTTPException(404, "Person not found")
    with db.connect() as conn:
        conn.execute("UPDATE faces SET deleted_at=NULL WHERE person_id=?", (person_id,))
        cluster.refresh(conn, [person_id])
    cluster.invalidate()
    return _person_row(db.one("SELECT * FROM people WHERE id=?", (person_id,)))


@router.post("/api/people/{person_id}/move-media")
def move_person_media(person_id: int, body: MoveMediaBody, request: Request):
    """Physically move original media files for a person to a user folder,
    then remove those media (and their faces) from the index/DB.
    Clustering for any remaining faces of this person is left intact.
    """
    _require_csrf(request)
    person = db.one("SELECT * FROM people WHERE id=?", (person_id,))
    if not person:
        raise HTTPException(404, "Person not found")

    dest_root = Path(body.destination).expanduser().resolve()
    # Safety: destination must be under an allowed root
    allowed = config.roots
    if not any(dest_root == r or dest_root.is_relative_to(r) for r in allowed):
        raise HTTPException(
            400,
            f"Destination must be under one of the allowed roots: {[str(r) for r in allowed]}",
        )
    dest_root.mkdir(parents=True, exist_ok=True)

    if body.media_ids:
        media_rows = db.all(
            f"""SELECT DISTINCT m.* FROM media m
                JOIN faces f ON f.media_id = m.id
                WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected' AND m.deleted_at IS NULL
                  AND m.missing=0 AND m.id IN ({','.join('?' * len(body.media_ids))})""",
            (person_id, *body.media_ids),
        )
    else:
        media_rows = db.all(
            """SELECT DISTINCT m.* FROM media m
               JOIN faces f ON f.media_id = m.id
               WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected' AND m.deleted_at IS NULL AND m.missing=0""",
            (person_id,),
        )

    if not media_rows:
        return {"moved": 0, "failed": [], "destination": str(dest_root)}

    moved = 0
    failed: list[dict] = []
    moved_ids: list[int] = []

    for row in media_rows:
        src = Path(row["path"])
        if not src.is_file():
            failed.append({"id": row["id"], "path": row["path"], "error": "File not found"})
            continue
        # Keep basename; if collision, add numeric suffix
        target = dest_root / src.name
        if target.exists():
            stem, suffix = src.stem, src.suffix
            n = 1
            while target.exists():
                target = dest_root / f"{stem}_{n}{suffix}"
                n += 1
        try:
            shutil.move(str(src), str(target))
            moved += 1
            moved_ids.append(row["id"])
        except OSError as exc:
            failed.append({"id": row["id"], "path": row["path"], "error": str(exc)})

    # Hard-remove moved media from index (faces cascade). Person clustering
    # for any remaining faces is preserved; face_count is refreshed below.
    if moved_ids:
        # The moved files are no longer in this library: forget them with their faces, refresh the
        # people they touched (this person included) and drop thumbnails.
        from ..media_removal import forget_media
        forget_media(db, cluster, config.data_dir, moved_ids)

    return {
        "moved": moved,
        "failed": failed,
        "destination": str(dest_root),
        "removed_from_index": len(moved_ids),
    }


# ---------------------------------------------------------------------------------------------------
# Person clean-up: find other people inside one person, split them out, and review what was merged in.

GROUP_DISTANCE = 0.55        # average-linkage cut: faces whose mean similarity stays above 0.45 form a group
GROUP_SAMPLE = 12
BEST_FLOOR = 0.45            # below this a group has no good home anywhere
BEST_TIE = 0.05              # candidates this close count as a tie: the person with more faces wins


# "Check this person" asks for groups, matches and merges of the same person together; each needs
# all of that person's face vectors (and matches their main look). Both are kept briefly, keyed by
# the exact faces they came from, so a change to the person (or a face) always recomputes.
_PERSON_CACHE: "OrderedDict[tuple, Any]" = OrderedDict()
_PERSON_CACHE_SIZE = 6
_PERSON_CACHE_LOCK = threading.Lock()


def _cached(key: tuple, build):
    with _PERSON_CACHE_LOCK:
        if key in _PERSON_CACHE:
            _PERSON_CACHE.move_to_end(key)
            return _PERSON_CACHE[key]
    value = build()
    with _PERSON_CACHE_LOCK:
        _PERSON_CACHE[key] = value
        while len(_PERSON_CACHE) > _PERSON_CACHE_SIZE:
            _PERSON_CACHE.popitem(last=False)
    return value


def _person_rows(person_id: int):
    from ..clustering import ACTIVE
    rows = db.all(f"""SELECT f.id, f.review_state, f.quality, f.embedding_offset, f.embedding_sha FROM faces f
        JOIN media m ON m.id=f.media_id WHERE f.person_id=? AND {ACTIVE} ORDER BY f.quality DESC, f.id""", (person_id,))
    signature = hash(tuple((r["id"], r["embedding_offset"], r["review_state"], r["quality"]) for r in rows))
    return rows, (str(config.data_dir), person_id, signature)


def _groups_of(person_id: int, limit: int):
    """Look-alike groups (labels) of the person's best ``limit`` faces; shared by the groups and
    matches endpoints, which ask for the same grouping."""
    rows, key = _person_rows(person_id)

    def build():
        from sklearn.cluster import AgglomerativeClustering
        _, X = _person_vectors(person_id)
        X = X[:limit]
        labels = AgglomerativeClustering(n_clusters=None, metric="precomputed", linkage="average",
                                         distance_threshold=GROUP_DISTANCE).fit_predict(1.0 - X @ X.T)
        labels.flags.writeable = False
        return labels
    return _cached(("groups", limit, *key), build)


def _person_vectors(person_id: int):
    rows, key = _person_rows(person_id)

    def build():
        vectors, ok = store.read_many([r["embedding_offset"] for r in rows], [r["embedding_sha"] for r in rows])
        vectors = vectors[ok]
        vectors.flags.writeable = False          # shared through the cache: nobody may change it
        return [r for r, good in zip(rows, ok) if good], vectors
    return _cached(("vectors", *key), build)


@router.get("/api/people/{person_id}/groups")
def person_groups(person_id: int, limit: int = 3000):
    """The faces of one person split into look-alike groups, largest first.

    A clean person is one big group. A second sizeable group that looks little like the first is
    usually someone else who got in (through a merge or a confirmation); it can be split out whole.
    Faces that fit no group are pooled as "loose" when they look unlike the main group.
    For every other group, the closest other person is suggested (by centroid)."""
    import numpy as np
    if not db.one("SELECT 1 FROM people WHERE id=?", (person_id,)):
        raise HTTPException(404, "Person not found")
    rows, X = _person_vectors(person_id)
    rows, X = rows[:limit], X[:limit]
    if len(rows) < 3:
        return {"person_id": person_id, "faces": len(rows), "groups": []}
    kept = services().library.kept_faces(person_id)
    labels = _groups_of(person_id, limit)
    sizes = np.bincount(labels)
    order = [int(g) for g in np.argsort(-sizes)]
    main = order[0]
    unit = lambda v: v / max(1e-9, float(np.linalg.norm(v)))  # noqa: E731
    main_centroid = unit(X[labels == main].mean(0))
    people = db.all("SELECT id, name, centroid, face_count FROM people WHERE face_count>0 AND centroid IS NOT NULL AND id!=?", (person_id,))
    others = np.stack([np.frombuffer(p["centroid"], dtype="<f4") for p in people]).astype(np.float32) if people else None
    if others is not None:
        others /= np.maximum(1e-9, np.linalg.norm(others, axis=1, keepdims=True))

    def describe(index: np.ndarray, kind: str) -> dict:
        centroid = unit(X[index].mean(0))
        sub = X[index]
        inner = float((sub @ sub.T)[np.triu_indices(len(index), 1)].mean()) if len(index) > 1 else 1.0
        item = {"kind": kind, "count": int(len(index)),
                "confirmed": int(sum(rows[i]["review_state"] == "confirmed" for i in index)),
                "face_ids": [int(rows[i]["id"]) for i in index],
                "sample": [int(rows[i]["id"]) for i in index[:GROUP_SAMPLE]],
                "inner": round(inner, 3), "to_main": round(float(centroid @ main_centroid), 3), "suggest": None}
        if kind != "main" and others is not None:
            scores = others @ centroid
            best = int(np.argmax(scores))
            item["suggest"] = {"person_id": int(people[best]["id"]),
                               "name": people[best]["name"] or f"Person {people[best]['id']}",
                               "similarity": round(float(scores[best]), 3), "face_count": int(people[best]["face_count"])}
        return item

    main_count = int((labels == main).sum())
    this = db.one("SELECT name FROM people WHERE id=?", (person_id,))
    this_name = (this["name"] if this else None) or f"Person {person_id}"

    def best_home(item: dict, centroid: np.ndarray) -> None:
        """Where the group belongs: this person's main group or the closest other people. The highest
        similarity wins; near-ties go to the person with more faces (the better established identity)."""
        options = [{"person_id": person_id, "name": this_name, "similarity": item["to_main"], "face_count": main_count, "here": True}]
        if others is not None:
            scores = others @ centroid
            for index in np.argsort(-scores)[:3]:
                options.append({"person_id": int(people[index]["id"]), "name": people[index]["name"] or f"Person {people[index]['id']}",
                                "similarity": round(float(scores[index]), 3), "face_count": int(people[index]["face_count"]), "here": False})
        good = [o for o in options if o["similarity"] >= BEST_FLOOR]
        item["candidates"] = sorted(options, key=lambda o: -o["similarity"])
        if not good:
            item["best"] = None
            return
        top = max(o["similarity"] for o in good)
        tied = [o for o in good if o["similarity"] >= top - BEST_TIE]
        item["best"] = max(tied, key=lambda o: (o["face_count"], o["similarity"]))
        # Moving faces away from a person they match about as well is a guess: flag it, and keep it out
        # of "move every group" so it is only done by hand.
        item["close_call"] = len(tied) > 1 and any(o["here"] for o in tied)

    groups = [describe(np.flatnonzero(labels == main), "main")]
    loose = []
    for g in order[1:]:
        # Faces the user already said belong here are not offered again.
        index = np.array([i for i in np.flatnonzero(labels == g) if int(rows[i]["id"]) not in kept], dtype=int)
        if len(index) >= 3:
            item = describe(index, "group")
            best_home(item, unit(X[index].mean(0)))
            groups.append(item)
        else:
            loose.extend(index.tolist())
    loose = [i for i in loose if float(X[i] @ main_centroid) < 0.35 and int(rows[i]["id"]) not in kept]
    if loose:
        item = describe(np.array(loose), "loose")
        best_home(item, unit(X[np.array(loose)].mean(0)))
        groups.append(item)
    return {"person_id": person_id, "faces": len(rows), "groups": groups}


class SplitGroupBody(BaseModel):
    face_ids: list[int]
    target_id: int | None = None
    name: str | None = None


@router.post("/api/people/{person_id}/split-group")
def split_group(person_id: int, body: SplitGroupBody, request: Request):
    """Move a group of this person's faces to another person, or into a new one.

    A new person is also marked as "not the same" as this one, so automatic identity clean-up does
    not merge them back. Undo restores the faces (and removes an empty new person)."""
    _require_csrf(request)
    if not body.face_ids:
        raise HTTPException(400, "face_ids required")
    if body.target_id == person_id:
        raise HTTPException(400, "Choose another person")
    try:
        result = services().library.move_faces(body.face_ids, target_id=body.target_id, name=body.name,
                                               expect_person=person_id)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    if body.target_id is None:
        a, b = sorted((person_id, int(result["person_id"])))
        with db.connect() as conn:
            conn.execute("INSERT OR IGNORE INTO separate_people(person_a, person_b) VALUES (?,?)", (a, b))
    cluster.invalidate()
    return result


@router.get("/api/people/{person_id}/merges")
def person_merges(person_id: int, limit: int = 50):
    """People merged into this one (newest first): who did it, when, and how alike the moved faces are
    to the rest of this person now. Each can be undone with POST /api/audit/{audit_id}/undo."""
    import json

    import numpy as np
    if not db.one("SELECT 1 FROM people WHERE id=?", (person_id,)):
        raise HTTPException(404, "Person not found")
    rows, X = _person_vectors(person_id)
    by_face = {int(r["id"]): i for i, r in enumerate(rows)}
    out = []
    for entry in db.all("SELECT id, at, request_id, undo, undone_at FROM audit_log WHERE action='people.merge' "
                        "AND undone_at IS NULL AND CAST(json_extract(undo, '$.target_id') AS INTEGER)=? "
                        "ORDER BY id DESC LIMIT 2000", (person_id,)):
        data = json.loads(entry["undo"])
        moved = [int(f["id"] if isinstance(f, dict) else f) for f in data.get("faces", [])]
        inside = [by_face[f] for f in moved if f in by_face]
        mask = np.ones(len(rows), dtype=bool)
        mask[inside] = False
        rest = np.flatnonzero(mask)
        similarity = None
        if inside and len(rest):
            a, b = X[inside].mean(0), X[rest].mean(0)
            similarity = round(float(a @ b / max(1e-9, np.linalg.norm(a) * np.linalg.norm(b))), 3)
        source = data.get("source") or {}
        out.append({"audit_id": entry["id"], "at": entry["at"],
                    "by": "auto" if entry["request_id"] in (None, "-") else "you",
                    "source_id": source.get("id"), "source_name": source.get("name"),
                    "faces": len(moved), "still_here": len(inside),
                    "sample": moved[:6], "similarity": similarity})
        if len(out) >= limit:
            break
    return {"items": out}


# ---------------------------------------------------------------------------------------------------
# The same person, split across several people: find them, and merge them all into the largest one.

MATCH_FLOOR = 0.20           # listed from here, for you to look at (only clear ones start ticked)
MATCH_TOP_FACES = 3          # a person's score: their closest few faces, not only their average face
MATCH_TIE = 0.05             # mutual: this person must be (about) the other's best match too


def _main_centroid(person_id: int):
    """Centre of the person's main look-alike group (its largest group), so stray faces inside a
    person do not pull the comparison towards someone else."""
    rows, key = _person_rows(person_id)
    return _cached(("main", *key), lambda: _main_centroid_of(person_id))


def _main_centroid_of(person_id: int):
    import numpy as np
    rows, X = _person_vectors(person_id)
    if not len(rows):
        return None, 0
    if len(rows) >= 3:
        labels = _groups_of(person_id, 3000)
        main = int(np.argmax(np.bincount(labels)))
        X = X[:3000][labels == main]
    centre = X.mean(0)
    return centre / max(1e-9, float(np.linalg.norm(centre))), len(rows)


def _closest_faces_score(person_id: int, centre):
    """For every other person: how close their closest few faces are to ``centre`` (mean of the top
    MATCH_TOP_FACES). An average face blends many looks, so a person can match well face to face
    while their average does not; this finds those."""
    import numpy as np
    rows = db.all("""SELECT f.person_id, f.embedding_offset FROM faces f JOIN media m ON m.id=f.media_id
        WHERE f.person_id IS NOT NULL AND f.person_id!=? AND f.deleted_at IS NULL AND f.review_state!='rejected'
          AND m.deleted_at IS NULL AND m.missing=0""", (person_id,))
    if not rows:
        return {}
    path = Path(config.data_dir) / "embeddings.bin"
    records = path.stat().st_size // 2048
    mapped = np.memmap(str(path), dtype="<f4", mode="r", shape=(records, 512))
    pids = np.fromiter((r["person_id"] for r in rows), dtype=np.int64, count=len(rows))
    offsets = np.fromiter((r["embedding_offset"] // 2048 for r in rows), dtype=np.int64, count=len(rows))
    keep = offsets < records
    pids, offsets = pids[keep], offsets[keep]
    sims = np.empty(len(offsets), dtype=np.float32)
    for start in range(0, len(offsets), 20000):
        block = np.asarray(mapped[offsets[start:start + 20000]], dtype=np.float32)
        block /= np.maximum(1e-9, np.linalg.norm(block, axis=1, keepdims=True))
        sims[start:start + len(block)] = block @ centre
    order = np.lexsort((-sims, pids))
    pids, sims = pids[order], sims[order]
    uniq, first = np.unique(pids, return_index=True)
    bounds = list(first) + [len(pids)]
    return {int(uniq[k]): float(sims[bounds[k]:min(bounds[k + 1], bounds[k] + MATCH_TOP_FACES)].mean())
            for k in range(len(uniq))}


@router.get("/api/people/{person_id}/matches")
def person_matches(person_id: int, limit: int = 80):
    """Other people who look like this person's main face, best first, down to 20%, for you to check
    and merge. ``mutual`` says this person is also about the closest for them (the safest ones).
    Never people kept apart on purpose: marked "not the same", or with a different name."""
    import numpy as np
    me = db.one("SELECT id, name, face_count FROM people WHERE id=?", (person_id,))
    if not me:
        raise HTTPException(404, "Person not found")
    centre, _ = _main_centroid(person_id)
    if centre is None:
        return {"items": []}
    people = db.all("SELECT id, name, centroid, face_count, representative_face_id FROM people "
                    "WHERE face_count>0 AND centroid IS NOT NULL")
    ids = np.array([p["id"] for p in people])
    matrix = np.stack([np.frombuffer(p["centroid"], dtype="<f4") for p in people]).astype(np.float32)
    matrix /= np.maximum(1e-9, np.linalg.norm(matrix, axis=1, keepdims=True))
    scores = matrix @ centre
    # A person counts as close if their average face or their closest few faces are close.
    closest = _closest_faces_score(person_id, centre)
    if closest:
        scores = np.maximum(scores, np.array([closest.get(int(i), -1.0) for i in ids], dtype=np.float32))
    apart = {r["person_b"] if r["person_a"] == person_id else r["person_a"] for r in
             db.all("SELECT person_a, person_b FROM separate_people WHERE person_a=? OR person_b=?", (person_id, person_id))}
    my_name = (me["name"] or "").strip().lower()
    mine = int(np.flatnonzero(ids == person_id)[0]) if person_id in ids else None
    items = []
    for index in np.argsort(-scores):
        score = float(scores[index])
        if score < MATCH_FLOOR or len(items) >= limit:
            break
        other = people[index]
        if other["id"] == person_id or other["id"] in apart:
            continue
        name = (other["name"] or "").strip().lower()
        if my_name and name and name != my_name:
            continue
        # Mutual: for the other person, this one is (about) the closest of all people.
        theirs = matrix @ matrix[index]
        theirs[index] = -1
        mine_score = float(theirs[mine]) if mine is not None else score
        mutual = mine_score >= float(theirs.max()) - MATCH_TIE
        faces = [r["id"] for r in db.all("SELECT id FROM faces WHERE person_id=? AND deleted_at IS NULL "
                                         "ORDER BY quality DESC LIMIT 6", (other["id"],))]
        items.append({"person_id": int(other["id"]), "name": other["name"] or f"Person {other['id']}",
                      "face_count": int(other["face_count"]), "similarity": round(score, 3), "sample": faces,
                      "mutual": bool(mutual)})
    return {"me": {"person_id": person_id, "face_count": int(me["face_count"])}, "items": items}


class MergeMatchesBody(BaseModel):
    person_ids: list[int]
    acknowledge_conflicts: bool = False


@router.post("/api/people/{person_id}/merge-matches")
def merge_matches(person_id: int, body: MergeMatchesBody, request: Request):
    """Merge this person and the chosen look-alikes into one: whichever of them has the most faces
    keeps its id (and name), the others are merged into it. One audited, undoable step per person."""
    _require_csrf(request)
    chosen = [int(p) for p in dict.fromkeys(body.person_ids) if int(p) != person_id]
    if not chosen:
        raise HTTPException(400, "Choose at least one person")
    everyone = [person_id, *chosen]
    rows = db.all(f"SELECT id, name, face_count FROM people WHERE id IN ({','.join('?' * len(everyone))})", tuple(everyone))
    if len(rows) != len(everyone):
        raise HTTPException(404, "A person no longer exists; refresh and try again")
    names = {(r["name"] or "").strip().lower() for r in rows} - {""}
    if len(names) > 1 and not body.acknowledge_conflicts:
        raise HTTPException(409, "These people have different names; rename or merge them by hand")
    # The largest keeps its id; a named one wins a tie so the name stays.
    target = max(rows, key=lambda r: (int(r["face_count"]), bool((r["name"] or "").strip()), -int(r["id"])))["id"]
    confirmed = {source: _check_conflicts(source, target, body.acknowledge_conflicts) for source in everyone if source != target}
    audits = []
    for source in everyone:
        if source == target:
            continue
        try:
            result = services().library.merge_people(source, target, acknowledged=confirmed[source])
        except KeyError:
            continue
        audits.append({"person_id": source, "audit_id": result["audit_id"]})
    cluster.invalidate()
    return {"target_id": int(target), "merged": audits}


class KeepGroupBody(BaseModel):
    face_ids: list[int]


@router.post("/api/people/{person_id}/keep-group")
def keep_group(person_id: int, body: KeepGroupBody, request: Request):
    """"Belongs here": remember that these faces are this person (the clean-up check stops offering
    them as someone else) and confirm the unreviewed ones. Undo with POST /api/audit/{audit_id}/undo."""
    _require_csrf(request)
    if not body.face_ids:
        raise HTTPException(400, "face_ids required")
    try:
        return services().library.keep_faces(person_id, body.face_ids)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


CHECK_SAME = 0.60      # "Looks like the same person" (as in Check this person)
CHECK_MAYBE = 0.45     # "Might be the same person"
CHECK_SPREAD = 0.30    # faces this varied (mean distance from the average face) may hold someone else


@router.get("/api/people-check")
def people_check():
    """Every person with what "Check this person" would find, from the people's average faces (fast,
    one pass): the closest other person, how many look like the same person or might, whether the
    closest is mutual, how varied the faces are (someone else inside?), and how many were merged in.
    The full check for one person is /api/people/{id}/matches, /groups and /merges."""
    import json

    import numpy as np

    from ..services.presenters import _display_name
    people = db.all("SELECT id, name, centroid, face_count, representative_face_id, variance FROM people "
                    "WHERE face_count>0 AND centroid IS NOT NULL ORDER BY face_count DESC")
    if not people:
        return {"items": []}
    ids = [p["id"] for p in people]
    M = np.stack([np.frombuffer(p["centroid"], dtype="<f4") for p in people]).astype(np.float32)
    M /= np.maximum(1e-9, np.linalg.norm(M, axis=1, keepdims=True))
    S = M @ M.T
    np.fill_diagonal(S, -1.0)
    pos = {pid: i for i, pid in enumerate(ids)}
    for r in db.all("SELECT person_a, person_b FROM separate_people"):
        a, b = pos.get(r["person_a"]), pos.get(r["person_b"])
        if a is not None and b is not None:
            S[a, b] = S[b, a] = -1.0
    names = [(p["name"] or "").strip().lower() for p in people]
    named = np.array([bool(n) for n in names])
    for i, n in enumerate(names):     # two different names are two people on purpose
        if n:
            S[i, named & (np.array(names) != n)] = -1.0
    best = S.argmax(1)
    merged: dict[int, int] = {}
    for entry in db.all("SELECT undo FROM audit_log WHERE action='people.merge' AND undone_at IS NULL"):
        try:
            target = int(json.loads(entry["undo"]).get("target_id") or 0)
        except (ValueError, TypeError):
            continue
        merged[target] = merged.get(target, 0) + 1
    items = []
    for i, p in enumerate(people):
        j = int(best[i])
        sim = float(S[i, j])
        top = None
        if sim >= MATCH_FLOOR:
            other = people[j]
            top = {"person_id": other["id"], "name": _display_name(other["name"], other["id"]),
                   "face_id": other["representative_face_id"], "face_count": other["face_count"],
                   "similarity": round(sim, 3), "mutual": bool(S[j, i] >= float(S[j].max()) - MATCH_TIE)}
        same = int((S[i] >= CHECK_SAME).sum())
        maybe = int(((S[i] >= CHECK_MAYBE) & (S[i] < CHECK_SAME)).sum())
        spread = float(p["variance"] or 0.0)
        items.append({"id": p["id"], "name": _display_name(p["name"], p["id"]), "named": bool(names[i]),
                      "face_id": p["representative_face_id"], "face_count": p["face_count"],
                      "top": top, "same": same, "maybe": maybe, "spread": round(spread, 3),
                      "mixed": spread >= CHECK_SPREAD, "merged_in": merged.get(p["id"], 0),
                      "needs_check": same > 0 or spread >= CHECK_SPREAD})
    return {"items": items, "same_threshold": CHECK_SAME, "maybe_threshold": CHECK_MAYBE}
