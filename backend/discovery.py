"""Unknown people discovery: what the faces nobody is assigned to have in common.

After every scan the re-identify planner (``backend/reidentify.py``) places faces into people, and on
purpose leaves some unassigned: groups of fewer than three faces, groups of only unclear faces, and
faces that look like an existing person but not clearly enough (or that person is already in the same
picture). This module looks at exactly those faces again, **without changing anything**:

* It groups them with the planner's own grouping (``build_units`` / ``group_units``): mutual nearest
  neighbours, no chaining through look-alikes, and never two faces from the same photo or the same
  moment of a video in one group.
* Groups (and single faces) that look like an **existing person** become "Is this <person>?" items,
  shown first: most of these faces belong to someone you already have, so naming a new person would be
  the wrong answer.
* The rest become **recurring unknown people** when they appear in at least two photos/videos, each
  with its evidence (how many photos, how alike the faces are, how many are unclear, the closest
  existing person) and a confidence label. Only "clear" groups may be created in bulk.

Every action on these suggestions is a separate, explicit, audited and undoable step (see
``LibraryService.move_faces`` and the routes in ``backend/routers/discovery.py``).
"""
from __future__ import annotations

import json
import threading
from pathlib import Path

import numpy as np

from . import reidentify

# "Is this <person>?": a face or group at least this alike to an existing person is asked about first.
IS_THIS_FLOOR = 0.50
# A group counts as one recurring unknown person from this many different photos/videos.
MIN_MEDIA = 2
# "Clear" groups (the only ones bulk creation may use). Conservative; configurable in settings.
CLEAR_DEFAULTS = {
    "discovery_clear_min_faces": 4,        # at least this many faces ...
    "discovery_clear_min_media": 3,        # ... in at least this many photos/videos
    "discovery_clear_cohesion": 0.62,      # faces this alike to the group's average face, on average
    "discovery_clear_min_similarity": 0.45,  # and no face less alike than this
    "discovery_clear_max_weak": 0.34,      # at most a third of the faces unclear
    "discovery_clear_max_existing": 0.45,  # and not this alike to anyone you already have
}
SAMPLES = 8
# Faces this alike are the same picture (a copy, a re-save, consecutive video frames): one appearance.
SAME_PICTURE = 0.90
SAME_MOMENT_SECONDS = 600        # ... and shots this close in time, this alike, are one moment too
SAME_MOMENT_SIMILARITY = 0.75


def settings(conn) -> dict:
    keys = list(CLEAR_DEFAULTS) + ["discovery_is_this_floor"]
    rows = dict(conn.execute(f"SELECT key, value FROM settings WHERE key IN ({','.join('?' * len(keys))})", keys).fetchall())
    out = {k: float(json.loads(rows[k])) if k in rows else v for k, v in CLEAR_DEFAULTS.items()}
    out["discovery_is_this_floor"] = float(json.loads(rows["discovery_is_this_floor"])) if "discovery_is_this_floor" in rows \
        else IS_THIS_FLOOR
    return out


def _display(name, pid) -> str:
    return (name or "").strip() or f"Person {pid}"


def _people_anchors(conn, X_of, human: set[int]):
    """Every person's looks: from the faces you confirmed when there are any (as the planner does),
    otherwise their current centre. Returns (ids, names, covers, look matrix, look owner index)."""
    people = conn.execute("SELECT id, name, centroid, representative_face_id FROM people "
                          "WHERE face_count > 0 AND centroid IS NOT NULL ORDER BY id").fetchall()
    confirmed: dict[int, list] = {}
    for fid, pid, off in conn.execute("""SELECT f.id, f.person_id, f.embedding_offset FROM faces f
            WHERE f.review_state='confirmed' AND f.deleted_at IS NULL AND f.person_id IS NOT NULL
            ORDER BY f.person_id, f.quality DESC"""):
        if fid in human and len(confirmed.setdefault(pid, [])) < 2000:
            confirmed[pid].append(off)
    ids, names, covers, looks, owner = [], [], [], [], []
    for k, (pid, name, centroid, cover) in enumerate(people):
        ids.append(pid)
        names.append(_display(name, pid))
        covers.append(cover)
        if len(confirmed.get(pid, [])) >= reidentify.MIN_GROUP_FACES:
            V = X_of(confirmed[pid])
            person_looks = reidentify._looks(V, list(range(len(V))))
        else:
            c = np.frombuffer(centroid, dtype="<f4").astype(np.float32)
            person_looks = [c / max(1e-9, float(np.linalg.norm(c)))]
        looks += person_looks
        owner += [k] * len(person_looks)
    L = np.stack(looks) if looks else np.zeros((0, 512), np.float32)
    return ids, names, covers, L, np.asarray(owner, dtype=np.int64)


