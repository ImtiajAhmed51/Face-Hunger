from backend.video.keyframes import Keyframe
from backend.video.service import VideoService


def test_refresh_keeps_new_keyframe_images(services, lib, monkeypatch):
    service = VideoService(services)
    row = services.db.one("SELECT * FROM media WHERE id=?", (lib.media("video"),))
    monkeypatch.setattr(service, "image_encoder", lambda: None)
    monkeypatch.setattr("backend.media_processing._ffmpeg_bin", lambda: "ffmpeg")
    for image in (b"first", b"replacement"):
        monkeypatch.setattr("backend.video.service.extract_keyframes", lambda *a, **kw: [Keyframe(0, image)])
        service.analyze(row)
        key = services.db.one("SELECT id FROM video_keyframes WHERE media_id=?", (row["id"],))["id"]
        assert service.keyframe_path(key).read_bytes() == image
    assert list(service.keyframe_path(key).parent.glob("*.jpg")) == [service.keyframe_path(key)]
