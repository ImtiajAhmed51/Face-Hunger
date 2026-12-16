import sqlite3

import pytest

from backend.embeddings import VECTOR_BYTES, EmbeddingStore
from backend.ops.backup import compact_face_store
from backend.ops.instance import library_instance


def test_compaction_reclaims_orphan_offsets_and_preserves_the_previous_generation(lib, services):
    data = services.config.data_dir
    services.store.append(lib.vector("orphan"))
    surviving = lib.face(lib.media(), lib.vector("survives"), lib.person("Fixture"))
    row = services.db.one("SELECT embedding_sha FROM faces WHERE id=?", (surviving,))
    old = (data / "embeddings.bin").read_bytes()
    media_embeddings = data / "media_embeddings.bin"
    media_embeddings.write_bytes(b"separate test store")
    services.close()

    result = compact_face_store(data)
    assert result["original_bytes"] == 2 * VECTOR_BYTES
    assert result["active_bytes"] == VECTOR_BYTES
    assert media_embeddings.read_bytes() == b"separate test store"
    from pathlib import Path
    assert (Path(result["previous_data"]) / "embeddings.bin").read_bytes() == old
    with sqlite3.connect(data / "index.sqlite") as conn:
        assert conn.execute("SELECT embedding_offset FROM faces WHERE id=?", (surviving,)).fetchone() == (0,)
    with EmbeddingStore(data / "embeddings.bin", read_only=True) as store:
        assert store.read(0, row["embedding_sha"]).size == 512


def test_compaction_refuses_active_instance_and_invalid_vectors(lib, services):
    data = services.config.data_dir
    fid = lib.face(lib.media(), lib.vector("fixture"), lib.person("Fixture"))
    old = (data / "embeddings.bin").read_bytes()
    with library_instance(data), pytest.raises(RuntimeError, match="Another Face Hunger process"):
        compact_face_store(data)
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET embedding_sha='broken' WHERE id=?", (fid,))
    services.close()
    with pytest.raises(ValueError, match="checksum"):
        compact_face_store(data)
    assert (data / "embeddings.bin").read_bytes() == old
    assert not (data / "restore-pending").exists()
