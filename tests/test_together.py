"""Frequently together: counting rules for pairs and groups, filters, confirmed-only, read-only, cache."""
import sqlite3

import pytest

from backend import together as tg


def _fingerprint(services):
    with sqlite3.connect(services.db.path) as conn:
        return {t: conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall() for t in ("faces", "people", "media", "audit_log")}


def _photo(lib, services, when="2024-03-01T10:00:00", source="exif", kind="photo", content=None):
    m = lib.media(kind, captured_at=when)
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET captured_at=?, date_source=?, content_hash=? WHERE id=?", (when, source, content, m))
    return m


@pytest.fixture
def world(lib, services):
    tg._CACHE.clear()
    tg._LISTS.clear()
    ids = {n: lib.person(n) for n in ("Anna", "Bob", "Cat", "Dan")}
    ids["x"] = lib.person()                                         # unnamed
    for n in ("Anna", "Bob", "Cat", "Dan"):
        lib.faces_of(n.lower(), ids[n], 1)
    lib.refresh()
    return ids


def put(lib, media, *people, ts=None, review="unreviewed", manual=0):
    return [lib.face(media, lib.vector(f"p{p}"), p, review=review, manual=manual, timestamp=ts) for p in people]


def pair(services, a, b, **kw):
    with services.db.connect() as conn:
        return tg.compute(conn, **kw).get(tuple(sorted((a, b))))


def test_photo_counts_once_with_days_and_reliable_first_last(world, lib, services):
    A, B = world["Anna"], world["Bob"]
    m = _photo(lib, services, "2024-03-01T10:00:00")
    put(lib, m, A, B, A)                                           # Anna twice in one photo: still one photo
    put(lib, _photo(lib, services, "2024-03-01T18:00:00"), A, B)    # same day
    put(lib, _photo(lib, services, "2024-05-02T10:00:00"), A, B)
    put(lib, _photo(lib, services, "2026-11-19T10:00:00", "mtime"), A, B)   # guessed date
    e = pair(services, A, B)
    assert (e["pictures"], e["photos"], e["videos"], e["days"], e["guessed_pictures"]) == (4, 4, 0, 2, 1)
    assert (e["first"], e["last"]) == ("2024-03-01", "2024-05-02")


def test_video_needs_the_same_frame_and_counts_once(world, lib, services):
    A, B = world["Anna"], world["Bob"]
    v = _photo(lib, services, kind="video")
    put(lib, v, A, ts=1.0)
    put(lib, v, B, ts=7.0)
    assert pair(services, A, B) is None                            # same video, never the same frame
    put(lib, v, B, ts=1.0)
    put(lib, v, A, ts=2.0)
    put(lib, v, B, ts=2.0)                                         # two shared frames
    e = pair(services, A, B)
    assert (e["pictures"], e["videos"]) == (1, 1)


def test_copies_of_one_file_count_once(world, lib, services):
    A, B = world["Anna"], world["Bob"]
    for _ in range(3):
        put(lib, _photo(lib, services, content="same-bytes"), A, B)
    assert pair(services, A, B)["pictures"] == 1


def test_rejected_deleted_excluded_and_missing_do_not_count(world, lib, services):
    A, B = world["Anna"], world["Bob"]
    ms = [_photo(lib, services) for _ in range(5)]
    faces = [put(lib, m, A, B) for m in ms]
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='rejected' WHERE id=?", (faces[0][0],))
        conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (faces[1][1],))
        conn.execute("INSERT INTO exclusions(person_id, media_id) VALUES (?,?)", (A, ms[2]))
        conn.execute("UPDATE media SET missing=1 WHERE id=?", (ms[3],))
    assert pair(services, A, B)["pictures"] == 1


def test_confirmed_only_and_both_numbers_are_returned(world, lib, services, client):
    A, B = world["Anna"], world["Bob"]
    put(lib, _photo(lib, services), A, B, review="confirmed", manual=1)
    put(lib, _photo(lib, services, "2024-04-01T10:00:00"), A, B)                      # suggestions
    put(lib, _photo(lib, services, "2024-04-02T10:00:00"), A, B, review="confirmed", manual=0)   # automatic
    assert pair(services, A, B)["pictures"] == 3
    assert pair(services, A, B, confirmed_only=True)["pictures"] == 1
    items = client.get("/api/together", params={"confirmed_only": True}).json()["items"]
    assert items[0]["pictures"] == 1 and items[0]["other"] == {"pictures": 3, "days": 3}


