from PIL import Image

from backend.services.thumbnails import _placeholder_face_jpeg


def test_deleted_and_reused_face_id_never_serves_unlinked_crop(client, lib, services):
    media = lib.media()
    face = lib.face(media, lib.vector("first fixture"))
    crop = services.config.data_dir / "thumbnails" / f"face-{face}.jpg"
    Image.new("RGB", (32, 32), "red").save(crop)
    old = crop.read_bytes()
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET thumbnail=? WHERE id=?", (str(crop), face))
    assert client.get(f"/api/faces/{face}/thumbnail").content == old
    assert client.request("DELETE", f"/api/faces/{face}/permanent", json={"confirm": "DELETE FACE"}).status_code == 200
    assert not crop.exists()
    crop.write_bytes(old)  # stale cache file left behind by an older build
    assert lib.face(media, lib.vector("second fixture")) == face
    assert client.get(f"/api/faces/{face}/thumbnail").content == _placeholder_face_jpeg()
