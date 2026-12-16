"""Unknown people discovery: grouping, evidence, "Is this <person>?", and every action with undo.

Discovery itself must never change the database; each action must be explicit, audited and undoable.
"""
import sqlite3

import pytest

from backend import discovery


def _db_fingerprint(services):
    """Every row of the tables discovery could touch."""
    with sqlite3.connect(services.db.path) as conn:
        return {t: conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall()
                for t in ("faces", "people", "rejections", "assistant_dismissals", "audit_log")}


def _discover(services):
    discovery._CACHE.clear()
    with services.db.connect() as conn:
        return discovery.discover(conn, services.config.data_dir / "embeddings.bin")


def _all_group_faces(result):
    return [set(g["face_ids"]) for g in result["groups"]] + \
           [set(i["face_ids"]) for p in result["is_this"] for i in p["items"]]


@pytest.fixture
def world(lib):
    """Anna and Bob (confirmed), a stranger seen at 4 moments on 4 days, and unknown faces of Anna."""
    anna, bob = lib.person("Anna"), lib.person("Bob")
    lib.faces_of("anna", anna, 8, review="confirmed", manual=1)
    lib.faces_of("bob", bob, 8, review="confirmed", manual=1)
    stranger = [lib.face(lib.media(captured_at=f"2024-0{d}-10T12:00:00"), lib.vector("zoe", noise=0.6))
                for d in range(1, 6)]
    anna_unknown = [lib.face(lib.media(captured_at=f"2023-0{d}-01T09:00:00"), lib.vector("anna", noise=1.2))
                    for d in range(1, 4)]
    lib.refresh([anna, bob])
    return {"anna": anna, "bob": bob, "stranger": stranger, "anna_unknown": anna_unknown}


# -- discovery ----------------------------------------------------------------------------------------
def test_recurring_stranger_is_one_clear_group_with_evidence(world, services):
    result = _discover(services)
    groups = [g for g in result["groups"] if set(g["face_ids"]) == set(world["stranger"])]
    assert len(groups) == 1
    g = groups[0]
    assert g["appearances"] == 5 and g["dates"] == 5 and g["media"] == 5
    assert g["confidence"] == "clear"
    assert any("5 different moments" in r for r in g["reasons"])
    assert g["closest"] is None or g["closest"]["similarity"] < 0.45


def test_unknown_faces_of_an_existing_person_are_asked_about_not_made_new(world, services):
    result = _discover(services)
    asked = {f for p in result["is_this"] if p["person"]["id"] == world["anna"] for i in p["items"] for f in i["face_ids"]}
    assert set(world["anna_unknown"]) <= asked
    assert not any(set(world["anna_unknown"]) & set(g["face_ids"]) for g in result["groups"])


def test_two_faces_of_one_photo_are_never_grouped(lib, world, services):
    photo = lib.media(captured_at="2024-07-01T10:00:00")
    twins = [lib.face(photo, lib.vector("yan", noise=0.4)), lib.face(photo, lib.vector("yan", noise=0.4))]
    lib.face(lib.media(captured_at="2024-08-01T10:00:00"), lib.vector("yan", noise=0.4))
    for faces in _all_group_faces(_discover(services)):
        assert not set(twins) <= faces


def test_one_video_moment_is_never_grouped_twice(lib, world, services):
    video = lib.media("video", captured_at="2024-07-01T10:00:00")
    a = lib.face(video, lib.vector("yan", noise=0.4), track_id=1, timestamp=5.0)
    b = lib.face(video, lib.vector("yan", noise=0.4), track_id=2, timestamp=5.0)
    lib.face(lib.media(captured_at="2024-08-01T10:00:00"), lib.vector("yan", noise=0.4))
    for faces in _all_group_faces(_discover(services)):
        assert not {a, b} <= faces


def test_burst_shots_and_copies_count_as_one_moment(lib, world, services):
    v = lib.vector("kim", noise=0.3)
    copies = [lib.face(lib.media(captured_at="2024-03-03T10:00:00"), v),
              lib.face(lib.media(captured_at="2024-03-03T10:01:00"), lib.vector("kim", noise=0.3))]
    result = _discover(services)
    assert not any(set(copies) <= set(g["face_ids"]) for g in result["groups"])   # one moment: not recurring


