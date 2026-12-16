"""Smart merge preview: both people, what changes, why, conflicts; and the explicit-confirmation rule."""
import json

import pytest


@pytest.fixture
def pair(lib):
    anna, twin = lib.person("Anna"), lib.person()
    lib.faces_of("anna", anna, 6, review="confirmed", manual=1)
    lib.faces_of("anna", twin, 4)
    lib.faces_of("anna", twin, 1, review="confirmed", manual=1)
    lib.refresh()
    return anna, twin


def _preview(client, source, target):
    r = client.get(f"/api/people/{source}/merge-preview", params={"target_id": target})
    assert r.status_code == 200, r.text
    return r.json()


def test_preview_describes_both_people_and_what_changes(pair, client):
    anna, twin = pair
    p = _preview(client, twin, anna)
    assert p["source"]["faces"] == 5 and p["source"]["media"] == 5 and p["source"]["confirmed_by_you"] == 1
    assert p["target"]["display_name"] == "Anna" and len(p["target"]["sample_face_ids"]) == 6
    assert p["affected"] == {"faces": 5, "media": 5, "confirmed_by_you": 1, "shared_media": 0}
    assert p["why"]["average_faces"] > 0.6 and p["why"]["sentences"]
    assert p["conflicts"] == [] and p["requires_acknowledgement"] is False
    assert p["suggested_keep"] == anna                                   # the named one keeps the profile
    # the fields older screens use are still there
    assert {"similarity", "confidence", "least_similar", "face_count"} <= set(p)


def test_same_picture_is_a_red_conflict(pair, lib, client):
    anna, twin = pair
    photo = lib.media()
    lib.face(photo, lib.vector("anna"), anna)
    lib.face(photo, lib.vector("anna"), twin)
    p = _preview(client, twin, anna)
    red = [c for c in p["conflicts"] if c["level"] == "red"]
    assert [c["code"] for c in red] == ["same_picture"] and red[0]["samples"][0]["media_id"] == photo
    assert p["requires_acknowledgement"] is True and p["affected"]["shared_media"] == 1


def test_kept_apart_and_different_names_are_red(pair, lib, client, services):
    anna, twin = pair
    with services.db.connect() as conn:
        conn.execute("INSERT INTO separate_people(person_a, person_b) VALUES (?,?)", (anna, twin))
        conn.execute("UPDATE people SET name='Annie' WHERE id=?", (twin,))
    codes = {c["code"] for c in _preview(client, twin, anna)["conflicts"] if c["level"] == "red"}
    assert codes == {"kept_apart", "different_names"}


def test_rejected_and_unlike_faces_are_orange(pair, lib, client, services):
    anna, twin = pair
    stranger = lib.face(lib.media(), lib.vector("zed"), twin)
    face = services.db.one("SELECT id FROM faces WHERE person_id=? LIMIT 1", (twin,))["id"]
    with services.db.connect() as conn:
        conn.execute("INSERT INTO rejections(face_id, person_id) VALUES (?,?)", (face, anna))
    lib.refresh([twin])
    p = _preview(client, twin, anna)
    orange = {c["code"]: c for c in p["conflicts"] if c["level"] == "orange"}
    assert {"rejected_before", "unlike_faces"} <= set(orange)
    assert stranger in orange["unlike_faces"]["face_ids"]
    assert p["requires_acknowledgement"] is False


def test_merge_with_red_conflict_needs_explicit_confirmation_which_is_logged(pair, lib, client, services):
    anna, twin = pair
    photo = lib.media()
    lib.face(photo, lib.vector("anna"), anna)
    lib.face(photo, lib.vector("anna"), twin)
    before = lib.state()
    r = client.post(f"/api/people/{twin}/merge", json={"target_id": anna})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "conflicts"
    assert lib.state() == before                                         # nothing merged
    r = client.post(f"/api/people/{twin}/merge", json={"target_id": anna, "acknowledge_conflicts": True})
    assert r.status_code == 200, r.text
    entry = services.db.one("SELECT summary, undo FROM audit_log WHERE id=?", (r.json()["audit_id"],))
    assert "you confirmed despite" in entry["summary"]
    assert json.loads(entry["undo"])["acknowledged_conflicts"] == ["same_picture"]
    client.post(f"/api/audit/{r.json()['audit_id']}/undo")
    assert lib.state() == before


def test_merge_without_conflicts_works_as_before(pair, lib, client):
    anna, twin = pair
    r = client.post(f"/api/people/{twin}/merge", json={"target_id": anna})
    assert r.status_code == 200
    assert all(s[0] == anna for s in lib.state().values())


def test_merge_matches_also_needs_confirmation_for_red_conflicts(pair, lib, client, services):
    anna, twin = pair
    with services.db.connect() as conn:
        conn.execute("INSERT INTO separate_people(person_a, person_b) VALUES (?,?)", (anna, twin))
    assert client.post(f"/api/people/{anna}/merge-matches", json={"person_ids": [twin]}).status_code == 409
    r = client.post(f"/api/people/{anna}/merge-matches", json={"person_ids": [twin], "acknowledge_conflicts": True})
    assert r.status_code == 200 and len(r.json()["merged"]) == 1
