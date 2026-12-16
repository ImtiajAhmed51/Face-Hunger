"""Naming assistant: the unnamed people most worth a name, first.

Priority is how often someone appears (photos/videos) weighted by how clear their best faces are, so
the people you will search for most get named first. Each person comes with representative faces and
pictures, and with what would make naming them the wrong move:

* ``looks_like_named``: they look like someone you already named. Merge instead of naming (a second
  "Anna" would split her in two).
* ``same_as``: other unnamed people who look like the same person (each the other's closest). They are
  shown on the same card so you name them once.

People you skipped are not offered again until you un-skip them. Nothing here changes anything.
"""
from __future__ import annotations

import numpy as np

SAME = 0.60          # "looks like the same person" (as in Check this person)
TIE = 0.05           # two-way: each must be (about) the other's closest


def _display(name, pid):
    return (name or "").strip() or f"Person {pid}"


def queue(conn, *, offset: int = 0, limit: int = 20) -> dict:
    people = conn.execute("""SELECT id, name, centroid, face_count, representative_face_id FROM people
        WHERE face_count > 0 AND centroid IS NOT NULL ORDER BY id""").fetchall()
    skipped = {r[0] for r in conn.execute("SELECT item_id FROM assistant_dismissals WHERE kind='naming_skip'")}
    apart = {(min(a, b), max(a, b)) for a, b in conn.execute("SELECT person_a, person_b FROM separate_people")}
    stats = {r[0]: r[1:] for r in conn.execute("""
        SELECT f.person_id, COUNT(DISTINCT f.media_id), COUNT(DISTINCT CASE WHEN m.kind='photo' THEN f.media_id END),
               COUNT(DISTINCT CASE WHEN m.kind='video' THEN f.media_id END), MIN(m.captured_at), MAX(m.captured_at)
        FROM faces f JOIN media m ON m.id=f.media_id
        WHERE f.person_id IS NOT NULL AND f.deleted_at IS NULL AND f.review_state!='rejected'
          AND m.deleted_at IS NULL AND m.missing=0 GROUP BY f.person_id""")}
    # Clarity: the average quality of each person's ten best faces.
    quality: dict[int, list] = {}
    for pid, q in conn.execute("""SELECT person_id, quality FROM faces WHERE person_id IS NOT NULL AND deleted_at IS NULL
            AND review_state!='rejected' ORDER BY person_id, quality DESC"""):
        bucket = quality.setdefault(pid, [])
        if len(bucket) < 10:
            bucket.append(q or 0.0)
    if not people:
        return {"items": [], "total": 0, "skipped": len(skipped)}
    ids = [p["id"] for p in people]
    named = np.array([bool((p["name"] or "").strip()) for p in people])
    C = np.stack([np.frombuffer(p["centroid"], dtype="<f4") for p in people]).astype(np.float32)
    C /= np.maximum(1e-9, np.linalg.norm(C, axis=1, keepdims=True))
    S = C @ C.T
    np.fill_diagonal(S, -1.0)
    pos = {pid: i for i, pid in enumerate(ids)}
    for a, b in apart:
        if a in pos and b in pos:
            S[pos[a], pos[b]] = S[pos[b], pos[a]] = -1.0
    best = S.max(axis=1)

    def priority(pid):
        media = stats.get(pid, (0,))[0]
        clarity = float(np.mean(quality.get(pid) or [0.5]))
        return media * (0.5 + clarity)

    unnamed = [i for i, p in enumerate(people) if not named[i] and p["id"] not in skipped]
    unnamed.sort(key=lambda i: (-priority(ids[i]), ids[i]))
    # A duplicate shown on someone else's card (higher in the list) does not get a card of its own.
    shown_with: set[int] = set()
    cards = []
    for i in unnamed:
        if i in shown_with:
            continue
        same = [j for j in np.flatnonzero((S[i] >= SAME) & ~named).tolist()
                if ids[j] not in skipped and S[j, i] >= best[j] - TIE and S[i, j] >= best[i] - TIE]
        shown_with.update(same)
        cards.append((i, same))
    total = len(cards)
    page = cards[offset:offset + limit]
    items = []
    for i, same in page:
        pid = ids[i]
        media, photos, videos, first, last = stats.get(pid, (0, 0, 0, None, None))
        k = int(np.argmax(np.where(named, S[i], -1.0))) if named.any() else None
        looks_like = None
        if k is not None and S[i, k] >= SAME:
            looks_like = {"id": ids[k], "name": _display(people[k]["name"], ids[k]),
                          "face_id": people[k]["representative_face_id"], "similarity": round(float(S[i, k]), 3),
                          "two_way": bool(S[k, i] >= best[k] - TIE)}
        items.append({
            "id": pid, "display_name": _display(None, pid), "face_id": people[i]["representative_face_id"],
            "faces": people[i]["face_count"], "media": media, "photos": photos, "videos": videos,
            "date_from": (first or "")[:10] or None, "date_to": (last or "")[:10] or None,
            "priority": round(priority(pid), 2), "clarity": round(float(np.mean(quality.get(pid) or [0.5])), 3),
            "sample_face_ids": _samples(conn, pid), "sample_media_ids": _pictures(conn, pid),
            "looks_like_named": looks_like,
            "same_as": [{"id": ids[j], "name": _display(None, ids[j]), "face_id": people[j]["representative_face_id"],
                         "faces": people[j]["face_count"], "similarity": round(float(S[i, j]), 3)} for j in same],
        })
    return {"items": items, "total": total, "skipped": len(skipped), "offset": offset, "limit": limit}


def _samples(conn, pid, n=6):
    """Best faces from different photos/videos (yours first)."""
    picks, seen = [], set()
    for fid, media_id in conn.execute("""SELECT f.id, f.media_id FROM faces f JOIN media m ON m.id=f.media_id
            WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected' AND m.deleted_at IS NULL
            ORDER BY f.manual DESC, f.quality DESC, f.id LIMIT 300""", (pid,)):
        if media_id not in seen:
            seen.add(media_id)
            picks.append(fid)
            if len(picks) >= n:
                break
    return picks


def _pictures(conn, pid, n=3):
    """A few whole pictures for context: photos first, the clearest faces."""
    return [r[0] for r in conn.execute("""SELECT f.media_id FROM faces f JOIN media m ON m.id=f.media_id
            WHERE f.person_id=? AND f.deleted_at IS NULL AND f.review_state!='rejected' AND m.deleted_at IS NULL
              AND m.missing=0
            GROUP BY f.media_id ORDER BY MIN(m.kind='video'), MAX(f.quality) DESC LIMIT ?""", (pid, n))]
