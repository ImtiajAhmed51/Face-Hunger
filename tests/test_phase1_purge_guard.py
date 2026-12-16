from pathlib import Path

import pytest

from backend.duplicates import content_hash


@pytest.mark.parametrize("state", ["active", "changed", "missing", "offline", "unverified"])
def test_unsafe_original_is_never_unlinked(services, client, lib, monkeypatch, state):
    media_id = lib.media()
    source = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    services.config.allow_root(source.parent)
    if state != "missing":
        source.write_bytes(b"original")
    info = source.stat() if source.exists() else None
    with services.db.connect() as conn:
        if state == "offline":
            conn.execute("UPDATE libraries SET status='offline' WHERE id=1")
        conn.execute("UPDATE media SET deleted_at=?, content_hash=?, size=?, mtime_ns=? WHERE id=?",
                     (None if state == "active" else "fixture", None if state in {"missing", "unverified"} else content_hash(source),
                      info.st_size if info else 0, info.st_mtime_ns if info else 0, media_id))
    if state == "changed":
        source.write_bytes(b"replaced")
    before = source.read_bytes() if source.exists() else None
    real_unlink = Path.unlink

    def guarded_unlink(path, *args, **kwargs):
        assert path != source
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", guarded_unlink)
    response = client.post("/api/media/purge", json={"confirm": "DELETE", "media_ids": [media_id]})
    assert response.status_code == 200
    assert response.json()["deleted_files"] == 0
    assert response.json()["failed"][0]["id"] == media_id
    assert services.db.one("SELECT id FROM media WHERE id=?", (media_id,)) is not None
    assert (source.read_bytes() if source.exists() else None) == before


def test_verified_original_is_retained_with_recovery_manifest(services, client, lib):
    import json

    media_id = lib.media()
    original = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    services.config.allow_root(original.parent)
    original.write_bytes(b"only fixture copy")
    info = original.stat()
    digest = content_hash(original)
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET deleted_at='fixture', content_hash=?, size=?, mtime_ns=? WHERE id=?",
                     (digest, info.st_size, info.st_mtime_ns, media_id))
    response = client.post("/api/media/empty-deleted", json={"confirm": "DELETE"})
    assert response.status_code == 200
    assert response.json()["deleted_files"] == 0
    assert response.json()["moved_to_recovery"] == 1
    manifest, = original.parent.glob(".face-hunger-recovery-*/manifest.json")
    recovery = json.loads(manifest.read_text())
    assert recovery["source"] == str(original)
    assert content_hash(manifest.parent / recovery["stored_name"]) == digest
    assert services.db.one("SELECT id FROM media WHERE id=?", (media_id,)) is None
