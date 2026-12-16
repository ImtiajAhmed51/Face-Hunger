"""Batched embedding reads, and the "Check this person" endpoints (groups / matches / merges).

The person endpoints keep a short cache keyed by the person's exact faces; these tests make sure a
change to the person (a move, a merge, a confirmation) is always reflected immediately.
"""
import os

import numpy as np
import pytest

from backend.embeddings import VECTOR_BYTES, EmbeddingStore


# -- EmbeddingStore.read_many ----------------------------------------------------------------------------
def test_read_many_matches_read_and_flags_bad_records(tmp_path):
    store = EmbeddingStore(tmp_path / "e.bin")
    rng = np.random.default_rng(0)
    records = store.append_many([rng.normal(size=512) for _ in range(6)])
    offsets = [o for o, _ in records]
    shas = [s for _, s in records]
    # corrupt record 2 on disk, give record 4 a wrong checksum, record 5 a misaligned offset
    fd = os.open(tmp_path / "e.bin", os.O_RDWR)
    os.pwrite(fd, b"\x00" * 16, offsets[2] + 8)
    os.close(fd)
    shas[4] = "0" * 64
    offsets[5] = offsets[5] + 4
    vectors, ok = store.read_many(offsets, shas)
    assert ok.tolist() == [True, True, False, True, False, False]
    for i in (0, 1, 3):
        assert np.array_equal(vectors[i], store.read(offsets[i], shas[i]))
    for i in (2, 4, 5):
        assert not vectors[i].any()
        with pytest.raises(ValueError):
            store.read(offsets[i], shas[i])
    store.close()


def test_read_many_empty_and_beyond_end(tmp_path):
    store = EmbeddingStore(tmp_path / "e.bin")
    vectors, ok = store.read_many([], [])
    assert vectors.shape == (0, 512) and ok.shape == (0,)
    vectors, ok = store.read_many([VECTOR_BYTES * 10], ["x" * 64])
    assert not ok[0]
    store.close()


def test_cluster_refresh_still_fails_loudly_on_a_damaged_embedding(lib, services):
    anna = lib.person("Anna")
    faces = lib.faces_of("anna", anna, 3)
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET embedding_sha=? WHERE id=?", ("0" * 64, faces[1]))
    with pytest.raises(ValueError, match="checksum"):
        lib.refresh([anna])


# -- Check this person --------------------------------------------------------------------------------------
@pytest.fixture
def mixed(lib):
    """Anna with Bob's faces mixed in, and a separate Bob."""
    anna, bob = lib.person("Anna"), lib.person()
    lib.faces_of("anna", anna, 12, review="confirmed", manual=1)
    intruders = lib.faces_of("bob", anna, 6)
    lib.faces_of("bob", bob, 8, review="confirmed", manual=1)
    lib.refresh()
    return {"anna": anna, "bob": bob, "intruders": intruders}


def _group_sizes(client, pid):
    data = client.get(f"/api/people/{pid}/groups").json()
    return sorted((g["count"] for g in data["groups"]), reverse=True)


def test_groups_find_the_intruders(mixed, client):
    assert _group_sizes(client, mixed["anna"])[:2] == [12, 6]


def test_groups_reflect_a_move_immediately(mixed, client, services):
    assert _group_sizes(client, mixed["anna"])[:2] == [12, 6]          # fills the cache
    services.library.move_faces(mixed["intruders"], target_id=mixed["bob"])
    assert _group_sizes(client, mixed["anna"]) == [12]                 # not the cached answer


def test_matches_and_merges_reflect_a_merge(mixed, lib, client, services):
    twin = lib.person()
    lib.faces_of("anna", twin, 5)
    lib.refresh([twin])
    matches = client.get(f"/api/people/{mixed['anna']}/matches").json()["items"]
    assert matches and matches[0]["person_id"] == twin                 # the twin is found first
    assert client.get(f"/api/people/{mixed['anna']}/merges").json()["items"] == []
    services.library.merge_people(twin, mixed["anna"])
    merges = client.get(f"/api/people/{mixed['anna']}/merges").json()["items"]
    assert len(merges) == 1 and merges[0]["faces"] == 5 and merges[0]["still_here"] == 5
    assert all(m["person_id"] != twin for m in client.get(f"/api/people/{mixed['anna']}/matches").json()["items"])


def test_merges_only_lists_merges_into_this_person(mixed, lib, client, services):
    other = lib.person()
    lib.faces_of("bob", other, 3)
    lib.refresh([other])
    services.library.merge_people(other, mixed["bob"])
    assert client.get(f"/api/people/{mixed['anna']}/merges").json()["items"] == []
    assert len(client.get(f"/api/people/{mixed['bob']}/merges").json()["items"]) == 1


def test_cached_vectors_are_read_only(mixed, client):      # client: routes bound to this test library
    from backend.routers import people
    _, X = people._person_vectors(mixed["anna"])
    with pytest.raises(ValueError):
        X[0, 0] = 1.0
