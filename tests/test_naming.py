"""Naming assistant and audited renames."""
import pytest


@pytest.fixture
def people(lib):
    anna = lib.person("Anna")
    lib.faces_of("anna", anna, 6, review="confirmed", manual=1)
    busy = lib.person()                       # in many photos
    lib.faces_of("ben", busy, 9)
    quiet = lib.person()                      # in few
    lib.faces_of("cat", quiet, 2)
    anna_twin = lib.person()                  # really Anna, unnamed
    lib.faces_of("anna", anna_twin, 4)
    dup_a, dup_b = lib.person(), lib.person()  # one unnamed person split in two
    lib.faces_of("dan", dup_a, 5)
    lib.faces_of("dan", dup_b, 3)
    lib.refresh()
    return {"anna": anna, "busy": busy, "quiet": quiet, "anna_twin": anna_twin, "dup_a": dup_a, "dup_b": dup_b}


def _queue(client):
    return client.get("/api/naming/queue", params={"limit": 50}).json()


def test_queue_is_prioritised_and_leaves_out_named_people(people, client):
    ids = [i["id"] for i in _queue(client)["items"]]
    assert people["anna"] not in ids
    assert ids.index(people["busy"]) < ids.index(people["quiet"])
    item = next(i for i in _queue(client)["items"] if i["id"] == people["busy"])
    assert item["media"] == 9 and len(item["sample_face_ids"]) == 6 and len(item["sample_media_ids"]) == 3


def test_lookalike_of_a_named_person_suggests_merging_instead(people, client):
    item = next(i for i in _queue(client)["items"] if i["id"] == people["anna_twin"])
    assert item["looks_like_named"]["id"] == people["anna"]


def test_one_person_split_in_two_is_one_card(people, client):
    items = _queue(client)["items"]
    ids = [i["id"] for i in items]
    assert people["dup_a"] in ids and people["dup_b"] not in ids          # the bigger one carries the card
    card = next(i for i in items if i["id"] == people["dup_a"])
    assert [s["id"] for s in card["same_as"]] == [people["dup_b"]]


def test_naming_with_the_duplicate_merges_then_names_and_undo_reverses_both(people, lib, client, services):
    before = lib.state()
    r = client.post(f"/api/naming/{people['dup_a']}/name", json={"name": "Dan", "merge_ids": [people["dup_b"]]})
    assert r.status_code == 200, r.text
    assert services.db.one("SELECT name, face_count FROM people WHERE id=?", (people["dup_a"],))["face_count"] == 8
    for audit_id in reversed(r.json()["audit_ids"]):
        assert client.post(f"/api/audit/{audit_id}/undo").status_code == 200
    assert lib.state() == before
    assert services.db.one("SELECT name FROM people WHERE id=?", (people["dup_a"],))["name"] is None


def test_a_name_already_in_use_is_refused_with_that_person(people, client, services):
    r = client.post(f"/api/naming/{people['anna_twin']}/name", json={"name": " anna "})
    assert r.status_code == 409
    assert r.json()["detail"]["person"]["id"] == people["anna"]
    assert services.db.one("SELECT name FROM people WHERE id=?", (people["anna_twin"],))["name"] is None


def test_assistant_never_renames_a_named_person(people, client):
    r = client.post(f"/api/naming/{people['anna']}/name", json={"name": "Annabel"})
    assert r.status_code == 409


def test_skip_is_remembered_until_unskipped(people, client):
    client.post(f"/api/naming/{people['busy']}/skip")
    assert people["busy"] not in [i["id"] for i in _queue(client)["items"]]
    assert _queue(client)["skipped"] == 1
    client.delete(f"/api/naming/{people['busy']}/skip")
    assert people["busy"] in [i["id"] for i in _queue(client)["items"]]


def test_rename_is_audited_and_undo_only_reverts_its_own_change(people, client, services):
    r = client.patch(f"/api/people/{people['busy']}", json={"name": "Ben"})
    assert r.status_code == 200 and r.json()["audit_id"]
    first = r.json()["audit_id"]
    client.patch(f"/api/people/{people['busy']}", json={"name": "Benjamin"})     # renamed again later
    client.post(f"/api/audit/{first}/undo")
    assert services.db.one("SELECT name FROM people WHERE id=?", (people["busy"],))["name"] == "Benjamin"


def test_rename_undo_restores_the_old_name(people, client, services):
    r = client.patch(f"/api/people/{people['anna']}", json={"name": "Anna K"})
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert services.db.one("SELECT name FROM people WHERE id=?", (people["anna"],))["name"] == "Anna"
