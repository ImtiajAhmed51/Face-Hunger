"""Faces API routes."""

from __future__ import annotations

import io
import json
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..deps import cluster, config, db, services, store
from ..media_processing import load_image, write_thumbnail
from ..schemas import BulkReviewBody, ConfirmBody, MoveFacesBody, ReviewBody
from ..services.presenters import _now, _require_csrf
from ..services.thumbnails import _placeholder_face_jpeg, _serve_face_thumb_file, new_face_crop, recorded_face_crop

router = APIRouter()

@router.post("/api/faces/move")
def move_faces(body: MoveFacesBody, request: Request):
    _require_csrf(request)
    if not body.face_ids:
        raise HTTPException(400, "face_ids required")
    try:
        result = services().library.move_faces(body.face_ids, target_id=body.target_id, name=body.name)
    except KeyError as exc:
        raise HTTPException(404, str(exc)) from exc
    return {"person_id": result["person_id"], "audit_id": result["audit_id"]}


# How alike another face of the same person in the same media must be to share a decision.
GROUP_YES_SIMILARITY = 0.55   # "yes, that's them" also confirms clearly matching repeats
GROUP_NO_SIMILARITY = 0.70    # "no" spreads only to near-identical faces: a wrong match rarely repeats exactly
GROUP_TRACK_FLOOR = 0.35      # a face in the same video track still has to look at least a little alike


def _unit(face):
    import numpy as np
    try:
        vector = store.read(face["embedding_offset"], face["embedding_sha"])
    except (ValueError, OSError, KeyError, TypeError):
        return None
    norm = float(np.linalg.norm(vector))
    return vector / norm if norm else None


def _with_group(face_ids: list[int], decision: str) -> list[int]:
    """The chosen faces plus the same person's unreviewed repeats in the same photo or video."""
    import numpy as np
    if decision not in ("yes", "no"):
        return face_ids
    threshold = GROUP_YES_SIMILARITY if decision == "yes" else GROUP_NO_SIMILARITY
    result = dict.fromkeys(face_ids)
    for face_id in face_ids:
        face = db.one("SELECT * FROM faces WHERE id=?", (face_id,))
        if not face or not face["person_id"]:
            continue
        others = db.all("""SELECT id, track_id, embedding_offset, embedding_sha FROM faces
            WHERE media_id=? AND person_id=? AND id!=? AND deleted_at IS NULL AND review_state='unreviewed'""",
                        (face["media_id"], face["person_id"], face_id))
        if not others:
            continue
        base = _unit(face)
        for other in others:
            vector = _unit(other) if base is not None else None
            similarity = float(np.dot(base, vector)) if vector is not None else None
            same_track = face["track_id"] is not None and other["track_id"] == face["track_id"]
            # One continuous appearance in a video shares the decision, unless the tracker plainly
            # jumped to someone else (a track can switch people when two cross paths).
            if same_track and (similarity is None or similarity >= GROUP_TRACK_FLOOR):
                result[other["id"]] = None
            elif similarity is not None and similarity >= threshold:
                result[other["id"]] = None
    return list(result)


@router.post("/api/faces/review")
def review_faces(body: BulkReviewBody, request: Request):
    _require_csrf(request)
    ids = list(dict.fromkeys(body.face_ids))
    if body.group:
        ids = _with_group(ids, body.decision.lower())
    return {**_review_faces(ids, body.decision, audited=True), "count": len(ids)}


@router.post("/api/faces/{face_id}/review")
def review_face(face_id: int, body: ReviewBody, request: Request):
    _require_csrf(request)
    if body.group:
        ids = _with_group([face_id], body.decision.lower())
        return {**_review_faces(ids, body.decision, audited=True), "count": len(ids)}
    return _review_faces([face_id], body.decision)