def test_assigned_rejected_deleted_and_dismissed_faces_are_left_out(lib, world, services):
    services.library.dismiss_unknown(world["stranger"][:1])
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='rejected' WHERE id=?", (world["stranger"][1],))
        conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (world["stranger"][2],))
    seen = {f for faces in _all_group_faces(_discover(services)) for f in faces}
    assert not seen & set(world["stranger"][:3])
    assigned = {r["id"] for r in services.db.all("SELECT id FROM faces WHERE person_id IS NOT NULL")}
    assert not seen & assigned


def test_discovery_changes_nothing(world, services):
    before = _db_fingerprint(services)
    _discover(services)
    assert _db_fingerprint(services) == before


def test_someone_already_in_the_photo_is_not_suggested(lib, world, services):
    photo = lib.media(captured_at="2022-01-01T10:00:00")
    lib.face(photo, lib.vector("anna"), world["anna"], review="confirmed", manual=1)
    other = lib.face(photo, lib.vector("anna", noise=1.2))           # looks like Anna, but Anna is there
    lib.refresh([world["anna"]])
    result = _discover(services)
    for p in result["is_this"]:
        if p["person"]["id"] == world["anna"]:
            assert all(other not in i["face_ids"] for i in p["items"])


def test_cache_follows_changes(world, services):
    with services.db.connect() as conn:
        first = discovery.cached_discover(conn, services.config.data_dir / "embeddings.bin")
        assert discovery.cached_discover(conn, services.config.data_dir / "embeddings.bin") is first
    services.library.dismiss_unknown(world["stranger"])
    with services.db.connect() as conn:
        again = discovery.cached_discover(conn, services.config.data_dir / "embeddings.bin")
    assert again is not first
    assert not any(set(world["stranger"]) & set(g["face_ids"]) for g in again["groups"])


# -- actions ---------------------------------------------------------------------------------------------
def test_create_person_from_group_and_undo(world, lib, client, services):
    before = lib.state()
    r = client.post("/api/unknown-people/create-person", json={"face_ids": world["stranger"][:4], "name": "Zoe"})
    assert r.status_code == 200, r.text
    pid = r.json()["person_id"]
    assert services.db.one("SELECT name FROM people WHERE id=?", (pid,))["name"] == "Zoe"
    assert all(lib.state()[f] == (pid, "confirmed", 1) for f in world["stranger"][:4])
    assert lib.state()[world["stranger"][4]] == before[world["stranger"][4]]       # the unticked face stays
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert lib.state() == before
    assert services.db.one("SELECT 1 AS x FROM people WHERE id=?", (pid,)) is None


def test_create_person_refuses_faces_that_changed_meanwhile(world, client, services):
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET person_id=? WHERE id=?", (world["bob"], world["stranger"][0]))
    r = client.post("/api/unknown-people/create-person", json={"face_ids": world["stranger"]})
    assert r.status_code == 409
    assert services.db.one("SELECT COUNT(*) AS c FROM people")["c"] == 2


def test_create_person_refuses_an_existing_name(world, client):
    r = client.post("/api/unknown-people/create-person", json={"face_ids": world["stranger"], "name": "anna"})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "name_taken"


def test_is_this_yes_assigns_explicitly_and_undo_restores(world, lib, client):
    before = lib.state()
    r = client.post("/api/unknown-people/assign", json={"face_ids": world["anna_unknown"], "person_id": world["anna"]})
    assert r.status_code == 200, r.text
    assert all(lib.state()[f] == (world["anna"], "confirmed", 1) for f in world["anna_unknown"])
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert lib.state() == before


def test_is_this_yes_refuses_impossible_faces(world, lib, client):
    photo = lib.media()
    lib.face(photo, lib.vector("anna"), world["anna"], review="confirmed", manual=1)
    clash = lib.face(photo, lib.vector("anna", noise=1.0))
    before = lib.state()
    r = client.post("/api/unknown-people/assign", json={"face_ids": [world["anna_unknown"][0], clash], "person_id": world["anna"]})
    assert r.status_code == 409
    assert [c["face_id"] for c in r.json()["detail"]["conflicts"]] == [clash]
    assert lib.state() == before                                       # nothing assigned at all


