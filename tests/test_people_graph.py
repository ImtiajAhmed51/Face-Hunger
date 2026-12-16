"""People connection graph: counting rules, options, and that nothing is ever changed."""
import sqlite3

import pytest

from backend import people_graph


def _fingerprint(services):
    with sqlite3.connect(services.db.path) as conn:
        return {t: conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall() for t in ("faces", "people", "media", "audit_log")}


@pytest.fixture
def world(lib, services):
    people_graph._CACHE.clear()
    anna, bob, cat = lib.person("Anna"), lib.person("Bob"), lib.person()
    for p, name in ((anna, "anna"), (bob, "bob"), (cat, "cat")):
        lib.faces_of(name, p, 2)
    photos = []
    for day in range(1, 5):                         # Anna and Bob in 4 photos on 4 days
        m = lib.media(captured_at=f"2024-03-0{day}T10:00:00")
        lib.face(m, lib.vector("anna"), anna)
        lib.face(m, lib.vector("bob"), bob)
        photos.append(m)
    lib.refresh()
    return {"anna": anna, "bob": bob, "cat": cat, "photos": photos}


def _pair(services, a, b, **kw):
    with services.db.connect() as conn:
        return people_graph.compute(conn, **kw).get(tuple(sorted((a, b))))


def test_same_photo_counts_with_days_and_dates(world, services):
    e = _pair(services, world["anna"], world["bob"])
    assert e["pictures"] == 4 and e["days"] == 4
    assert (e["first"], e["last"]) == ("2024-03-01", "2024-03-04")


def test_video_counts_only_the_same_frame(world, lib, services):
    video = lib.media("video", captured_at="2024-05-01T10:00:00")
    lib.face(video, lib.vector("anna"), world["anna"], timestamp=1.0, track_id=1)
    lib.face(video, lib.vector("cat"), world["cat"], timestamp=9.0, track_id=2)        # different moment
    assert _pair(services, world["anna"], world["cat"]) is None
    lib.face(video, lib.vector("cat"), world["cat"], timestamp=1.0, track_id=3)        # same frame
    assert _pair(services, world["anna"], world["cat"])["pictures"] == 1


def test_rejected_and_deleted_faces_and_excluded_photos_do_not_count(world, services):
    a_faces = [r["id"] for r in services.db.all(
        "SELECT id FROM faces WHERE person_id=? AND media_id IN (?,?,?)", (world["anna"], *world["photos"][:3]))]
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='rejected' WHERE id=?", (a_faces[0],))
        conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (a_faces[1],))
        conn.execute("INSERT INTO exclusions(person_id, media_id) VALUES (?,?)", (world["anna"], world["photos"][2]))
    assert _pair(services, world["anna"], world["bob"])["pictures"] == 1


def test_copies_of_one_picture_count_once(world, lib, services):
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET content_hash='same' WHERE id IN (?,?)", tuple(world["photos"][:2]))
    assert _pair(services, world["anna"], world["bob"])["pictures"] == 3


def test_confirmed_only_uses_only_your_confirmations(world, services):
    assert _pair(services, world["anna"], world["bob"], confirmed_only=True) is None
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='confirmed', manual=1 WHERE media_id=?", (world["photos"][0],))
    assert _pair(services, world["anna"], world["bob"], confirmed_only=True)["pictures"] == 1


def test_graph_options_named_only_min_and_focus(world, lib, client):
    m = lib.media(captured_at="2024-06-01T10:00:00")
    lib.face(m, lib.vector("anna"), world["anna"])
    lib.face(m, lib.vector("cat"), world["cat"])
    g = client.get("/api/people-graph", params={"min_together": 1}).json()
    assert {n["id"] for n in g["nodes"]} == {world["anna"], world["bob"], world["cat"]}
    assert g["links"][0]["pictures"] == 4                                  # strongest first
    g = client.get("/api/people-graph", params={"min_together": 1, "named_only": True}).json()
    assert {n["id"] for n in g["nodes"]} == {world["anna"], world["bob"]}
    g = client.get("/api/people-graph", params={"min_together": 2}).json()
    assert len(g["links"]) == 1
    g = client.get("/api/people-graph", params={"min_together": 1, "focus": world["cat"]}).json()
    assert {n["id"] for n in g["nodes"]} == {world["anna"], world["cat"]}
    assert client.get("/api/people-graph", params={"focus": 99999}).status_code == 404


