"""Confidence scoring (which suggestions need a human look) and automatic confirmation.

Rules under test (backend/review_confidence.py, LibraryService.auto_confirm_confident):
* a suggestion is confident when it matches its own person >= threshold and is at least ``margin``
  closer to its own person than to anyone else;
* only human confirmations (manual=1) are references, so automatic ones can't pull in more faces;
* a video track is one decision;
* automatic confirmations are manual=0, undoable, and switchable off.
"""
import json

import pytest

from backend import review_confidence as rc


def _set(services, **values):
    with services.db.connect() as conn:
        for key, value in values.items():
            conn.execute("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                         (key, json.dumps(value)))


def _compute(services):
    with services.db.connect() as conn:
        return rc.compute(conn, services.config.data_dir)


def _confident(services) -> dict[int, int]:
    return {r["face_id"]: r["confident"] for r in services.db.all("SELECT face_id, confident FROM face_confidence")}


@pytest.fixture
def two(lib, services):
    """Anna and Bob, each with confirmed faces, plus suggestions of each kind."""
    _set(services, review_confidence_threshold=0.60, review_confidence_margin=0.0)
    anna, bob = lib.person("Anna"), lib.person("Bob")
    lib.faces_of("anna", anna, 10, review="confirmed", manual=1)
    lib.faces_of("bob", bob, 10, review="confirmed", manual=1)
    clear = lib.faces_of("anna", anna, 3)                                 # clearly Anna
    weak = [lib.face(lib.media(), lib.vector("anna", noise=3.0), anna) for _ in range(2)]   # barely like anyone
    lib.refresh([anna, bob])
    return {"anna": anna, "bob": bob, "clear": clear, "weak": weak}


def test_clear_matches_are_confident_and_weak_ones_are_not(two, services):
    result = _compute(services)
    flags = _confident(services)
    assert all(flags[f] == 1 for f in two["clear"])
    assert all(flags[f] == 0 for f in two["weak"])
    assert result["confident"] == 3 and result["uncertain"] == 2


def test_face_closer_to_someone_else_stays_uncertain(two, lib, services):
    # Assigned to Anna but looks more like Bob: must never be confident, whatever its score.
    odd = lib.face(lib.media(), lib.vector("bob"), two["anna"])
    _compute(services)
    assert _confident(services)[odd] == 0


def test_margin_setting_is_respected(two, lib, services):
    both = lib.face(lib.media(), lib.vector("anna", mix=("bob", 0.42)), two["anna"])
    _compute(services)
    row = services.db.one("SELECT similarity, runner_up, confident FROM face_confidence WHERE face_id=?", (both,))
    gap = row["similarity"] - row["runner_up"]
    _set(services, review_confidence_margin=round(gap + 0.02, 3))
    _compute(services)
    assert _confident(services)[both] == 0


def test_threshold_setting_is_respected(two, services):
    _set(services, review_confidence_threshold=0.99)
    _compute(services)
    assert not any(_confident(services).values())


def test_only_human_confirmations_are_references(two, lib, services):
    """Automatic confirmations must not change anyone's score (no snowballing)."""
    _compute(services)
    before = {r["face_id"]: r["similarity"] for r in services.db.all("SELECT face_id, similarity FROM face_confidence")}
    # Add many automatic confirmations to Anna that are actually Bob.
    for _ in range(15):
        lib.face(lib.media(), lib.vector("bob"), two["anna"], review="confirmed", manual=0)
    _compute(services)
    after = {r["face_id"]: r["similarity"] for r in services.db.all("SELECT face_id, similarity FROM face_confidence")}
    for fid in two["clear"]:
        # The cluster centre moves with the extra faces, but the confirmed-face references do not.
        assert after[fid] >= before[fid] - 0.10


def test_video_track_is_one_decision(two, lib, services):
    video = lib.media("video")
    track = [lib.face(video, lib.vector("anna", noise=0.5), two["anna"], track_id=3, timestamp=float(t)) for t in range(5)]
    _compute(services)
    flags = _confident(services)
    assert len({flags[f] for f in track}) == 1


def test_moved_face_is_uncertain_until_rescored(two, lib, services):
    _compute(services)
    face = two["clear"][0]
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET person_id=? WHERE id=?", (two["bob"], face))
    row = services.db.one(f"SELECT COUNT(*) AS c FROM faces f WHERE f.id=? AND {rc.NEEDS_REVIEW}", (face,))
    assert row["c"] == 1          # the stored score was for Anna, so it no longer counts


def test_review_queue_hides_confident_and_can_show_them(two, client, services):
    _compute(services)
    hidden = {i["id"] for i in client.get("/api/review", params={"limit": 100}).json()["items"]}
    shown = {i["id"] for i in client.get("/api/review", params={"limit": 100, "include_confident": True}).json()["items"]}
    assert not hidden & set(two["clear"])
    assert set(two["clear"]) <= shown


def test_summary_counts_add_up(two, services):
    _compute(services)
    with services.db.connect() as conn:
        s = rc.summary(conn)
    assert s["confident"] + s["uncertain"] == s["suggested"]
    assert s["confirmed"] == 20


# -- automatic confirmation --------------------------------------------------------------------------
def test_auto_confirm_marks_confident_as_automatic_and_undo_restores(two, lib, services):
    _compute(services)
    before = lib.state()
    result = services.library.auto_confirm_confident()
    assert result["confirmed"] == 3
    state = lib.state()
    for fid in two["clear"]:
        assert state[fid] == (two["anna"], "confirmed", 0)          # confirmed, but not by a human
    for fid in two["weak"]:
        assert state[fid] == before[fid]
    services.library.undo(result["audit_id"])
    assert lib.state() == before


def test_auto_confirm_can_be_switched_off(two, lib, services):
    _set(services, review_auto_confirm=False)
    _compute(services)
    before = lib.state()
    assert services.library.auto_confirm_confident()["confirmed"] == 0
    assert lib.state() == before


def test_auto_confirm_settles_and_does_not_snowball(two, lib, services):
    """Running compute + auto-confirm again confirms nothing new: automatic faces are not references."""
    _compute(services)
    services.library.auto_confirm_confident()
    _compute(services)
    assert services.library.auto_confirm_confident()["confirmed"] == 0


def test_reset_automatic_confirmations_keeps_human_ones(two, lib, services):
    _compute(services)
    services.library.auto_confirm_confident()
    human = {f for f, s in lib.state().items() if s[2] == 1}
    services.library.reset_automatic_confirmations()
    state = lib.state()
    assert all(state[f][1] == "confirmed" for f in human)
    assert all(state[f][1] == "unreviewed" for f in two["clear"])


def test_covers_prefer_human_confirmed_faces(two, lib, services):
    _compute(services)
    services.library.auto_confirm_confident()
    lib.refresh([two["anna"]])
    cover = services.db.one("SELECT representative_face_id AS f FROM people WHERE id=?", (two["anna"],))["f"]
    assert lib.state()[cover][2] == 1