def _epoch(captured_at):
    from datetime import datetime
    try:
        return datetime.fromisoformat(str(captured_at)[:19]).timestamp()
    except (TypeError, ValueError):
        return None


def appearances(X: np.ndarray, faces: list[int], quality, taken, media) -> int:
    """How many different moments these faces come from. A face counts as a moment already seen when
    it is in the same photo or video, at least SAME_PICTURE alike to it (a copy, a re-save), or taken
    within SAME_MOMENT_SECONDS of it and SAME_MOMENT_SIMILARITY alike (a burst of shots)."""
    reps: list[int] = []
    for i in sorted(faces, key=lambda i: -(quality(i) or 0)):
        seen = False
        for j in reps:
            if media(i) == media(j):
                seen = True
                break
            sim = float(X[i] @ X[j])
            ti, tj = taken(i), taken(j)
            if sim >= SAME_PICTURE or (ti is not None and tj is not None and abs(ti - tj) <= SAME_MOMENT_SECONDS
                                       and sim >= SAME_MOMENT_SIMILARITY):
                seen = True
                break
        if not seen:
            reps.append(i)
    return len(reps)


def discover(conn, embeddings_path) -> dict:
    """Read-only. Returns {"is_this": [...], "groups": [...], "stats": {...}, "settings": {...}}."""
    cfg = settings(conn)
    floor = cfg["discovery_is_this_floor"]
    rows = conn.execute("""SELECT f.id, f.person_id, f.review_state, f.media_id, f.track_id, f.timestamp,
               f.embedding_offset, f.quality, m.captured_at, m.kind
        FROM faces f JOIN media m ON m.id = f.media_id
        WHERE f.person_id IS NULL AND f.deleted_at IS NULL AND f.review_state != 'rejected'
          AND m.deleted_at IS NULL AND m.missing = 0
          AND NOT EXISTS (SELECT 1 FROM assistant_dismissals d WHERE d.kind='unknown_face' AND d.item_id=f.id)
        ORDER BY f.id""").fetchall()
    stats = {"unassigned_faces": len(rows)}
    if not rows:
        return {"is_this": [], "groups": [], "stats": stats, "settings": cfg}
    records = Path(embeddings_path).stat().st_size // 2048
    mapped = np.memmap(str(embeddings_path), dtype="<f4", mode="r", shape=(records, 512))

    def X_of(offsets):
        idx = np.asarray([int(o) // 2048 for o in offsets], dtype=np.int64)
        V = np.asarray(mapped[np.minimum(idx, records - 1)], dtype=np.float32)
        return V / np.maximum(1e-9, np.linalg.norm(V, axis=1, keepdims=True))

    rows = [r for r in rows if int(r[6]) // 2048 < records]
    X = X_of([r[6] for r in rows])
    W, weak = reidentify.face_strength(conn, [r[0] for r in rows])
    weak = weak if weak is not None else np.zeros(len(rows), dtype=bool)

    # The planner's units and grouping, on unassigned faces only (same frame rule included).
    units = reidentify.build_units(rows, X, W)
    group_stats: dict = {}
    groups = reidentify.group_units(units, list(range(len(units))), group_stats,
                                    thresholds=reidentify.tuned_thresholds(conn)) if len(units) > 1 else [[0]]
    stats.update(units=len(units), groups=len(groups), chains_refused=group_stats.get("chains_refused", 0))

    # Who could it be: existing people, minus anyone rejected for these faces, excluded from the
    # photo, or already present at that moment of that photo/video.
    human = reidentify.human_confirmed(conn)
    ids, names, covers, L, owner = _people_anchors(conn, X_of, human)
    rejected: dict[int, set] = {}
    for face_id, person_id in conn.execute("SELECT face_id, person_id FROM rejections"):
        rejected.setdefault(face_id, set()).add(person_id)
    excluded: dict[int, set] = {}
    for person_id, media_id in conn.execute("SELECT person_id, media_id FROM exclusions"):
        excluded.setdefault(media_id, set()).add(person_id)
    media_ids = sorted({r[3] for r in rows})
    present: dict[tuple, set] = {}
    for start in range(0, len(media_ids), 900):
        chunk = media_ids[start:start + 900]
        for pid, media_id, timestamp in conn.execute(
                f"""SELECT person_id, media_id, timestamp FROM faces WHERE person_id IS NOT NULL AND deleted_at IS NULL
                    AND review_state != 'rejected' AND media_id IN ({','.join('?' * len(chunk))})""", chunk):
            present.setdefault((pid, media_id), set()).add(reidentify._frame(timestamp))

    def candidates(scores: np.ndarray, faces: list[int]) -> list[tuple[float, int]]:
        """(score, people index) best first from a row of per-person scores, impossible people removed."""
        if not len(scores):
            return []
        top = np.argpartition(-scores, min(6, len(scores) - 1))[:6] if len(scores) > 6 else np.arange(len(scores))
        out = []
        for k in sorted(top.tolist(), key=lambda k: (-scores[k], k)):
            pid = ids[k]
            blocked = any(pid in rejected.get(rows[i][0], ()) or pid in excluded.get(rows[i][3], ())
                          or reidentify._frame(rows[i][5]) in present.get((pid, rows[i][3]), ()) for i in faces)
            if not blocked:
                out.append((float(scores[k]), k))
        return out

    def person(k, score=None):
        out = {"id": ids[k], "name": names[k], "face_id": covers[k]}
        if score is not None:
            out["similarity"] = round(score, 3)
        return out

    def samples(faces: list[int]) -> list[int]:
        """Best faces, one per photo/video first, so the samples show different pictures."""
        ranked = sorted(faces, key=lambda i: -(rows[i][7] or 0))
        seen, first, rest = set(), [], []
        for i in ranked:
            (rest if rows[i][3] in seen else first).append(i)
            seen.add(rows[i][3])
        return [rows[i][0] for i in (first + rest)[:SAMPLES]]

    taken = [_epoch(r[8]) for r in rows]
    is_this: dict[int, list] = {}
    found = []
    # Every group against every person at once: each person's score is their best look.
    group_faces = [[f for u in members for f in units[u].faces] for members in groups]
    centres = np.stack([reidentify._unit_vector(X, faces) for faces in group_faces])
    if len(L):
        look_start = np.flatnonzero(np.r_[True, owner[1:] != owner[:-1]])       # looks are stored per person
        scores_all = np.maximum.reduceat(centres @ L.T, look_start, axis=1)
    else:
        scores_all = np.zeros((len(groups), 0), dtype=np.float32)
    for g_index, faces in enumerate(group_faces):
        centre = centres[g_index]
        sims = X[faces] @ centre
        media = sorted({rows[i][3] for i in faces})
        dates = sorted({(rows[i][8] or "")[:10] for i in faces if rows[i][8]})
        cand = candidates(scores_all[g_index], faces)
        best = cand[0] if cand else None
        runner = cand[1] if len(cand) > 1 else None
        weak_share = float(weak[faces].mean())
        base = {
            "key": int(min(rows[i][0] for i in faces)),
            "face_ids": [rows[i][0] for i in sorted(faces, key=lambda i: -(rows[i][7] or 0))],
            "faces": len(faces), "media": len(media), "media_ids": media[:50],
            "appearances": appearances(X, faces, lambda i: rows[i][7], lambda i: taken[i], lambda i: rows[i][3]),
            "photos": sum(1 for m in media if any(rows[i][3] == m and rows[i][9] == "photo" for i in faces)),
            "dates": len(dates), "date_from": dates[0] if dates else None, "date_to": dates[-1] if dates else None,
            "cohesion": round(float(sims.mean()), 3), "min_similarity": round(float(sims.min()), 3),
            "weak_share": round(weak_share, 3), "sample_face_ids": samples(faces),
        }
        if best and best[0] >= floor:
            item = {**base, "similarity": round(best[0], 3),
                    "runner_up": person(runner[1], runner[0]) if runner else None,
                    "margin": round(best[0] - (runner[0] if runner else 0.0), 3)}
            item["reasons"] = _is_this_reasons(item, names[best[1]], conn)
            is_this.setdefault(best[1], []).append(item)
            continue
        if len(media) < MIN_MEDIA or base["appearances"] < MIN_MEDIA:
            continue                     # one picture (or copies of it): not a recurring person
        group = {**base, "closest": person(best[1], best[0]) if best else None}
        group["confidence"], group["reasons"] = _confidence(group, cfg)
        found.append(group)

    is_this_out = []
    for k, items in is_this.items():
        items.sort(key=lambda it: (-it["similarity"], -it["faces"]))
        is_this_out.append({"person": person(k), "items": items, "faces": sum(it["faces"] for it in items),
                            "media": len({m for it in items for m in it["media_ids"]}),
                            "best": max(it["similarity"] for it in items)})
    is_this_out.sort(key=lambda p: (-p["faces"], -p["best"]))
    rank = {"clear": 0, "likely": 1, "uncertain": 2}
    found.sort(key=lambda g: (rank[g["confidence"]], -g["appearances"], -g["faces"], -g["cohesion"]))
    stats.update(is_this_people=len(is_this_out), is_this_faces=sum(p["faces"] for p in is_this_out),
                 recurring_groups=len(found), recurring_faces=sum(g["faces"] for g in found),
                 clear_groups=sum(1 for g in found if g["confidence"] == "clear"))
    return {"is_this": is_this_out, "groups": found, "stats": stats, "settings": cfg}


def _is_this_reasons(item: dict, name: str, conn) -> list[str]:
    """Why the app did not decide this itself (plain words, shown with the suggestion)."""
    reasons = [f"Looks like {name} ({round(item['similarity'] * 100)}%)."]
    runner = item.get("runner_up")
    if runner and item["margin"] < reidentify.MARGIN + 0.02:
        reasons.append(f"{runner['name']} is almost as close ({round(runner['similarity'] * 100)}%), so the app could not choose.")
    elif item["similarity"] < 0.60:
        reasons.append("Not alike enough for the app to decide on its own.")
    if item["weak_share"] >= 0.5:
        reasons.append("Most of these faces are unclear (blurred, small or turned away).")
    if item["faces"] < reidentify.MIN_GROUP_FACES:
        reasons.append(f"Only {item['faces']} face{'s' if item['faces'] != 1 else ''}.")
    return reasons


def _confidence(group: dict, cfg: dict) -> tuple[str, list[str]]:
    """'clear' (may be created in bulk), 'likely' or 'uncertain', with the evidence in words."""
    reasons, problems = [], []
    copies = group["media"] - group["appearances"]
    reasons.append(f"Seen at {group['appearances']} different moments" + (f" on {group['dates']} different days" if group["dates"] > 1 else "")
                   + (f" ({group['media']} files; {copies} repeat a moment already counted)." if copies > 0 else "."))
    reasons.append(f"Faces are {round(group['cohesion'] * 100)}% alike on average (least alike {round(group['min_similarity'] * 100)}%).")
    if group["faces"] < cfg["discovery_clear_min_faces"]:
        problems.append(f"Only {group['faces']} faces.")
    if group["appearances"] < cfg["discovery_clear_min_media"]:
        problems.append(f"Only {group['appearances']} different moments.")
    if group["cohesion"] < cfg["discovery_clear_cohesion"] or group["min_similarity"] < cfg["discovery_clear_min_similarity"]:
        problems.append("The faces are not all clearly alike.")
    if group["weak_share"] > cfg["discovery_clear_max_weak"]:
        problems.append(f"{round(group['weak_share'] * 100)}% of the faces are unclear.")
    closest = group.get("closest")
    if closest and closest["similarity"] >= cfg["discovery_clear_max_existing"]:
        problems.append(f"Somewhat like {closest['name']} ({round(closest['similarity'] * 100)}%): check it is not them.")
    if not problems:
        return "clear", reasons
    likely = (group["appearances"] >= MIN_MEDIA and group["cohesion"] >= cfg["discovery_clear_cohesion"] - 0.05
              and group["weak_share"] <= 0.5)
    return ("likely" if likely else "uncertain"), reasons + problems


# -- cache ----------------------------------------------------------------------------------------------
_CACHE: dict = {}
_LOCK = threading.Lock()


def cache_key(conn) -> tuple:
    """Changes whenever an answer could change: a decision (audit), new faces, a dismissal, a setting."""
    one = lambda sql: conn.execute(sql).fetchone()[0]  # noqa: E731
    return (one("SELECT COALESCE(MAX(id),0) FROM audit_log"), one("SELECT COALESCE(MAX(id),0) FROM faces"),
            one("SELECT COUNT(*) FROM faces WHERE person_id IS NULL AND deleted_at IS NULL"),
            one("SELECT COUNT(*) FROM assistant_dismissals"),
            one("SELECT COALESCE(SUM(face_count),0) FROM people"),
            one("SELECT COALESCE(GROUP_CONCAT(key || value),'') FROM settings WHERE key LIKE 'discovery_%' "
                "OR key IN ('people_cluster_similarity','people_group_join')"))


def cached_discover(conn, embeddings_path) -> dict:
    key = (str(embeddings_path), *cache_key(conn))
    with _LOCK:
        hit = _CACHE.get("result")
        if hit and hit[0] == key:
            return hit[1]
    result = discover(conn, embeddings_path)
    with _LOCK:
        _CACHE["result"] = (key, result)
    return result