def test_pair_details(world, client):
    p = client.get("/api/people-graph/pair", params={"a": world["bob"], "b": world["anna"]}).json()
    assert p["pictures"] == 4 and p["days"] == 4 and sorted(p["media_ids"]) == sorted(world["photos"])
    assert p["names"][str(world["anna"])] == "Anna"
    assert client.get("/api/people-graph/pair", params={"a": 1, "b": 1}).status_code == 400


def test_never_changes_anything(world, client, services):
    before = _fingerprint(services)
    client.get("/api/people-graph", params={"min_together": 1})
    client.get("/api/people-graph/pair", params={"a": world["anna"], "b": world["bob"]})
    assert _fingerprint(services) == before


def test_cache_follows_changes(world, services, lib):
    with services.db.connect() as conn:
        first = people_graph.cached_pairs(conn)
        assert people_graph.cached_pairs(conn) is first
    services.library.merge_people(world["cat"], world["bob"])            # audited change
    with services.db.connect() as conn:
        assert people_graph.cached_pairs(conn) is not first


def _with_video(world, lib):
    video = lib.media("video", captured_at="2024-05-01T10:00:00")             # Anna and Bob in one video frame
    lib.face(video, lib.vector("anna"), world["anna"], timestamp=2.0, track_id=1)
    lib.face(video, lib.vector("bob"), world["bob"], timestamp=2.0, track_id=2)
    lib.face(video, lib.vector("anna"), world["anna"], timestamp=7.0, track_id=1)  # another shared frame: still one video
    lib.face(video, lib.vector("bob"), world["bob"], timestamp=7.0, track_id=2)
    return video


def test_counts_are_split_into_photos_and_videos(world, lib, services):
    _with_video(world, lib)
    e = _pair(services, world["anna"], world["bob"])
    assert (e["pictures"], e["photos"], e["videos"]) == (5, 4, 1)
    assert e["days"] == 5


def test_media_option_counts_only_that_kind(world, lib, services):
    video = _with_video(world, lib)
    photos = _pair(services, world["anna"], world["bob"], media="photos")
    assert (photos["pictures"], photos["photos"], photos["videos"], photos["days"]) == (4, 4, 0, 4)
    videos = _pair(services, world["anna"], world["bob"], media="videos")
    assert (videos["pictures"], videos["photos"], videos["videos"], videos["days"]) == (1, 0, 1, 1)
    assert videos["media"] == [video] and videos["first"] == "2024-05-01"


def test_graph_and_pair_report_photos_and_videos(world, lib, client):
    video = _with_video(world, lib)
    g = client.get("/api/people-graph", params={"min_together": 1}).json()
    link = g["links"][0]
    assert (link["pictures"], link["photos"], link["videos"]) == (5, 4, 1)
    anna = next(n for n in g["nodes"] if n["id"] == world["anna"])
    assert anna["together"] == anna["together_photos"] + anna["together_videos"] == 5
    assert g["rules"]["media"] == "all"
    v = client.get("/api/people-graph", params={"min_together": 1, "media": "videos"}).json()
    assert [(l["pictures"], l["videos"]) for l in v["links"]] == [(1, 1)]
    p = client.get("/api/people-graph/pair", params={"a": world["anna"], "b": world["bob"], "media": "videos"}).json()
    assert (p["pictures"], p["videos"], p["media_ids"]) == (1, 1, [video])
    assert client.get("/api/people-graph", params={"media": "films"}).status_code == 422


def test_default_counts_are_unchanged_by_the_split(world, lib, services):
    _with_video(world, lib)
    with services.db.connect() as conn:
        everything = people_graph.compute(conn)
        assert everything == people_graph.compute(conn, media="all")
        photos, videos = people_graph.compute(conn, media="photos"), people_graph.compute(conn, media="videos")
    for key, e in everything.items():
        assert e["pictures"] == e["photos"] + e["videos"]
        assert e["photos"] == photos.get(key, {}).get("pictures", 0) and e["videos"] == videos.get(key, {}).get("pictures", 0)
