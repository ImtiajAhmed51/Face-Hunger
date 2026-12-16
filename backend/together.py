"""Frequently together: which people appear in the same pictures, as pairs and as groups. Read-only.

Counting rules (also shown in the app):

* Two or more people are together when they are in the **same photo**, or in the **same frame** of a
  video (being somewhere in the same video file is not enough).
* A photo counts once however many faces it has; a video counts once however many frames show them.
* **Copies** of one file (identical content) count once.
* Rejected or deleted faces, deleted or missing files, and photos excluded for a person do not count.
* **Days** are different calendar days with a **reliable** (camera) date; pictures whose date is only a
  guess are counted separately, and first/last together use reliable dates only.
* ``confirmed_only``: only faces you confirmed yourself; otherwise every face placed in a person (by you
  or by the app) counts. Both numbers are returned, so they are never confused.
* A picture's date is a property of the picture, not of the counting mode: the earliest camera date
  among its copies (guessed when none of its copies has a camera date).
* Crowds: a moment with more than MAX_PEOPLE_IN_MOMENT recognised people (counting every eligible face)
  is used for pairs but not for groups, in both modes.

Invariant (tested): for every pair and group, the confirmed-only count of pictures, photos, videos and
days never exceeds the all-faces count. Confirmed-only works on exactly the same moments, pictures and
dates, and only removes faces you did not confirm, so a count can only stay the same or go down.

This only describes who appears in pictures together. It says nothing about how people are related.
"""
from __future__ import annotations

import threading
from collections import defaultdict
from itertools import combinations

RELIABLE = ("exif", "container")
_FRAME = 0.005                 # seconds: the same frame of a video
GROUP_SIZES = (3, 4)           # groups are looked for among 3 and 4 people
MAX_PEOPLE_IN_MOMENT = 12      # a crowd larger than this adds no group combinations (it would add thousands)
SAMPLES = 6


def _all_moments(conn) -> list[tuple]:
    """Every moment with 2+ recognised people, computed once for both modes:
    (picture key, kind, reliable day, guessed, media id, quality, everyone, confirmed by you).
    ``everyone`` uses every eligible face (not rejected); ``confirmed`` is the subset you confirmed."""
    version = conn.execute("SELECT MAX(formula_version) FROM quality_scores").fetchone()[0]
    # One date per picture: the earliest camera date among its copies; guessed when no copy has one.
    dates: dict[str, tuple] = {}
    for kind, content, reliable, any_date in conn.execute(f"""
            SELECT kind, COALESCE(content_hash, 'm' || id),
                   MIN(CASE WHEN date_source IN ({','.join('?' * len(RELIABLE))}) THEN substr(captured_at, 1, 10) END),
                   MAX(captured_at IS NOT NULL)
            FROM media WHERE deleted_at IS NULL AND missing = 0 GROUP BY kind, COALESCE(content_hash, 'm' || id)""", RELIABLE):
        dates[f"{kind[0]}:{content}"] = (reliable, bool(any_date) and reliable is None)
    rows = conn.execute("""
        SELECT f.media_id, m.kind, f.timestamp, f.person_id, COALESCE(m.content_hash, 'm' || m.id), COALESCE(q.score, 0),
               (f.review_state = 'confirmed' AND f.manual = 1)
        FROM faces f JOIN media m ON m.id = f.media_id
        LEFT JOIN quality_scores q ON q.media_id = m.id AND q.formula_version = ?
        WHERE f.person_id IS NOT NULL AND f.deleted_at IS NULL AND f.review_state != 'rejected'
          AND m.deleted_at IS NULL AND m.missing = 0
          AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id = f.media_id AND e.person_id = f.person_id)
    """, (version,)).fetchall()
    everyone: dict[tuple, set] = defaultdict(set)
    confirmed: dict[tuple, set] = defaultdict(set)
    info: dict[tuple, tuple] = {}
    for media_id, kind, ts, pid, content, score, yours in rows:
        moment = (media_id, None if kind != "video" or ts is None else round(float(ts) / _FRAME))
        everyone[moment].add(pid)
        if yours:
            confirmed[moment].add(pid)
        picture = f"{kind[0]}:{content}"
        day, guessed = dates.get(picture, (None, False))
        info[moment] = (picture, kind, day, guessed, media_id, score)
    return [(*info[k], frozenset(p), frozenset(confirmed.get(k, ()))) for k, p in everyone.items() if len(p) > 1]


_MOMENTS: dict = {}


