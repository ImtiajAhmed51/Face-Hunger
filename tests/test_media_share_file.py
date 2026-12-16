from pathlib import Path

import pytest


@pytest.mark.parametrize(("kind", "converted"), [("photo", False), ("video", False), ("video", True)])
def test_selection_share_serves_original_bytes_and_mime(client, services, lib, kind, converted):
    media_id = lib.media(kind)
    source = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    services.config.allow_root(source.parent)
    source.write_bytes(b"original bytes" if not converted else b"converted bytes")
    if converted:
        preserved = source.with_suffix(".mov.lfs_original")
        preserved.write_bytes(b"original bytes")
        with services.db.connect() as conn:
            conn.execute("UPDATE media SET original_path=? WHERE id=?", (str(preserved), media_id))
    response = client.get(f"/api/media/{media_id}/share-file")
    assert response.status_code == 200
    assert response.content == b"original bytes"
    mime = "image/jpeg" if kind == "photo" else "video/quicktime" if converted else "video/mp4"
    assert response.headers["content-type"] == mime
    assert response.headers["cache-control"] == "private, no-store"


def test_share_does_not_read_missing_media(client, lib):
    assert client.get(f"/api/media/{lib.media()}/share-file").status_code == 404