def test_is_this_no_is_remembered_and_undoable(world, client, services):
    faces = world["anna_unknown"]
    r = client.post("/api/unknown-people/not-person", json={"face_ids": faces, "person_id": world["anna"]})
    asked = {f for p in _discover(services)["is_this"] if p["person"]["id"] == world["anna"] for i in p["items"] for f in i["face_ids"]}
    assert not asked & set(faces)
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert services.db.one("SELECT COUNT(*) AS c FROM rejections")["c"] == 0


def test_dismiss_hides_group_and_undo_shows_it_again(world, client, services):
    r = client.post("/api/unknown-people/dismiss", json={"face_ids": world["stranger"]})
    assert not any(set(world["stranger"]) & set(g["face_ids"]) for g in _discover(services)["groups"])
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert any(set(g["face_ids"]) == set(world["stranger"]) for g in _discover(services)["groups"])


# -- bulk ----------------------------------------------------------------------------------------------------
@pytest.fixture
def three_strangers(lib, world):
    groups = []
    for name in ("ida", "jon"):
        groups.append([lib.face(lib.media(captured_at=f"2021-0{d}-0{d}T08:00:00"), lib.vector(name, noise=0.6))
                       for d in range(1, 6)])
    # an uncertain pair: only two moments
    lib.face(lib.media(captured_at="2020-01-01T08:00:00"), lib.vector("lou", noise=0.6))
    lib.face(lib.media(captured_at="2020-02-01T08:00:00"), lib.vector("lou", noise=0.6))
    return groups + [world["stranger"]]


def test_bulk_preview_lists_only_clear_groups(three_strangers, client):
    preview = client.get("/api/unknown-people/bulk-preview").json()
    found = {frozenset(g["face_ids"]) for g in preview["groups"]}
    assert found == {frozenset(g) for g in three_strangers}
    assert preview["group_count"] == 3 and preview["face_count"] == 15
    assert all(g["confidence"] == "clear" for g in preview["groups"])


def test_bulk_create_backs_up_first_audits_each_group_and_respects_exclusions(three_strangers, lib, client, services):
    before = lib.state()
    chosen = three_strangers[:2]                                         # the third one excluded by you
    r = client.post("/api/unknown-people/create-all", json={"groups": chosen})
    assert r.status_code == 200, r.text
    out = r.json()
    backups = list((services.config.data_dir / "backups").glob("index-pre-bulk-unknown-*.sqlite"))
    assert len(backups) == 1 and out["backup"] == str(backups[0])
    with sqlite3.connect(backups[0]) as copy:                            # the backup holds the state before
        assert copy.execute("SELECT COUNT(*) FROM people").fetchone()[0] == 2
    assert len(out["created"]) == 2 and len({c["audit_id"] for c in out["created"]}) == 2
    assert all(lib.state()[f][0] is None for f in three_strangers[2])   # excluded group untouched
    # undo one group: only that one goes back
    client.post(f"/api/audit/{out['created'][0]['audit_id']}/undo")
    state = lib.state()
    assert all(state[f] == before[f] for f in chosen[0])
    assert all(state[f][0] == out["created"][1]["person_id"] for f in chosen[1])


def test_bulk_create_refuses_groups_that_are_not_clear(three_strangers, lib, client):
    lou = [r for r, s in lib.state().items() if s[0] is None][-2:]
    before = lib.state()
    r = client.post("/api/unknown-people/create-all", json={"groups": [lou]})
    assert r.status_code == 409
    assert lib.state() == before


def test_bulk_create_skips_a_group_changed_after_the_preview(three_strangers, client, services, world):
    group = three_strangers[0]
    discovery._CACHE.clear()
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET person_id=? WHERE id=?", (world["bob"], group[0]))
    r = client.post("/api/unknown-people/create-all", json={"groups": [group, three_strangers[1]]})
    assert r.status_code == 200
    assert len(r.json()["created"]) == 1 and len(r.json()["skipped"]) == 1


def test_clear_thresholds_are_configurable(three_strangers, client, services):
    with services.db.connect() as conn:
        conn.execute("INSERT INTO settings(key,value) VALUES ('discovery_clear_min_media','9') "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    assert client.get("/api/unknown-people/bulk-preview").json()["group_count"] == 0