def _repeat_candidates() -> list[int]:
    """Unreviewed faces of a person in a photo or video where that person is already confirmed,
    and that match a confirmed face there (same video track, or similar enough)."""
    import numpy as np
    rows = db.all("""SELECT f.id, f.media_id, f.person_id, f.track_id, f.review_state, f.embedding_offset, f.embedding_sha
        FROM faces f WHERE f.deleted_at IS NULL AND f.person_id IS NOT NULL AND f.review_state IN ('unreviewed','confirmed')
          AND EXISTS (SELECT 1 FROM faces g WHERE g.media_id=f.media_id AND g.person_id=f.person_id
                      AND g.review_state='confirmed' AND g.deleted_at IS NULL)
          AND EXISTS (SELECT 1 FROM faces h WHERE h.media_id=f.media_id AND h.person_id=f.person_id
                      AND h.review_state='unreviewed' AND h.deleted_at IS NULL)""")
    groups: dict = {}
    for row in rows:
        groups.setdefault((row["media_id"], row["person_id"]), []).append(row)
    picked = []
    for faces in groups.values():
        confirmed = [f for f in faces if f["review_state"] == "confirmed"]
        tracks = {f["track_id"] for f in confirmed if f["track_id"] is not None}
        vectors = [v for v in (_unit(f) for f in confirmed) if v is not None]
        matrix = np.stack(vectors) if vectors else None
        for face in faces:
            if face["review_state"] != "unreviewed":
                continue
            if face["track_id"] is not None and face["track_id"] in tracks:
                picked.append(face["id"])
                continue
            vector = _unit(face) if matrix is not None else None
            if vector is not None and float((matrix @ vector).max()) >= GROUP_YES_SIMILARITY:
                picked.append(face["id"])
    return picked


@router.get("/api/review/repeats")
def review_repeats():
    """How many queued faces just repeat a person you already confirmed in the same photo or video."""
    return {"count": len(_repeat_candidates())}


@router.post("/api/review/repeats")
def confirm_repeats(request: Request):
    _require_csrf(request)
    audits, confirmed = [], 0
    # Each round can reveal new repeats (a newly confirmed face vouches for its own video shot).
    for _ in range(6):
        ids = _repeat_candidates()
        if not ids:
            break
        for start in range(0, len(ids), 500):
            result = _review_faces(ids[start:start + 500], "yes", audited=True)
            if result.get("audit_id") is not None:
                audits.append(result["audit_id"])
        confirmed += len(ids)
    return {"confirmed": confirmed, "audit_ids": audits}


