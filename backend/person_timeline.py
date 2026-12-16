"""Person timeline: when someone appears in your photos and videos, year by year. Read-only.

Dates are only as good as their source, so every number is split by it:

* **reliable**: the date the camera recorded (photo EXIF, video container metadata);
* **guessed**: a date read from the file name, or the file's modification time (often the day the file
  was copied or downloaded, not the day it was taken);
* **undated**: no date at all.

First and last seen use reliable dates only (guessed ones are reported beside them, never mixed in).
A gap is a run of years between the first and last reliable year with no reliable picture of the person.

A picture counts for a person when one of their faces is in it that is not rejected or deleted, the
file is not deleted or missing, and the photo is not excluded for that person. Copies of one file are
separate files here (this is about files over time, not unique moments).
"""
from __future__ import annotations

import threading
from collections import OrderedDict, defaultdict

RELIABLE_SOURCES = ("exif", "container")


def suspect_camera_date(captured_at: str | None) -> bool:
    """A camera date that looks like an unset clock: before 2001, or exactly midnight on 1 January."""
    return bool(captured_at) and (captured_at[:4] < "2001" or captured_at[5:19] == "01-01T00:00:00")


def _kind_of_date(source, captured_at) -> str:
    if not captured_at:
        return "undated"
    return "reliable" if source in RELIABLE_SOURCES else "guessed"


def compute(conn, person_id: int) -> dict | None:
    row = conn.execute("SELECT id, name, representative_face_id FROM people WHERE id=?", (person_id,)).fetchone()
    if row is None:
        return None
    person = dict(zip(("id", "name", "representative_face_id"), tuple(row)))
    # One row per (picture, face): the picture's date and kind, and the face's standing.
    rows = conn.execute("""
        SELECT m.id, m.kind, m.captured_at, m.date_source, f.id, f.review_state, f.manual, f.quality
        FROM faces f JOIN media m ON m.id = f.media_id
        WHERE f.person_id = ? AND f.deleted_at IS NULL AND f.review_state != 'rejected'
          AND m.deleted_at IS NULL AND m.missing = 0
          AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id = m.id AND e.person_id = f.person_id)
    """, (person_id,)).fetchall()
    media: dict[int, tuple] = {}
    faces_by_year: dict[str, list] = defaultdict(list)
    for media_id, kind, captured_at, source, face_id, state, manual, quality in rows:
        how = _kind_of_date(source, captured_at)
        media[media_id] = (kind, captured_at, how)
        if how != "undated":
            # Rank: yours first, then automatic confirmations, then suggestions; reliable dates first; clearer first.
            rank = (0 if (state == "confirmed" and manual) else 1 if state == "confirmed" else 2,
                    0 if how == "reliable" else 1, -(quality or 0), face_id)
            faces_by_year[captured_at[:4]].append((rank, face_id, state == "confirmed" and bool(manual), how == "reliable"))

    totals = {"media": len(media), "photos": 0, "videos": 0, "reliable": 0, "guessed": 0, "undated": 0}
    years: dict[str, dict] = {}
    reliable_days: list[str] = []
    guessed_days: list[str] = []
    first = last = None                       # (captured_at, media id) of the first / last reliable picture
    for media_id, (kind, captured_at, how) in media.items():
        if how == "reliable":
            if first is None or (captured_at, media_id) < first:
                first = (captured_at, media_id)
            if last is None or (captured_at, media_id) > last:
                last = (captured_at, media_id)
        totals["photos" if kind == "photo" else "videos"] += 1
        totals[how] += 1
        if how == "undated":
            continue
        y, mth = captured_at[:4], int(captured_at[5:7])
        year = years.setdefault(y, {"year": int(y), "photos": 0, "videos": 0, "reliable": 0, "guessed": 0,
                                     "months": {m: {"month": m, "photos": 0, "videos": 0, "reliable": 0, "guessed": 0}
                                                for m in range(1, 13)}})
        for bucket in (year, year["months"][mth]):
            bucket["photos" if kind == "photo" else "videos"] += 1
            bucket[how] += 1
        (reliable_days if how == "reliable" else guessed_days).append(captured_at[:10])

    def span(days):
        return {"first": min(days), "last": max(days)} if days else None

    reliable_years = sorted({int(d[:4]) for d in reliable_days})
    out_years = []
    if years:
        lo = min(int(y) for y in years)
        hi = max(int(y) for y in years)
        if reliable_years:
            lo, hi = min(lo, reliable_years[0]), max(hi, reliable_years[-1])
        for y in range(lo, hi + 1):
            entry = years.get(str(y))
            if entry is None:
                entry = {"year": y, "photos": 0, "videos": 0, "reliable": 0, "guessed": 0, "months": {}}
            face = None
            if faces_by_year.get(str(y)):
                _, face_id, yours, reliable = min(faces_by_year[str(y)])
                face = {"face_id": face_id, "confirmed_by_you": yours, "reliable_date": reliable}
            in_reliable_span = bool(reliable_years) and reliable_years[0] <= y <= reliable_years[-1]
            out_years.append({**entry, "months": [entry["months"][m] for m in sorted(entry["months"])] if entry["months"] else [],
                              "face": face, "gap": in_reliable_span and entry["reliable"] == 0})
    gaps = []
    for y in out_years:
        if y["gap"]:
            if gaps and gaps[-1]["to"] == y["year"] - 1:
                gaps[-1]["to"] = y["year"]
            else:
                gaps.append({"from": y["year"], "to": y["year"]})

    cursor = conn.execute(f"""
        SELECT e.id, e.name, e.start_at, e.end_at, e.cover_media_id, e.item_count,
               COUNT(DISTINCT em.media_id) AS with_person,
               SUM(CASE WHEN m.date_source IN ({','.join('?' * len(RELIABLE_SOURCES))}) THEN 1 ELSE 0 END) AS reliable
        FROM event_media em JOIN events e ON e.id = em.event_id JOIN media m ON m.id = em.media_id
        WHERE em.media_id IN (SELECT DISTINCT f.media_id FROM faces f JOIN media mm ON mm.id = f.media_id
                              WHERE f.person_id = ? AND f.deleted_at IS NULL AND f.review_state != 'rejected'
                                AND mm.deleted_at IS NULL AND mm.missing = 0
                                AND NOT EXISTS (SELECT 1 FROM exclusions x WHERE x.media_id = f.media_id AND x.person_id = f.person_id))
        GROUP BY e.id ORDER BY e.start_at DESC""", (*RELIABLE_SOURCES, person_id))
    columns = [d[0] for d in cursor.description]
    events = [dict(zip(columns, tuple(r))) for r in cursor.fetchall()]
    for e in events:
        e["reliable_dates"] = e.pop("reliable") == e["with_person"]
    return {
        "person": {"id": person["id"], "name": (person["name"] or "").strip() or f"Person {person['id']}",
                   "face_id": person["representative_face_id"]},
        "totals": totals,
        "first_seen": span(reliable_days)["first"] if reliable_days else None,
        "last_seen": span(reliable_days)["last"] if reliable_days else None,
        # The pictures behind first / last seen, so they can be checked; a camera date that looks like an
        # unset clock is flagged (it is still a camera date, so it is not moved to "guessed").
        "first_picture": {"media_id": first[1], "taken": first[0], "suspect": suspect_camera_date(first[0])} if first else None,
        "last_picture": {"media_id": last[1], "taken": last[0], "suspect": suspect_camera_date(last[0])} if last else None,
        "guessed_span": span(guessed_days),
        "years": out_years,
        "gaps": gaps,
        "events": events,
    }


