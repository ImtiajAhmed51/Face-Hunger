"""People connections: who appears together in your photos and videos. Read-only.

Counting rules (shown to the user, so the numbers can be checked):

* Two people appear together when both are in the **same photo**, or in the **same moment of a video**
  (the same frame). Merely being somewhere in the same video file does not count.
* Faces you rejected or deleted, deleted or missing files, and photos you excluded for a person do not
  count.
* Copies of one picture (identical files) count once; "days" counts different calendar days.
* ``confirmed_only`` uses only faces confirmed by you.
* Every count is split into photos and videos (a video counts once, however many frames show the two).
  ``media="photos"`` or ``"videos"`` counts only that kind; the default counts both.

These are visual co-appearances only. They say nothing about how people are related.
"""
from __future__ import annotations

import threading
from collections import defaultdict
from itertools import combinations

_VIDEO_FRAME = 0.005          # seconds: the same frame of a video
MEDIA = ("all", "photos", "videos")


def _display(name, pid):
    return (name or "").strip() or f"Person {pid}"


def _moments(conn, confirmed_only: bool, media: str = "all"):
    """Every moment with 2+ people: (picture key, day, media id, is video, set of person ids)."""
    state = "f.review_state='confirmed' AND f.manual=1" if confirmed_only else "f.review_state!='rejected'"
    kind = {"photos": "AND m.kind != 'video'", "videos": "AND m.kind = 'video'"}.get(media, "")
    rows = conn.execute(f"""
        SELECT f.media_id, m.kind, f.timestamp, f.person_id, COALESCE(m.content_hash, 'm' || m.id),
               substr(m.captured_at, 1, 10), COALESCE(m.date_source, '')
        FROM faces f JOIN media m ON m.id = f.media_id
        WHERE f.person_id IS NOT NULL AND f.deleted_at IS NULL AND {state}
          AND m.deleted_at IS NULL AND m.missing = 0 {kind}
          AND NOT EXISTS (SELECT 1 FROM exclusions e WHERE e.media_id = f.media_id AND e.person_id = f.person_id)
    """).fetchall()
    groups: dict[tuple, set] = defaultdict(set)
    info: dict[tuple, tuple] = {}
    for media_id, kind, ts, pid, picture, day, source in rows:
        moment = (media_id, None if kind != "video" or ts is None else round(float(ts) / _VIDEO_FRAME))
        groups[moment].add(pid)
        info[moment] = (picture, day if source not in ("mtime",) else None, media_id, kind == "video")
    return [(*info[k], people) for k, people in groups.items() if len(people) > 1]


def compute(conn, *, confirmed_only: bool = False, media: str = "all") -> dict:
    """All pairs: {(a, b): {"pictures": n, "photos": n, "videos": n, "days": n, "first": day, "last": day,
    "media": [ids]}}. ``pictures`` = photos + videos."""
    pairs: dict[tuple, dict] = {}
    seen_picture: dict[tuple, set] = defaultdict(set)
    seen_days: dict[tuple, set] = defaultdict(set)
    for picture, day, media_id, is_video, people in _moments(conn, confirmed_only, media):
        for a, b in combinations(sorted(people), 2):
            key = (a, b)
            entry = pairs.setdefault(key, {"pictures": 0, "photos": 0, "videos": 0, "media": []})
            if picture in seen_picture[key]:
                continue                       # a copy of a picture (or another frame of it) already counted
            seen_picture[key].add(picture)
            entry["pictures"] += 1
            entry["videos" if is_video else "photos"] += 1
            if len(entry["media"]) < 400:
                entry["media"].append(media_id)
            if day:
                seen_days[key].add(day)
    for key, entry in pairs.items():
        days = sorted(seen_days[key])
        entry.update(days=len(days), first=days[0] if days else None, last=days[-1] if days else None)
    return pairs


_CACHE: dict = {}
_LOCK = threading.Lock()


def _key(conn, confirmed_only):
    one = lambda sql: conn.execute(sql).fetchone()[0]  # noqa: E731
    return (confirmed_only, one("SELECT COALESCE(MAX(id),0) FROM audit_log"), one("SELECT COALESCE(MAX(id),0) FROM faces"),
            one("SELECT COUNT(*) FROM faces WHERE deleted_at IS NULL"), one("SELECT COALESCE(SUM(face_count),0) FROM people"),
            one("SELECT COUNT(*) FROM media WHERE deleted_at IS NULL AND missing=0"), one("SELECT COUNT(*) FROM exclusions"))