def _review_faces(face_ids: list[int], decision: str, *, audited: bool = False):
    """One atomic transaction and one representative refresh per affected person."""
    decision = decision.lower()
    if decision not in ("yes", "no", "reset"):
        raise HTTPException(400, "decision must be 'yes', 'no' or 'reset'")
    target = {"yes": "confirmed", "no": "rejected", "reset": "unreviewed"}[decision]
    placeholders = ",".join("?" for _ in face_ids)
    with db.connect() as conn:
        faces = conn.execute(f"SELECT * FROM faces WHERE id IN ({placeholders})", face_ids).fetchall()
        if len(faces) != len(face_ids):
            raise HTTPException(404, "Face not found")
        if any(face["deleted_at"] for face in faces):
            raise HTTPException(409, "Restore deleted faces before reviewing them")
        changed = [face for face in faces if face["review_state"] != target or face["manual"] != int(decision != "reset") or decision == "reset"]
        if not changed:
            return {"ok": True, "already": True}
        audit_id = None
        if audited:
            changed_ids = [f["id"] for f in changed]
            ph = ",".join("?" for _ in changed_ids)
            snapshot = {
                "faces": [{k: f[k] for k in ("id", "person_id", "review_state", "manual")} for f in changed],
                "after": target,
                "face_match_feedback": [dict(r) for r in conn.execute(f"SELECT * FROM face_match_feedback WHERE face_id IN ({ph})", changed_ids)],
                "rejections": [dict(r) for r in conn.execute(f"SELECT * FROM rejections WHERE face_id IN ({ph})", changed_ids)],
                "hard_negatives": [dict(r) for r in conn.execute(f"SELECT * FROM hard_negatives WHERE face_id IN ({ph})", changed_ids)],
            }
            audit_id = services().library._log(conn, "faces.review", f"Reviewed {len(changed)} face(s): {decision}", snapshot, len(changed))
        conn.executemany("UPDATE faces SET review_state=?, manual=? WHERE id=?",
                         [(target, int(decision != "reset"), f["id"]) for f in changed])
        for face in changed:
            previous_feedback = conn.execute("SELECT person_id FROM face_match_feedback WHERE face_id=?", (face["id"],)).fetchone()
            # Legacy manual moves did not clear the old candidate score. Never
            # treat those scores as labels; only record an automatic candidate
            # or a previously recorded review of the same person.
            trustworthy = not face["manual"] or (previous_feedback and previous_feedback[0] == face["person_id"])
            if decision == "reset":
                conn.execute("DELETE FROM face_match_feedback WHERE face_id=?", (face["id"],))
            elif trustworthy and face["person_id"] and face["similarity"] is not None:
                conn.execute("""INSERT INTO face_match_feedback(face_id,person_id,similarity,correct) VALUES (?,?,?,?)
                    ON CONFLICT(face_id) DO UPDATE SET person_id=excluded.person_id,similarity=excluded.similarity,
                    correct=excluded.correct,reviewed_at=CURRENT_TIMESTAMP""",
                    (face["id"], face["person_id"], face["similarity"], int(decision == "yes")))
        people = set()
        for face in changed:
            pid = face["person_id"]
            if not pid:
                continue
            people.add(pid)
            if decision == "no":
                conn.execute("INSERT OR IGNORE INTO rejections(face_id,person_id) VALUES (?,?)", (face["id"], pid))
                conn.execute("INSERT OR IGNORE INTO hard_negatives(face_id,person_id,similarity) VALUES (?,?,?)",
                             (face["id"], pid, face["similarity"]))
            else:
                conn.execute("DELETE FROM rejections WHERE face_id=? AND person_id=?", (face["id"], pid))
                conn.execute("DELETE FROM hard_negatives WHERE face_id=? AND person_id=?", (face["id"], pid))
        for pid in people:
            rep = conn.execute("""SELECT id FROM faces WHERE person_id=? AND deleted_at IS NULL AND review_state!='rejected'
                ORDER BY CASE review_state WHEN 'confirmed' THEN 0 ELSE 1 END, quality DESC, detection DESC, id LIMIT 1""",
                               (pid,)).fetchone()
            conn.execute("UPDATE people SET representative_face_id=? WHERE id=?", (rep["id"] if rep else None, pid))
        counter = conn.execute("SELECT value FROM settings WHERE key='review_autotune_counter'").fetchone()
        previous = int(json.loads(counter[0])) if counter else 0
        n = previous + (len(changed) if decision != "reset" else 0)
        conn.execute("INSERT INTO settings(key,value) VALUES ('review_autotune_counter',?) "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (json.dumps(n),))
    cluster.invalidate()
    return {"ok": True, **({"audit_id": audit_id} if audit_id is not None else {})}


@router.delete("/api/faces/{face_id}")
def soft_delete_face(face_id: int, request: Request):
    _require_csrf(request)
    face = db.one("SELECT * FROM faces WHERE id=?", (face_id,))
    if not face:
        raise HTTPException(404, "Face not found")
    with db.connect() as conn:
        conn.execute("UPDATE faces SET deleted_at=? WHERE id=?", (_now(), face_id))
        if face.get("person_id"):
            cluster.refresh(conn, [face["person_id"]])
    cluster.invalidate()
    return {"ok": True}


@router.post("/api/faces/{face_id}/restore")
def restore_face(face_id: int, request: Request):
    _require_csrf(request)
    face = db.one("SELECT * FROM faces WHERE id=?", (face_id,))
    if not face:
        raise HTTPException(404, "Face not found")
    with db.connect() as conn:
        conn.execute("UPDATE faces SET deleted_at=NULL WHERE id=?", (face_id,))
        if face.get("person_id"):
            cluster.refresh(conn, [face["person_id"]])
    cluster.invalidate()
    return {"ok": True}


@router.delete("/api/faces/{face_id}/permanent")
def permanent_delete_face(face_id: int, body: ConfirmBody, request: Request):
    _require_csrf(request)
    if body.confirm != "DELETE FACE":
        raise HTTPException(400, "confirm must be 'DELETE FACE'")
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM faces WHERE id=?", (face_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Face not found")
        face = dict(row)
        crop = recorded_face_crop(config.data_dir, face_id, face["thumbnail"])
        if crop is not None:
            crop.unlink(missing_ok=True)
        conn.execute("DELETE FROM faces WHERE id=?", (face_id,))
        if face.get("person_id"):
            cluster.refresh(conn, [face["person_id"]])
    cluster.invalidate()
    return {"ok": True}

