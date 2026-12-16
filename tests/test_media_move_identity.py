from pathlib import Path

from backend.routers import media


def test_move_updates_library_identity_and_preserves_both_files(client, services, lib):
    media_id = lib.media()
    source = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    source.write_bytes(b"fixture original")
    second_library = lib.root.parent / "second"
    second_library.mkdir()
    services.config.allow_root(second_library)
    occupied = second_library / source.name
    occupied.write_bytes(b"other fixture")
    with services.db.connect() as conn:
        target_id = conn.execute("INSERT INTO libraries(path,name) VALUES (?,?)",
                                 (str(second_library), "Second")).lastrowid
    result = client.post("/api/media/move", json={"media_ids": [media_id], "destination": str(second_library)}).json()
    assert result["moved"] == 1
    current = services.db.one("SELECT * FROM media WHERE id=?", (media_id,))
    assert current["library_id"] == target_id
    target = Path(current["path"])
    assert target.read_bytes() == b"fixture original"
    assert occupied.read_bytes() == b"other fixture"
    assert current["rel_path"] == target.name
    assert current["rel_key"] == target.name.casefold()


def test_failed_index_move_puts_the_fixture_back(client, services, lib, monkeypatch):
    media_id = lib.media()
    source = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    source.write_bytes(b"fixture original")
    target_dir = lib.root / "moved"
    services.config.allow_root(lib.root)

    def cannot_update(*_):
        raise ValueError("fixture index failure")

    monkeypatch.setattr(media, "update_media_location", cannot_update)
    result = client.post("/api/media/move", json={"media_ids": [media_id], "destination": str(target_dir)}).json()
    assert result["moved"] == 0
    assert source.read_bytes() == b"fixture original"
    assert not (target_dir / source.name).exists()
    assert services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"] == str(source)