def _moments_cached(conn) -> list[tuple]:
    """The moments, shared by both modes and by pairs and groups (one database read per change)."""
    key = _key(conn, None)
    with _LOCK:
        hit = _MOMENTS.get("m")
        if hit and hit[0] == key:
            return hit[1]
    moments = _all_moments(conn)
    with _LOCK:
        _MOMENTS["m"] = (key, moments)
    return moments


def _accumulate(stats: dict, key, picture, kind, day, guessed, media_id, score):
    s = stats.get(key)
    if s is None:
        s = stats[key] = {"pictures": set(), "photos": 0, "videos": 0, "days": set(), "guessed": 0, "samples": []}
    if picture in s["pictures"]:
        return                                  # another frame of the same video, or a copy of the same file
    s["pictures"].add(picture)
    s["photos" if kind == "photo" else "videos"] += 1
    if day:
        s["days"].add(day)
    elif guessed:
        s["guessed"] += 1
    s["samples"].append((-(score or 0), media_id))


def _finish(s: dict) -> dict:
    days = sorted(s["days"])
    best = [m for _, m in sorted(s["samples"])]
    return {"pictures": len(s["pictures"]), "photos": s["photos"], "videos": s["videos"], "days": len(days),
            "guessed_pictures": s["guessed"], "first": days[0] if days else None, "last": days[-1] if days else None,
            "media_ids": best}


def compute(conn, *, confirmed_only: bool = False, what: str = "pairs") -> dict:
    """Every pair (``what='pairs'``), or every group of 3 or 4 people (``'groups'``), seen together."""
    out: dict = {}
    for picture, kind, day, guessed, media_id, score, everyone, confirmed in _moments_cached(conn):
        present = confirmed if confirmed_only else everyone
        if len(present) < 2:
            continue
        ordered = sorted(present)
        if what == "pairs":
            for pair in combinations(ordered, 2):
                _accumulate(out, pair, picture, kind, day, guessed, media_id, score)
        elif len(everyone) <= MAX_PEOPLE_IN_MOMENT and len(ordered) >= 3:   # crowd size from everyone, in both modes
            for size in GROUP_SIZES:
                for group in combinations(ordered, size):
                    _accumulate(out, group, picture, kind, day, guessed, media_id, score)
    return {k: _finish(v) for k, v in out.items()}


# -- cache -----------------------------------------------------------------------------------------------
_CACHE: dict = {}
_LOCK = threading.Lock()


def _key(conn, confirmed_only) -> tuple:
    """Cheap (indexed) signals of every change that can alter the answer: decisions, merges, moves,
    reviews and media deletions are audited; a deleted face changes its person's face count; new faces
    raise the highest id; files gone missing, date corrections and exclusions are counted directly."""
    one = lambda sql: conn.execute(sql).fetchone()[0]  # noqa: E731
    return (confirmed_only,
            one("SELECT COALESCE(MAX(id),0) FROM audit_log"),
            one("SELECT COALESCE(MAX(id),0) FROM faces"),
            one("SELECT COUNT(*) FROM faces"),
            one("SELECT COALESCE(SUM(face_count),0) || ':' || COUNT(*) FROM people"),
            one("SELECT COUNT(*) FROM media WHERE missing=1"),
            one("SELECT COUNT(*) FROM media WHERE deleted_at IS NOT NULL"),
            one("SELECT COALESCE(MAX(meta_version),0) || ':' || COALESCE(MAX(id),0) FROM media"),
            one("SELECT COUNT(*) FROM exclusions"))


def cached(conn, *, confirmed_only: bool = False, what: str = "pairs") -> dict:
    """Pairs or groups (computed only when asked for), kept until the library changes."""
    key = _key(conn, confirmed_only)
    with _LOCK:
        hit = _CACHE.get((confirmed_only, what))
        if hit and hit[0] == key:
            return hit[1]
    data = compute(conn, confirmed_only=confirmed_only, what=what)
    with _LOCK:
        _CACHE[(confirmed_only, what)] = (key, data)
    return data


# -- views -----------------------------------------------------------------------------------------------
def _people(conn) -> dict:
    return {r[0]: {"id": r[0], "name": (r[1] or "").strip() or f"Person {r[0]}", "named": bool((r[1] or "").strip()),
                   "face_id": r[2]} for r in conn.execute("SELECT id, name, representative_face_id FROM people WHERE face_count > 0")}


