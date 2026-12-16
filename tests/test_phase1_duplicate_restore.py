from pathlib import Path

import pytest


@pytest.mark.parametrize("batch", [False, True])
def test_restore_binned_original_and_keep_recovery_copy(services, client, lib, batch):
    media_id = lib.media()
    source = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    source.write_bytes(b"original fixture")
    services.config.allow_root(source.parent)
    result = services.dedupe.resolve([{"remove": [media_id]}], free_space=True)
    assert not source.exists()
    assert client.post("/api/duplicates/bin/empty", json={"confirm": "EMPTY"}).status_code == 409
    recovery = services.dedupe.bin_dir() / str(result["audit_id"]) / f"{media_id}.jpg"

    def restore():
        if batch:
            return client.post("/api/batch/restore", json={"media_ids": [media_id]})
        return client.post(f"/api/media/{media_id}/restore")

    source.write_bytes(b"replacement fixture")
    assert restore().status_code == 409
    assert source.read_bytes() == b"replacement fixture"
    source.rename(source.with_suffix(".replacement"))
    assert restore().status_code == 200
    assert source.read_bytes() == recovery.read_bytes() == b"original fixture"
    assert services.db.one("SELECT deleted_at FROM media WHERE id=?", (media_id,))["deleted_at"] is None
    assert restore().status_code == 200
