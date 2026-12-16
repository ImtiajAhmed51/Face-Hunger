"""Person timeline: reliable vs guessed dates, per-year/month counts, faces per year, gaps, events,
the cache, and that nothing is ever changed."""
import sqlite3

import pytest

from backend import person_timeline as pt


def _fingerprint(services):
    with sqlite3.connect(services.db.path) as conn:
        return {t: conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall() for t in ("faces", "people", "media", "events", "audit_log")}


def _media(lib, services, when, source, kind="photo"):
    m = lib.media(kind, captured_at=when)
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET captured_at=?, date_source=? WHERE id=?", (when, source, m))
    return m


@pytest.fixture
def anna(lib, services):
    pt._CACHE.clear()
    pid = lib.person("Anna")
    made = {}
    for key, when, source, kind in [
        ("p2018a", "2018-03-10T10:00:00", "exif", "photo"),
        ("p2018b", "2018-03-12T10:00:00", "exif", "photo"),
        ("v2018", "2018-07-01T10:00:00", "container", "video"),
        ("p2021", "2021-12-24T10:00:00", "exif", "photo"),          # 2019-2020: a gap
        ("g2023", "2023-05-05T10:00:00", "mtime", "photo"),         # guessed
        ("g2016", "2016-01-01T10:00:00", "filename", "photo"),      # guessed, before the first reliable year
        ("undated", None, None, "photo"),
    ]:
        m = _media(lib, services, when, source, kind)
        made[key] = m
        made[key + "_face"] = lib.face(m, lib.vector("anna"), pid, quality=0.6)
    lib.refresh([pid])
    return {"id": pid, **made}


def _timeline(client, pid):
    r = client.get(f"/api/people/{pid}/timeline")
    assert r.status_code == 200, r.text
    return r.json()


def test_totals_split_reliable_guessed_undated(anna, client):
    t = _timeline(client, anna["id"])
    assert t["totals"] == {"media": 7, "photos": 6, "videos": 1, "reliable": 4, "guessed": 2, "undated": 1}


def test_first_and_last_seen_use_reliable_dates_only(anna, client):
    t = _timeline(client, anna["id"])
    assert (t["first_seen"], t["last_seen"]) == ("2018-03-10", "2021-12-24")
    assert t["guessed_span"] == {"first": "2016-01-01", "last": "2023-05-05"}
    assert t["first_picture"]["media_id"] == anna["p2018a"] and t["last_picture"]["media_id"] == anna["p2021"]


def test_years_months_and_gaps(anna, client):
    t = _timeline(client, anna["id"])
    years = {y["year"]: y for y in t["years"]}
    assert sorted(years) == list(range(2016, 2024))                      # every year in range, none skipped
    y = years[2018]
    assert (y["photos"], y["videos"], y["reliable"], y["guessed"]) == (2, 1, 3, 0)
    assert y["months"][2]["reliable"] == 2 and y["months"][6]["videos"] == 1     # March, July
    assert years[2023]["guessed"] == 1 and years[2023]["reliable"] == 0
    assert t["gaps"] == [{"from": 2019, "to": 2020}]                     # inside the reliable span only
    assert years[2016]["gap"] is False and years[2023]["gap"] is False


def test_face_per_year_prefers_your_confirmations_then_reliable_then_clearer(anna, lib, client, services):
    pid = anna["id"]
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET quality=0.99 WHERE id=?", (anna["p2018b_face"],))
    assert _timeline(client, pid)["years"][2]["face"]["face_id"] == anna["p2018b_face"]       # clearest
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='confirmed', manual=0 WHERE id=?", (anna["v2018_face"],))
    pt._CACHE.clear()
    assert _timeline(client, pid)["years"][2]["face"]["face_id"] == anna["v2018_face"]        # automatic confirmation
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='confirmed', manual=1 WHERE id=?", (anna["p2018a_face"],))
    pt._CACHE.clear()
    face = _timeline(client, pid)["years"][2]["face"]
    assert face == {"face_id": anna["p2018a_face"], "confirmed_by_you": True, "reliable_date": True}


def test_rejected_deleted_excluded_and_removed_pictures_do_not_count(anna, client, services):
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='rejected' WHERE id=?", (anna["p2018a_face"],))
        conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (anna["p2018b_face"],))
        conn.execute("INSERT INTO exclusions(person_id, media_id) VALUES (?,?)", (anna["id"], anna["v2018"]))
        conn.execute("UPDATE media SET missing=1 WHERE id=?", (anna["g2023"],))
    t = _timeline(client, anna["id"])
    assert t["totals"]["media"] == 3 and t["first_seen"] == "2021-12-24"


def test_events_are_linked_with_their_reliability(anna, client, services):
    with services.db.connect() as conn:
        e1 = conn.execute("INSERT INTO events(name, start_at, end_at, item_count) VALUES ('Spring trip','2018-03-10','2018-03-12',5)").lastrowid
        e2 = conn.execute("INSERT INTO events(name, start_at, end_at, item_count) VALUES ('Old files','2023-05-05','2023-05-05',2)").lastrowid
        conn.executemany("INSERT INTO event_media(media_id, event_id) VALUES (?,?)",
                         [(anna["p2018a"], e1), (anna["p2018b"], e1), (anna["g2023"], e2)])
    events = {e["name"]: e for e in _timeline(client, anna["id"])["events"]}
    assert events["Spring trip"]["with_person"] == 2 and events["Spring trip"]["reliable_dates"] is True
    assert events["Old files"]["reliable_dates"] is False
    assert list(events) == ["Old files", "Spring trip"]                  # newest first


def test_suspect_camera_dates_are_flagged(lib, services, client):
    pt._CACHE.clear()
    pid = lib.person("Ben")
    for when in ("2000-01-01T00:17:04", "2019-06-01T10:00:00"):
        lib.face(_media(lib, services, when, "exif"), lib.vector("ben"), pid)
    t = _timeline(client, pid)
    assert t["first_picture"]["suspect"] is True and t["last_picture"]["suspect"] is False
    assert pt.suspect_camera_date("2017-01-01T00:00:00") and not pt.suspect_camera_date("2017-01-01T05:35:00")


def test_never_changes_anything(anna, client, services):
    before = _fingerprint(services)
    _timeline(client, anna["id"])
    _timeline(client, anna["id"])
    assert _fingerprint(services) == before


def test_cache_is_used_and_follows_changes(anna, client, services, lib):
    first = _timeline(client, anna["id"])
    assert _timeline(client, anna["id"]) == first and len(pt._CACHE) == 1
    other = lib.person("Carl")
    lib.faces_of("carl", other, 1)
    services.library.move_faces([anna["p2021_face"]], target_id=other)    # audited change
    assert _timeline(client, anna["id"])["last_seen"] == "2018-07-01"
    with services.db.connect() as conn:                                  # a date corrected by metadata refresh
        conn.execute("UPDATE media SET captured_at='2018-08-01T10:00:00', meta_version=meta_version+1 WHERE id=?", (anna["v2018"],))
    assert _timeline(client, anna["id"])["last_seen"] == "2018-08-01"


def test_unknown_person_is_404(client):
    assert client.get("/api/people/999999/timeline").status_code == 404
