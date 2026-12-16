from pathlib import Path

from backend.services import ocr


def test_reused_media_id_cannot_serve_old_caption_or_ocr(services, lib, monkeypatch):
    media_id = lib.media()
    path = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    path.write_bytes(b"first fixture")
    monkeypatch.setattr(ocr, "recognize_image_file", lambda *_: ["oldneedle"])
    index = ocr.get_ocr_index(services.config.data_dir)
    assert index.get_or_extract(media_id, path)["text"] == "oldneedle"
    assert index.search("oldneedle")[0][0] == media_id
    with services.db.connect() as conn:
        conn.execute("INSERT INTO media_captions(media_id,caption,model) VALUES (?, 'oldcaption', 'fixture')", (media_id,))
        conn.execute("INSERT INTO caption_fts(rowid,caption,tags) VALUES (?, 'oldcaption','')", (media_id,))
        conn.execute("DELETE FROM media WHERE id=?", (media_id,))
    assert lib.media() == media_id
    assert index.search("oldneedle") == []
    assert index.snippets([media_id]) == {}
    assert services.db.one("SELECT rowid FROM caption_fts WHERE caption_fts MATCH 'oldcaption'") is None


def test_ocr_updates_remove_old_terms_after_reindex(services, lib, monkeypatch):
    media_id = lib.media()
    path = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    path.write_bytes(b"first fixture")
    monkeypatch.setattr(ocr, "recognize_image_file", lambda *_: ["oldneedle"])
    index = ocr.get_ocr_index(services.config.data_dir)
    assert index.get_or_extract(media_id, path)["text"] == "oldneedle"

    path.write_bytes(b"replacement fixture")
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET size=?, mtime_ns=? WHERE id=?",
                     (path.stat().st_size, path.stat().st_mtime_ns, media_id))
    monkeypatch.setattr(ocr, "recognize_image_file", lambda *_: ["newneedle"])
    assert index.get_or_extract(media_id, path)["text"] == "newneedle"
    assert index.search("oldneedle") == []
    assert index.search("newneedle")[0][0] == media_id


def test_ocr_cleanup_replays_after_library_commit(services, lib, monkeypatch):
    media_id = lib.media()
    path = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    path.write_bytes(b"private fixture")
    monkeypatch.setattr(ocr, "recognize_image_file", lambda *_: ["privateword"])
    index = ocr.get_ocr_index(services.config.data_dir)
    assert index.get_or_extract(media_id, path)["text"] == "privateword"
    with services.db.connect() as conn:
        conn.execute("DELETE FROM media WHERE id=?", (media_id,))
    assert lib.media() == media_id

    assert index.prune_obsolete([media_id]) == 1
    assert index.prune_obsolete() == 0
    from contextlib import closing
    with closing(index._connect()) as conn:
        assert conn.execute("SELECT * FROM media_ocr").fetchall() == []
        assert conn.execute("SELECT rowid FROM ocr_fts WHERE ocr_fts MATCH 'privateword'").fetchall() == []


def test_ocr_scan_revisits_changed_source_before_main_rescan(services, lib, monkeypatch):
    media_id = lib.media()
    path = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    path.write_bytes(b"oldword")
    monkeypatch.setattr(ocr, "recognize_image_file", lambda source, _: [source.read_text()])
    index = ocr.get_ocr_index(services.config.data_dir)
    assert index.get_or_extract(media_id, path)["text"] == "oldword"

    path.write_bytes(b"replacementword")
    index.start_scan(services.db)
    index._scan_thread.join(timeout=5)
    assert not index._scan_thread.is_alive()
    assert index.search("oldword") == []
    assert index.search("replacementword")[0][0] == media_id
