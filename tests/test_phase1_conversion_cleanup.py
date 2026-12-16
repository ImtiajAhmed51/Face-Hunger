from pathlib import Path


def test_conversion_cleanup_does_not_claim_prefix_matches_or_delete_unverified_backups(client, services, lib, monkeypatch):
    media_id = lib.media("video")
    original = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    original.write_bytes(b"converted")
    services.config.allow_root(original.parent)
    unrelated = original.with_name("m10.mov.lfs_original")
    marked_document = original.with_name("report.lfs_converted.notes.txt")
    unverified = original.with_name("m10.mp4.lfs_converted.2")
    fixtures = (unrelated, marked_document, unverified)
    for path in fixtures:
        path.write_bytes(b"keep")
    real_unlink = Path.unlink

    def guarded_unlink(path, *args, **kwargs):
        assert path not in fixtures
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", guarded_unlink)
    assert client.get(f"/api/media/{media_id}/original").status_code == 404
    assert client.post(f"/api/media/{media_id}/soft-original/restore",
                       json={"original_path": str(unrelated)}).status_code == 404
    assert client.delete(f"/api/media/{media_id}/soft-original").status_code == 404
    assert client.post("/api/media/soft-originals/purge").json()["deleted"] == 0
    candidates = client.get("/api/cleanup/converted").json()["items"]
    assert [row["name"] for row in candidates] == [unverified.name]
    assert candidates[0]["media_id"] is None
    assert client.post("/api/media/converted-backups/purge").json()["deleted"] == 0
    assert client.post("/api/media/converted-backups/delete", json={"path": str(unverified)}).status_code == 409
    assert all(path.read_bytes() == b"keep" for path in fixtures)
