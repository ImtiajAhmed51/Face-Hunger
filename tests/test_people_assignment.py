"""Face assignment: merge, move/split, re-identify (placing new faces), and their undo.

The invariant everywhere: a face you confirmed or rejected never changes person or state unless
you ask for it, and undo returns exactly what the action changed.
"""
import pytest


def _two_people(lib, confirmed=8, suggested=4):
    anna, bob = lib.person("Anna"), lib.person()
    lib.faces_of("anna", anna, confirmed, review="confirmed", manual=1)
    lib.faces_of("anna", anna, suggested)
    lib.faces_of("bob", bob, confirmed, review="confirmed", manual=1)
    lib.refresh([anna, bob])
    return anna, bob


# -- merge ---------------------------------------------------------------------------------------------
def test_merge_moves_every_face_keeps_decisions_and_undo_restores(lib, services):
    anna = lib.person("Anna")
    twin = lib.person()                                   # the same person, split in two
    lib.faces_of("anna", anna, 5, review="confirmed", manual=1)
    split = lib.faces_of("anna", twin, 3, review="confirmed", manual=1) + lib.faces_of("anna", twin, 2)
    lib.refresh()
    before = lib.state()
    result = services.library.merge_people(twin, anna)
    after = lib.state()
    for fid in split:
        assert after[fid] == (anna, *before[fid][1:])    # same review state and manual flag, new person
    assert services.db.one("SELECT 1 AS x FROM people WHERE id=?", (twin,)) is None
    assert services.db.one("SELECT face_count FROM people WHERE id=?", (anna,))["face_count"] == 10
    services.library.undo(result["audit_id"])
    assert lib.state() == before
    assert services.db.one("SELECT face_count FROM people WHERE id=?", (twin,))["face_count"] == 5


def test_merge_gives_unnamed_target_the_source_name_and_undo_takes_it_back(lib, services):
    named, unnamed = lib.person("Anna"), lib.person()
    lib.faces_of("anna", named, 2)
    lib.faces_of("anna", unnamed, 2)
    lib.refresh()
    result = services.library.merge_people(named, unnamed)
    assert services.db.one("SELECT name FROM people WHERE id=?", (unnamed,))["name"] == "Anna"
    services.library.undo(result["audit_id"])
    assert services.db.one("SELECT name FROM people WHERE id=?", (unnamed,))["name"] is None
    assert services.db.one("SELECT name FROM people WHERE id=?", (named,))["name"] == "Anna"


def test_merge_undo_leaves_faces_you_moved_afterwards(lib, services):
    anna, twin, carl = lib.person("Anna"), lib.person(), lib.person("Carl")
    lib.faces_of("anna", anna, 3)
    moved_later = lib.faces_of("anna", twin, 2)
    lib.faces_of("carl", carl, 2)
    lib.refresh()
    merge = services.library.merge_people(twin, anna)
    services.library.move_faces([moved_later[0]], target_id=carl)
    services.library.undo(merge["audit_id"])
    assert lib.state()[moved_later[0]][0] == carl         # your later move wins
    assert lib.state()[moved_later[1]][0] == twin


def test_merge_api_rejects_unknown_person(lib, client):
    anna = lib.person("Anna")
    lib.faces_of("anna", anna, 2)
    response = client.post(f"/api/people/{anna}/merge", json={"target_id": 99999})
    assert response.status_code in (404, 422)


# -- move / split ----------------------------------------------------------------------------------------
def test_split_creates_person_marks_faces_human_and_undo_removes_it(lib, services):
    anna, bob = _two_people(lib)
    wrong = lib.faces_of("bob", anna, 2)                  # Bob's faces sitting in Anna
    lib.refresh([anna])
    before = lib.state()
    result = services.library.move_faces(wrong, name="Bob?")
    new = result["person_id"]
    assert all(lib.state()[f] == (new, "confirmed", 1) for f in wrong)
    services.library.undo(result["audit_id"])
    assert lib.state() == before
    assert services.db.one("SELECT 1 AS x FROM people WHERE id=?", (new,)) is None


def test_move_with_expected_person_refuses_stale_selection(lib, services):
    anna, bob = _two_people(lib)
    face = lib.faces_of("anna", anna, 1)[0]
    with pytest.raises(ValueError):
        services.library.move_faces([face], target_id=bob, expect_person=bob)


# -- re-identify: placing faces nobody decided on ----------------------------------------------------------
def test_reidentify_places_new_faces_with_matching_person_and_keeps_decisions(lib, services):
    anna, bob = _two_people(lib)
    new_anna = [lib.face(lib.media(), lib.vector("anna")) for _ in range(3)]
    new_bob = [lib.face(lib.media(), lib.vector("bob")) for _ in range(3)]
    decided = {f: s for f, s in lib.state().items() if s[1] != "unreviewed"}
    result = services.library.reidentify(0.45, only_unassigned=True)
    state = lib.state()
    assert all(state[f][0] == anna and state[f][1] == "unreviewed" for f in new_anna)
    assert all(state[f][0] == bob for f in new_bob)
    assert {f: state[f] for f in decided} == decided      # confirmed faces untouched
    services.library.undo(result["audit_id"])
    state = lib.state()
    assert all(state[f][0] is None for f in new_anna + new_bob)


def test_reidentify_dry_run_changes_nothing(lib, services):
    _two_people(lib)
    for _ in range(3):
        lib.face(lib.media(), lib.vector("anna"))
    before = lib.state()
    audits = services.db.one("SELECT COUNT(*) AS c FROM audit_log")["c"]
    report = services.library.reidentify(0.45, dry_run=True, only_unassigned=True)
    assert report["dry_run"] is True
    assert lib.state() == before
    assert services.db.one("SELECT COUNT(*) AS c FROM audit_log")["c"] == audits


def test_reidentify_keeps_a_video_track_together(lib, services):
    anna, bob = _two_people(lib)
    video = lib.media("video")
    track = [lib.face(video, lib.vector("anna", noise=0.6), track_id=7, timestamp=float(t)) for t in range(6)]
    services.library.reidentify(0.45, only_unassigned=True)
    people = {lib.state()[f][0] for f in track}
    assert people == {anna}                               # one track, one person


def test_reidentify_never_puts_two_faces_of_one_frame_in_one_person(lib, services):
    anna, bob = _two_people(lib)
    photo = lib.media()
    a = lib.face(photo, lib.vector("anna"))
    b = lib.face(photo, lib.vector("anna", noise=0.5))    # a look-alike standing next to Anna
    services.library.reidentify(0.45, only_unassigned=True)
    state = lib.state()
    assert state[a][0] is None or state[a][0] != state[b][0]