def cached_pairs(conn, *, confirmed_only: bool = False, media: str = "all") -> dict:
    media = media if media in MEDIA else "all"
    key = _key(conn, confirmed_only)
    with _LOCK:
        hit = _CACHE.get((confirmed_only, media))
        if hit and hit[0] == key:
            return hit[1]
    pairs = compute(conn, confirmed_only=confirmed_only, media=media)
    with _LOCK:
        _CACHE[(confirmed_only, media)] = (key, pairs)
    return pairs


def graph(conn, *, min_together: int = 3, max_people: int = 60, named_only: bool = False,
          confirmed_only: bool = False, focus: int | None = None, media: str = "all") -> dict:
    """The strongest connections as a graph: people (nodes) and how often they appear together (links).
    ``focus``: only that person and the people they appear with (and the links among those)."""
    media = media if media in MEDIA else "all"
    pairs = cached_pairs(conn, confirmed_only=confirmed_only, media=media)
    people = {r[0]: r for r in conn.execute(
        "SELECT id, name, representative_face_id, face_count FROM people WHERE face_count > 0")}
    named = {pid for pid, r in people.items() if (r[1] or "").strip()}
    links = [(a, b, e) for (a, b), e in pairs.items()
             if e["pictures"] >= min_together and a in people and b in people
             and (not named_only or (a in named and b in named))]
    if focus is not None:
        around = {focus} | {b if a == focus else a for a, b, _ in links if focus in (a, b)}
        links = [(a, b, e) for a, b, e in links if a in around and b in around]
    strength: dict[int, int] = defaultdict(int)
    split: dict[int, list] = defaultdict(lambda: [0, 0])
    for a, b, e in links:
        strength[a] += e["pictures"]
        strength[b] += e["pictures"]
        for p in (a, b):
            split[p][0] += e["photos"]
            split[p][1] += e["videos"]
    chosen = sorted(strength, key=lambda p: (-strength[p], p))[:max(2, max_people)]
    if focus is not None and focus in people and focus not in chosen:
        chosen = [focus] + chosen[:-1]
    keep = set(chosen)
    links = [(a, b, e) for a, b, e in links if a in keep and b in keep]
    degree: dict[int, int] = defaultdict(int)
    for a, b, _ in links:
        degree[a] += 1
        degree[b] += 1
    nodes = [{"id": p, "name": _display(people[p][1], p), "named": p in named, "face_id": people[p][2],
              "faces": people[p][3], "together": strength[p], "together_photos": split[p][0], "together_videos": split[p][1],
              "connections": degree[p]} for p in chosen if degree[p] or p == focus]
    out_links = sorted(({"a": a, "b": b, "pictures": e["pictures"], "photos": e["photos"], "videos": e["videos"],
                         "days": e["days"], "first": e["first"], "last": e["last"]}
                        for a, b, e in links), key=lambda l: -l["pictures"])
    return {"nodes": nodes, "links": out_links,
            "totals": {"pairs": sum(1 for e in pairs.values() if e["pictures"] >= min_together), "all_pairs": len(pairs)},
            "rules": {"min_together": min_together, "named_only": named_only, "confirmed_only": confirmed_only,
                      "max_people": max_people, "focus": focus, "media": media}}


def pair(conn, a: int, b: int, *, confirmed_only: bool = False, limit: int = 24, media: str = "all") -> dict:
    """Details of one connection: counts and the clearest pictures of the two together."""
    a, b = sorted((int(a), int(b)))
    entry = cached_pairs(conn, confirmed_only=confirmed_only, media=media).get((a, b))
    names = {r[0]: _display(r[1], r[0]) for r in conn.execute("SELECT id, name FROM people WHERE id IN (?,?)", (a, b))}
    if not entry:
        return {"a": a, "b": b, "names": names, "pictures": 0, "photos": 0, "videos": 0, "days": 0, "first": None, "last": None,
                "media_ids": []}
    media = entry["media"]
    ph = ",".join("?" * len(media))
    best = [r[0] for r in conn.execute(f"""SELECT m.id FROM media m LEFT JOIN quality_scores q ON q.media_id=m.id
            AND q.formula_version=(SELECT MAX(formula_version) FROM quality_scores)
            WHERE m.id IN ({ph}) ORDER BY m.kind='video', COALESCE(q.score,0) DESC, m.id DESC LIMIT ?""", (*media, limit))]
    return {"a": a, "b": b, "names": names, "pictures": entry["pictures"], "photos": entry["photos"], "videos": entry["videos"],
            "days": entry["days"],
            "first": entry["first"], "last": entry["last"], "media_ids": best, "all_media_ids": media}