def test_groups_of_three_and_four_and_the_redundant_three_is_hidden(world, lib, services, client):
    A, B, C, D = (world[n] for n in ("Anna", "Bob", "Cat", "Dan"))
    for day in range(1, 3):
        put(lib, _photo(lib, services, f"2024-06-0{day}T10:00:00"), A, B, C, D)
    put(lib, _photo(lib, services, "2024-06-05T10:00:00"), A, B, C)       # the three also without Dan
    groups = client.get("/api/together", params={"kind": "groups"}).json()["items"]
    sets = {frozenset(p["id"] for p in g["people"]): g for g in groups}
    assert sets[frozenset({A, B, C, D})]["pictures"] == 2
    assert sets[frozenset({A, B, C})]["pictures"] == 3                     # kept: seen without Dan too
    assert frozenset({A, B, D}) not in sets                                # same pictures as the four: hidden


def test_crowds_add_pairs_but_no_group_explosion(world, lib, services):
    crowd = [lib.person(f"C{i}") for i in range(tg.MAX_PEOPLE_IN_MOMENT + 1)]
    put(lib, _photo(lib, services), *crowd)
    with services.db.connect() as conn:
        assert len(tg.compute(conn, what="pairs")) >= 78
        assert tg.compute(conn, what="groups") == {}


def test_filters_named_only_and_min_days(world, lib, services, client):
    A, B, X = world["Anna"], world["Bob"], world["x"]
    for day in range(1, 4):
        put(lib, _photo(lib, services, f"2024-07-0{day}T10:00:00"), A, B)
    put(lib, _photo(lib, services, "2024-07-09T10:00:00"), A, X)
    lib.refresh()                                                          # (the app refreshes face counts itself)
    def names(**params):
        return [{p["name"] for p in e["people"]} for e in client.get("/api/together", params=params).json()["items"]]
    assert {"Anna", "Bob"} in names() and any("Person" in " ".join(n) for n in names())
    assert names(named_only=True) == [{"Anna", "Bob"}]
    assert names(min_days=2) == [{"Anna", "Bob"}]
    assert names(min_days=4) == []


def test_person_section_and_detail(world, lib, services, client):
    A, B, C = world["Anna"], world["Bob"], world["Cat"]
    for day in range(1, 4):
        put(lib, _photo(lib, services, f"2024-08-0{day}T10:00:00"), A, B)
    put(lib, _photo(lib, services, "2024-08-09T10:00:00"), A, C)
    mine = client.get(f"/api/people/{A}/together").json()["items"]
    assert [e["person"]["name"] for e in mine] == ["Bob", "Cat"] and mine[0]["days"] == 3
    d = client.get("/api/together/detail", params={"people": f"{B},{A}"}).json()
    assert d["pictures"] == 3 and len(d["media_ids"]) == 3
    assert client.get("/api/together/detail", params={"people": f"{A}"}).status_code == 400
    assert client.get("/api/people/999999/together").status_code == 404
    assert client.get("/api/together", params={"kind": "triples"}).status_code == 400


def test_samples_are_the_clearest_pictures(world, lib, services):
    A, B = world["Anna"], world["Bob"]
    low, high = _photo(lib, services), _photo(lib, services)
    put(lib, low, A, B)
    put(lib, high, A, B)
    with services.db.connect() as conn:
        conn.execute("INSERT INTO quality_scores(media_id, formula_version, score, breakdown) VALUES (?,1,0.2,'{}'),(?,1,0.9,'{}')",
                     (low, high))
    assert pair(services, A, B)["media_ids"] == [high, low]


def test_never_changes_anything(world, lib, services, client):
    put(lib, _photo(lib, services), world["Anna"], world["Bob"])
    before = _fingerprint(services)
    client.get("/api/together")
    client.get("/api/together", params={"kind": "groups", "confirmed_only": True})
    client.get(f"/api/people/{world['Anna']}/together")
    client.get("/api/together/detail", params={"people": f"{world['Anna']},{world['Bob']}"})
    assert _fingerprint(services) == before


def test_cache_follows_changes(world, lib, services, client):
    A, B, C = world["Anna"], world["Bob"], world["Cat"]
    put(lib, _photo(lib, services), A, B)
    assert client.get("/api/together").json()["total"] == 1
    put(lib, _photo(lib, services), A, C)                                  # new faces from a scan
    assert client.get("/api/together").json()["total"] == 2
    services.library.merge_people(C, B)                                    # audited merge
    items = client.get("/api/together").json()["items"]
    assert len(items) == 1 and items[0]["pictures"] == 2