@router.get("/api/faces/{face_id}/thumbnail")
def face_thumbnail(face_id: int):
    face = db.one("SELECT * FROM faces WHERE id=?", (face_id,))
    if not face:
        # Soft 200 placeholder — avoids red 404 noise in browser/network logs
        return Response(content=_placeholder_face_jpeg(), media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    path = recorded_face_crop(config.data_dir, face_id, face.get("thumbnail"))
    if path is not None:
        resp = _serve_face_thumb_file(path)
        if resp is not None:
            return resp

    # Regenerate from original (ignore soft-deleted media row if file still on disk)
    media = db.one("SELECT * FROM media WHERE id=?", (face["media_id"],))
    if media:
        src = Path(media["path"])
        if src.is_file():
            try:
                import numpy as np
                from PIL import Image
                
                if media.get("kind") == "video" and src.suffix.lower() in {".mkv", ".webm"}:
                    raise ValueError("skipped container")

                bbox = face["bbox"]
                if isinstance(bbox, str):
                    bbox = json.loads(bbox)
                x, y, w, h = [float(v) for v in bbox]
                pad = max(w, h) * 0.15

                if media.get("kind") == "video":
                    seconds = float(face["timestamp"]) if face.get("timestamp") is not None else 0.0
                    from ..media_processing import frame_at
                    bgr = frame_at(str(src), max(0.0, seconds), prefer_ffmpeg=True)
                else:
                    bgr = load_image(str(src))

                if bgr is None or getattr(bgr, "size", 0) == 0:
                    raise ValueError("decode failed")

                h_img, w_img = bgr.shape[:2]
                x1 = max(0, int(x - pad))
                y1 = max(0, int(y - pad))
                x2 = min(w_img, int(x + w + pad))
                y2 = min(h_img, int(y + h + pad))
                if x2 <= x1 or y2 <= y1:
                    side = max(32, min(h_img, w_img) // 2)
                    cx, cy = w_img // 2, h_img // 2
                    x1, y1 = max(0, cx - side // 2), max(0, cy - side // 2)
                    x2, y2 = min(w_img, x1 + side), min(h_img, y1 + side)
                crop = bgr[y1:y2, x1:x2]
                if crop.size == 0:
                    crop = bgr

                rgb = crop[:, :, ::-1]
                img = Image.fromarray(np.ascontiguousarray(rgb))
                img.thumbnail((256, 256))
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=85)
                data = buf.getvalue()
                try:
                    out = new_face_crop(config.data_dir, face_id)
                    with db.connect() as conn:
                        conn.execute("BEGIN IMMEDIATE")
                        current = conn.execute("SELECT media_id, embedding_sha, embedding_offset FROM faces WHERE id=?",
                                               (face_id,)).fetchone()
                        if current and tuple(current) == (face["media_id"], face["embedding_sha"], face["embedding_offset"]):
                            write_thumbnail(out, data)
                            conn.execute("UPDATE faces SET thumbnail=? WHERE id=?", (str(out), face_id))
                except Exception:
                    pass
                return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})
            except Exception:
                pass

    return Response(
        content=_placeholder_face_jpeg(),
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store"},
    )


# -- confirming a person's clear matches in one step --------------------------------------------------
class ConfirmSimilarBody(BaseModel):
    min_similarity: float = Field(ge=0.3, le=0.99)
    wrong_face_ids: list[int] = Field(default_factory=list, max_length=500)  # marked "not them" while checking


