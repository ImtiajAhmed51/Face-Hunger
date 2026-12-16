"""The incremental confidence computation gives the same answers as the original full one.

``confidence_reference.compute_reference`` is the pre-Phase-A code, unchanged. After every kind of
change (new faces, confirmations, moves, merges, a new video track) both are run and compared.
"""
import json

import numpy as np
import pytest
from confidence_reference import compute_reference

from backend import review_confidence as rc


def _rows(services):
    return {r["face_id"]: (r["person_id"], r["similarity"], r["runner_up"], r["confident"])
            for r in services.db.all("SELECT * FROM face_confidence")}


def _both(services):
    """Run reference then incremental on the same data; return both results."""
    with services.db.connect() as conn:
        compute_reference(conn, services.config.data_dir)
    reference = _rows(services)
    with services.db.connect() as conn:
        result = rc.compute(conn, services.config.data_dir)
    return reference, _rows(services), result


def _assert_same(reference, incremental):
    assert reference.keys() == incremental.keys()
    for fid, (pid, sim, runner, conf) in reference.items():
        p2, s2, r2, c2 = incremental[fid]
        assert p2 == pid
        assert s2 == pytest.approx(sim, abs=2e-4) and r2 == pytest.approx(runner, abs=2e-4)
        if abs(sim - 0.60) > 2e-4:                     # a tie at the threshold may round either way
            assert c2 == conf, fid


@pytest.fixture
def world(lib, services):
    with services.db.connect() as conn:
        conn.execute("INSERT INTO settings(key,value) VALUES ('review_confidence_threshold','0.6'),"
                     "('review_confidence_margin','0.0') ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    people = {name: lib.person(name.title()) for name in ("anna", "bob", "carl")}
    for name, pid in people.items():
        lib.faces_of(name, pid, 6, review="confirmed", manual=1)
        lib.faces_of(name, pid, 5, noise=1.2)                         # fairly clear
        lib.faces_of(name, pid, 3, noise=2.5)                         # weak
    unnamed = lib.person()                                            # a person without confirmed faces
    lib.faces_of("dora", unnamed, 4, noise=1.0)
    video = lib.media("video")                                        # a video track of Anna
    for t in range(4):
        lib.face(video, lib.vector("anna", noise=1.5), people["anna"], track_id=1, timestamp=float(t))
    lib.face(lib.media(), lib.vector("anna", mix=("bob", 0.45)), people["anna"])   # between two people
    lib.refresh()
    people["dora"] = unnamed
    return people


def test_same_as_reference_from_scratch(world, services):
    reference, incremental, result = _both(services)
    _assert_same(reference, incremental)
    assert result["scored"] == len(reference)


def test_same_as_reference_after_changes(world, lib, services):
    rc._CACHES.clear()
    _both(services)                                                   # warm the cache
    anna, bob = world["anna"], world["bob"]
    # 1. you confirm some of Anna's suggestions (her references change)
    faces = [r["id"] for r in services.db.all(
        "SELECT id FROM faces WHERE person_id=? AND review_state='unreviewed' LIMIT 3", (anna,))]
    with services.db.connect() as conn:
        conn.execute(f"UPDATE faces SET review_state='confirmed', manual=1 WHERE id IN ({','.join('?' * len(faces))})", faces)
    lib.refresh([anna])
    _assert_same(*_both(services)[:2])
    # 2. new faces arrive (a scan)
    lib.faces_of("bob", bob, 4, noise=1.3)
    lib.refresh([bob])
    _assert_same(*_both(services)[:2])
    # 3. a face is moved to someone else
    face = services.db.one("SELECT id FROM faces WHERE person_id=? AND review_state='unreviewed'", (bob,))["id"]
    services.library.move_faces([face], target_id=world["carl"])
    _assert_same(*_both(services)[:2])
    # 4. two people are merged
    services.library.merge_people(world["dora"], world["carl"])
    _assert_same(*_both(services)[:2])
    # 5. a confirmation is taken back (references shrink)
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET review_state='unreviewed', manual=0 WHERE id=?", (faces[0],))
    lib.refresh([anna])
    _assert_same(*_both(services)[:2])
    # 6. settings change
    with services.db.connect() as conn:
        conn.execute("UPDATE settings SET value=? WHERE key='review_confidence_margin'", (json.dumps(0.08),))
    _assert_same(*_both(services)[:2])


def test_only_changed_rows_are_written(world, services):
    rc._CACHES.clear()
    with services.db.connect() as conn:
        first = rc.compute(conn, services.config.data_dir)
    with services.db.connect() as conn:
        second = rc.compute(conn, services.config.data_dir)
    assert first["written"] == first["scored"]
    assert second["written"] == 0


def test_cached_scores_follow_the_embedding_not_the_id(world, lib, services):
    """A reused face id with a different embedding must not get the old score."""
    rc._CACHES.clear()
    _both(services)
    face = services.db.one("SELECT id FROM faces WHERE person_id=? AND review_state='unreviewed'", (world["anna"],))["id"]
    offset, sha = services.store.append(lib.vector("bob"))
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET embedding_offset=?, embedding_sha=? WHERE id=?", (offset, sha, face))
    _assert_same(*_both(services)[:2])


def test_no_suggestions_clears_the_table(world, services):
    with services.db.connect() as conn:
        rc.compute(conn, services.config.data_dir)
        conn.execute("UPDATE faces SET review_state='confirmed', manual=1 WHERE review_state='unreviewed'")
        result = rc.compute(conn, services.config.data_dir)
    assert result["confident"] == 0
    assert services.db.one("SELECT COUNT(*) AS c FROM face_confidence")["c"] == 0


def test_top3_matches_sorting():
    rng = np.random.default_rng(1)
    sims = rng.random((50, 17)).astype(np.float32)
    expected = np.sort(sims, axis=1)[:, -3:].mean(1)
    assert np.allclose(rc._top3(sims), expected)
    assert np.allclose(rc._top3(sims[:, :2]), sims[:, :2].mean(1))


def test_cached_scores_follow_replaced_reference_embeddings(world, lib, services):
    _both(services)
    ids = services.db.all("SELECT id FROM faces WHERE person_id=? AND review_state='confirmed'", (world["anna"],))
    with services.db.connect() as conn:
        for row in ids:
            offset, sha = services.store.append(lib.vector("bob"))
            conn.execute("UPDATE faces SET embedding_offset=?, embedding_sha=? WHERE id=?", (offset, sha, row["id"]))
    lib.refresh([world["anna"]])
    _assert_same(*_both(services)[:2])


def test_invalid_embeddings_do_not_produce_confidence_or_placement(world, lib, services):
    from backend import reidentify

    face = services.db.one("SELECT id FROM faces WHERE person_id=? AND review_state='unreviewed'", (world["anna"],))["id"]
    unknown = lib.face(lib.media(), lib.vector("anna"), person_id=None)
    with services.db.connect() as conn:
        rc.compute(conn, services.config.data_dir)
        conn.execute("UPDATE faces SET embedding_sha='invalid' WHERE id IN (?, ?)", (face, unknown))
        rc.compute(conn, services.config.data_dir)
        result = reidentify.plan(conn, services.store.path, threshold=0.35, only_unassigned=True)
    assert face not in _rows(services)
    assert result["stats"]["invalid_embeddings"] == 2
    assert all(change["id"] != unknown for change in result["changes"])
