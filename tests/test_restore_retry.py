"""Process-interruption coverage using only disposable live and staged files."""
import hashlib
import json
import os
from pathlib import Path

import pytest

from backend.config import Config
from backend.ops import backup


def test_local_host_default_and_explicit_override(monkeypatch):
    monkeypatch.delenv("LFS_HOST", raising=False)
    assert Config(_env_file=None).host == "127.0.0.1"
    monkeypatch.setenv("LFS_HOST", "0.0.0.0")
    assert Config(_env_file=None).host == "0.0.0.0"


@pytest.mark.parametrize("interrupt_after", range(1, 11))
def test_restore_resumes_after_each_rename(tmp_path, monkeypatch, interrupt_after):
    pending = tmp_path / backup.PENDING
    payload = ["embeddings.bin", "index.sqlite", "face-model.json", "vectors/test.f32", "thumbnails/1.jpg"]
    manifest = {}
    for name in payload:
        live = tmp_path / name
        staged = pending / name
        for path, version in ((live, b"old:"), (staged, b"new:")):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(version + name.encode())
        data = staged.read_bytes()
        manifest[name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    (pending / "READY").write_text(json.dumps({"manifest": {"files": manifest}}))
    real_replace = os.replace
    calls = 0

    def interrupted(src, dest):
        nonlocal calls
        real_replace(src, dest)
        if Path(dest) != pending / "READY":
            calls += 1
            if calls == interrupt_after:
                raise OSError("simulated stop")

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", interrupted)
        with pytest.raises(OSError, match="simulated stop"):
            backup.apply_pending_restore(tmp_path)
    result = backup.apply_pending_restore(tmp_path)
    for name in payload:
        assert (tmp_path / name).read_bytes() == b"new:" + name.encode()
        assert (Path(result["previous_data"]) / name).read_bytes() == b"old:" + name.encode()
    assert backup.apply_pending_restore(tmp_path) is None


def test_restore_without_thumbnails_preserves_previous_cache_outside_active_directory(services):
    data = services.config.data_dir
    thumbnail = data / "thumbnails" / "media-1.jpg"
    thumbnail.write_bytes(b"previous generation")
    archive = backup.export_backup(services.db, data)
    backup.stage_restore(Path(archive["path"]), data)
    restored = backup.apply_pending_restore(data)
    assert not thumbnail.exists()
    assert (Path(restored["previous_data"]) / "thumbnails" / thumbnail.name).read_bytes() == b"previous generation"


def test_reset_is_staged_and_keeps_the_previous_library_and_originals(services, lib, client):
    from backend.db import Database

    media_id = lib.media()
    library_file = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    library_file.write_bytes(b"original fixture")
    services.library.create_album("Previous album", [media_id])
    data = services.config.data_dir
    old_bin = data / "duplicate-bin"
    old_bin.mkdir()
    (old_bin / "recovery").write_bytes(b"retained fixture")
    with services.db.connect() as conn:
        conn.execute("INSERT OR REPLACE INTO settings VALUES ('theme', '\"dark\"')")
    body = {"action": "reset", "confirm": "RESET DATABASE"}
    response = client.post("/api/maintenance", json=body)
    assert response.status_code == 200
    assert response.json()["restart_required"] is True
    assert client.post("/api/maintenance", json=body).status_code == 409
    assert services.library.albums()[0]["name"] == "Previous album"

    result = backup.apply_pending_restore(data)
    active = Database(data / backup.DB_NAME)
    for table in ("media", "albums", "people", "libraries", "audit_log"):
        assert active.one(f"SELECT count(*) AS n FROM {table}")["n"] == 0
    assert active.one("SELECT value FROM settings WHERE key='theme'")["value"] == '"dark"'
    previous = Path(result["previous_data"])
    assert (previous / "duplicate-bin" / "recovery").read_bytes() == b"retained fixture"
    assert Database(previous / backup.DB_NAME).one("SELECT name FROM albums")["name"] == "Previous album"
    assert library_file.read_bytes() == b"original fixture"