def _entry(members, stats, other_stats, people, samples=SAMPLES) -> dict:
    return {"people": [people[p] for p in members], **{k: v for k, v in stats.items() if k != "media_ids"},
            "media_ids": stats["media_ids"][:samples],
            # the other count (confirmed-only vs everything), so the two are never mixed up
            "other": {k: other_stats[k] for k in ("pictures", "days")} if other_stats else {"pictures": 0, "days": 0}}


def _sort_key(e):
    return (-e["days"], -e["pictures"], [p["id"] for p in e["people"]])


def listing(conn, *, kind: str = "pairs", min_days: int = 1, named_only: bool = False, confirmed_only: bool = False,
            offset: int = 0, limit: int = 30) -> dict:
    what = "pairs" if kind == "pairs" else "groups"
    memo_key = (_key(conn, confirmed_only), _key(conn, not confirmed_only), what, int(min_days), bool(named_only),
                conn.execute("SELECT COUNT(*) || ':' || COALESCE(SUM(LENGTH(name)),0) FROM people").fetchone()[0])
    with _LOCK:
        hit = _LISTS.get(memo_key)
    if hit is None:
        hit = _list(conn, what, min_days, named_only, confirmed_only)
        with _LOCK:
            _LISTS.clear()                           # one list at a time is enough (and bounds memory)
            _LISTS[memo_key] = hit
    return {"items": hit[offset:offset + limit], "total": len(hit), "kind": kind,
            "rules": {"min_days": min_days, "named_only": named_only, "confirmed_only": confirmed_only}}


_LISTS: dict = {}


def _list(conn, what: str, min_days: int, named_only: bool, confirmed_only: bool) -> list[dict]:
    source = cached(conn, confirmed_only=confirmed_only, what=what)
    other_source = cached(conn, confirmed_only=not confirmed_only, what=what)
    people = _people(conn)
    items = []
    for members, stats in source.items():
        if stats["days"] < min_days or any(p not in people for p in members):
            continue
        if named_only and not all(people[p]["named"] for p in members):
            continue
        items.append(_entry(members, stats, other_source.get(members), people))
    if what == "groups":
        items = _maximal(items)
    items.sort(key=_sort_key)
    return items


def _maximal(items: list[dict]) -> list[dict]:
    """Leave out a group of 3 when a group of 4 containing it was seen in exactly the same pictures
    (the 3 add nothing new); keep it when it also appears without the fourth person. Linear: each
    group of 4 marks its own four groups of 3."""
    by_set = {frozenset(p["id"] for p in e["people"]): e for e in items}
    covered: set = set()
    for members, e in by_set.items():
        if len(members) == 4:
            for sub in combinations(sorted(members), 3):
                sub = frozenset(sub)
                if sub in by_set and by_set[sub]["pictures"] == e["pictures"]:
                    covered.add(sub)
    return [e for members, e in by_set.items() if members not in covered]


def for_person(conn, person_id: int, *, min_days: int = 1, confirmed_only: bool = False, limit: int = 20) -> dict:
    pairs = cached(conn, confirmed_only=confirmed_only)
    other = cached(conn, confirmed_only=not confirmed_only)
    people = _people(conn)
    items = []
    for (a, b), stats in pairs.items():
        if person_id not in (a, b) or stats["days"] < min_days:
            continue
        partner = b if a == person_id else a
        if partner not in people:
            continue
        e = _entry((partner,), stats, other.get((a, b)), people, samples=4)
        e["person"] = e.pop("people")[0]
        items.append(e)
    items.sort(key=lambda e: (-e["days"], -e["pictures"], e["person"]["id"]))
    return {"items": items[:limit], "total": len(items),
            "rules": {"min_days": min_days, "confirmed_only": confirmed_only}}


def detail(conn, members: list[int], *, confirmed_only: bool = False, samples: int = 24) -> dict | None:
    key = tuple(sorted(set(int(m) for m in members)))
    if len(key) < 2:
        return None
    what = "pairs" if len(key) == 2 else "groups"
    source = cached(conn, confirmed_only=confirmed_only, what=what)
    other_source = cached(conn, confirmed_only=not confirmed_only, what=what)
    stats = source.get(key)
    people = _people(conn)
    if stats is None or any(p not in people for p in key):
        return {"people": [people.get(p, {"id": p, "name": f"Person {p}", "named": False, "face_id": None}) for p in key],
                "pictures": 0, "photos": 0, "videos": 0, "days": 0, "guessed_pictures": 0, "first": None, "last": None,
                "media_ids": [], "other": {"pictures": 0, "days": 0}}
    return _entry(key, stats, other_source.get(key), people, samples=samples)