def _person_scores(person_id: int) -> tuple[list[tuple[int, float]], str]:
    """(face id, score) for the person's unreviewed faces, scored against what you already confirmed.

    The score is the best of: likeness to the average of confirmed faces, the mean of the three most
    alike confirmed faces (people look different across years and angles), and the person's cluster centre."""
    import numpy as np

    # Only faces that still need a look: confident suggestions are left out here as everywhere else
    # (they stay suggestions; the Review page can show them with "Show confident suggestions too").
    from ..review_confidence import NEEDS_REVIEW
    pending = db.all(f"""SELECT f.id, f.embedding_offset, f.embedding_sha FROM faces f
        WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state='unreviewed' AND {NEEDS_REVIEW}""", (person_id,))
    if not pending:
        return [], "none"
    confirmed = db.all("""SELECT embedding_offset, embedding_sha FROM faces WHERE person_id=? AND deleted_at IS NULL
        AND review_state='confirmed' AND manual=1 ORDER BY quality DESC LIMIT 2000""", (person_id,))
    reference = [v for v in (_unit(f) for f in confirmed) if v is not None]
    basis = "confirmed"
    if not reference:
        row = db.one("SELECT centroid FROM people WHERE id=?", (person_id,))
        if not row or not row["centroid"]:
            return [], "none"
        centre = np.frombuffer(row["centroid"], dtype=np.float32)
        reference, basis = [centre / max(float(np.linalg.norm(centre)), 1e-9)], "cluster"
    matrix = np.stack(reference)
    centre = matrix.mean(axis=0)
    centre /= max(float(np.linalg.norm(centre)), 1e-9)
    # The cluster centre counts too (as in review_confidence, so both pages agree on a face's score).
    row = db.one("SELECT centroid FROM people WHERE id=?", (person_id,)) if basis == "confirmed" else None
    cluster = None
    if row and row["centroid"]:
        cluster = np.frombuffer(row["centroid"], dtype=np.float32)
        cluster = cluster / max(float(np.linalg.norm(cluster)), 1e-9)
    scores = []
    for face in pending:
        vector = _unit(face)
        if vector is None:
            continue
        sims = matrix @ vector
        top = float(np.sort(sims)[-3:].mean()) if sims.size >= 3 else float(sims.max())
        scores.append((face["id"], max(float(centre @ vector), top, float(cluster @ vector) if cluster is not None else -1.0)))
    return scores, basis


@router.get("/api/people/{person_id}/review-bands")
def person_review_bands(person_id: int):
    scores, basis = _person_scores(person_id)
    values = [s for _, s in scores]
    from ..review_confidence import NEEDS_REVIEW
    confident = db.one(f"""SELECT COUNT(*) AS c FROM faces f WHERE f.person_id=? AND f.deleted_at IS NULL
        AND f.review_state='unreviewed' AND NOT ({NEEDS_REVIEW})""", (person_id,))["c"]
    return {"total": len(values), "basis": basis, "uncertain": len(values), "confident": int(confident),
            "bands": [{"min": m, "count": sum(v >= m for v in values)} for m in (0.75, 0.7, 0.65, 0.6, 0.55, 0.5, 0.45)]}


@router.get("/api/people/{person_id}/review-sample")
def person_review_sample(person_id: int, min_similarity: float = 0.6, limit: int = 36):
    """The weakest faces that would still be confirmed at this level: the ones worth a quick look."""
    scores, _ = _person_scores(person_id)
    chosen = sorted(((fid, s) for fid, s in scores if s >= min_similarity), key=lambda item: item[1])[:max(1, min(limit, 120))]
    rows = {r["id"]: r for r in db.all(f"SELECT id, media_id, timestamp FROM faces WHERE id IN ({','.join('?' * len(chosen)) or 'NULL'})",
                                       tuple(fid for fid, _ in chosen))}
    return {"items": [{"id": fid, "score": round(s, 3), "media_id": rows[fid]["media_id"], "timestamp": rows[fid]["timestamp"]}
                      for fid, s in chosen if fid in rows]}


@router.post("/api/people/{person_id}/confirm-similar")
def person_confirm_similar(person_id: int, body: ConfirmSimilarBody, request: Request):
    """Confirm every pending face of this person that matches at least ``min_similarity``; faces marked wrong are rejected."""
    _require_csrf(request)
    scores, _ = _person_scores(person_id)
    wrong = set(body.wrong_face_ids)
    pending = {fid for fid, _ in scores}
    ids = [fid for fid, s in scores if s >= body.min_similarity and fid not in wrong]
    rejected = [fid for fid in wrong if fid in pending]
    audits = []
    for decision, group in (("yes", ids), ("no", rejected)):
        for start in range(0, len(group), 500):
            result = _review_faces(group[start:start + 500], decision, audited=True)
            if result.get("audit_id") is not None:
                audits.append(result["audit_id"])
    return {"confirmed": len(ids), "rejected": len(rejected), "audit_ids": audits}