# -- invariant: confirmed-only never exceeds all faces (pairs and groups; pictures, photos, videos, days) --------
FIELDS = ("pictures", "photos", "videos", "days")


def _assert_invariant(services):
    with services.db.connect() as conn:
        for what in ("pairs", "groups"):
            everyone = tg.compute(conn, confirmed_only=False, what=what)
            mine = tg.compute(conn, confirmed_only=True, what=what)
            for key, stats in mine.items():
                assert key in everyone, (what, key)
                for field in FIELDS:
                    assert stats[field] <= everyone[key][field], (what, key, field, stats[field], everyone[key][field])


def test_crowd_rule_is_the_same_in_both_modes(world, lib, services):
    """A photo with 13 recognised people (only 4 confirmed) is a crowd in both modes: no groups from it."""
    A, B, C, D = (world[n] for n in ("Anna", "Bob", "Cat", "Dan"))
    extras = [lib.person(f"E{i}") for i in range(tg.MAX_PEOPLE_IN_MOMENT - 3)]
    m = _photo(lib, services)
    put(lib, m, A, B, C, D, review="confirmed", manual=1)
    put(lib, m, *extras)                                                   # suggestions only
    with services.db.connect() as conn:
        assert tg.compute(conn, confirmed_only=False, what="groups") == {}
        assert tg.compute(conn, confirmed_only=True, what="groups") == {}  # was 5 groups before the fix
        assert tg.compute(conn, confirmed_only=True, what="pairs")[(A, B)]["pictures"] == 1   # pairs still count
    _assert_invariant(services)


def test_a_pictures_date_does_not_depend_on_the_mode(world, lib, services):
    """Copies of one picture with different dates: the picture's date is the earliest camera date of its
    copies, in both modes, so confirmed-only can never gain a day."""
    A, B = world["Anna"], world["Bob"]
    reliable = _photo(lib, services, "2024-01-05T10:00:00", "exif", content="dup")
    guessed = _photo(lib, services, "2026-11-19T10:00:00", "mtime", content="dup")
    put(lib, guessed, A, B, review="confirmed", manual=1)                 # you confirmed them in the guessed copy
    put(lib, reliable, A, B)                                              # the app placed them in the camera copy
    with services.db.connect() as conn:
        for confirmed_only in (False, True):
            e = tg.compute(conn, confirmed_only=confirmed_only)[(A, B)]
            assert (e["pictures"], e["days"], e["first"], e["guessed_pictures"]) == (1, 1, "2024-01-05", 0)
    _assert_invariant(services)


def test_invariant_holds_on_a_random_library(world, lib, services):
    import random
    rng = random.Random(20261119)
    people = [world[n] for n in ("Anna", "Bob", "Cat", "Dan")] + [lib.person(f"R{i}") for i in range(16)]
    for i in range(160):
        kind = "video" if rng.random() < 0.25 else "photo"
        source = rng.choice(["exif", "exif", "container", "filename", "mtime"])
        when = f"20{rng.randint(15, 25):02d}-{rng.randint(1, 12):02d}-{rng.randint(1, 28):02d}T10:00:00"
        m = _photo(lib, services, when, source, kind=kind, content=f"c{rng.randint(0, 120)}" if rng.random() < 0.3 else None)
        crowd = rng.sample(people, rng.choice([2, 3, 3, 4, 5, 8, 13, 15]))
        for p in crowd:
            mine = rng.random() < 0.5
            ts = float(rng.choice([1, 2, 3])) if kind == "video" else None
            state = rng.choice(["unreviewed", "confirmed", "rejected"]) if not mine else "confirmed"
            f = lib.face(m, lib.vector(f"p{p}"), p, review=state, manual=int(mine), timestamp=ts)
            if rng.random() < 0.05:
                with services.db.connect() as conn:
                    conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (f,))
        if rng.random() < 0.05:
            with services.db.connect() as conn:
                conn.execute("INSERT OR IGNORE INTO exclusions(person_id, media_id) VALUES (?,?)", (crowd[0], m))
    lib.refresh()
    with services.db.connect() as conn:
        assert tg.compute(conn, confirmed_only=True, what="groups")          # the test really covers groups
    _assert_invariant(services)