# -- cache: kept until anything that could change the answer changes --------------------------------------
_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_LOCK = threading.Lock()
_SIZE = 32


def _key(conn, person_id: int) -> tuple:
    one = lambda sql, *a: conn.execute(sql, a).fetchone()[0]  # noqa: E731
    return (person_id,
            one("SELECT COALESCE(MAX(id),0) FROM audit_log"),
            one("SELECT COALESCE(MAX(id),0) FROM faces"),
            one("SELECT COUNT(*) || ':' || COALESCE(SUM(review_state='rejected'),0) || ':' || COALESCE(SUM(deleted_at IS NOT NULL),0) "
                "FROM faces WHERE person_id=?", person_id),
            one("SELECT COUNT(*) || ':' || COALESCE(SUM(deleted_at IS NOT NULL),0) || ':' || COALESCE(SUM(missing),0) || ':' "
                "|| COALESCE(MAX(meta_version),0) FROM media"),
            one("SELECT COUNT(*) FROM exclusions WHERE person_id=?", person_id),
            one("SELECT COALESCE(MAX(updated_at),'') || ':' || COUNT(*) FROM events"),
            one("SELECT COUNT(*) FROM event_media"),
            one("SELECT COALESCE(name,'') || ':' || COALESCE(representative_face_id,0) FROM people WHERE id=?", person_id) or "")


def cached(conn, person_id: int) -> dict | None:
    if conn.execute("SELECT 1 FROM people WHERE id=?", (person_id,)).fetchone() is None:
        return None
    key = _key(conn, person_id)
    with _LOCK:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
    result = compute(conn, person_id)
    with _LOCK:
        _CACHE[key] = result
        while len(_CACHE) > _SIZE:
            _CACHE.popitem(last=False)
    return result
