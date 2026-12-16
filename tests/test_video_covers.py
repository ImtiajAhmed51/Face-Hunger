import hashlib
import io
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from backend.media_processing import _ffmpeg_bin
from backend.services.thumbnails import thumbnail_headers


def test_black_legacy_thumbnail_is_replaced_by_a_playable_frame(client, services, lib):
    ffmpeg = _ffmpeg_bin()
    if not ffmpeg:
        pytest.skip("FFmpeg is needed to build a synthetic video")
    media_id = lib.media("video")
    row = services.db.one("SELECT * FROM media WHERE id=?", (media_id,))
    original = Path(row["path"])
    subprocess.run(
        [ffmpeg, "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=160x90:r=10:d=2",
         "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=4",
         "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "mpeg4", str(original)],
        check=True, capture_output=True, timeout=15,
    )
    original_hash = hashlib.sha256(original.read_bytes()).digest()
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET duration=6 WHERE id=?", (media_id,))
    legacy = services.config.data_dir / "thumbnails" / f"media-{media_id}.jpg"
    legacy.parent.mkdir(exist_ok=True)
    Image.new("RGB", (160, 90), "black").save(legacy)
    legacy_bytes = legacy.read_bytes()
    old_tag = thumbnail_headers(legacy, 384, services.edits.get(media_id))["ETag"]

    url = f"/api/media/{media_id}/thumbnail?size=384"
    response = client.get(url, headers={"If-None-Match": old_tag})
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/webp"
    with Image.open(io.BytesIO(response.content)) as preview:
        assert preview.convert("L").getextrema()[1] > 90
    assert client.get(url, headers={"If-None-Match": response.headers["etag"]}).status_code == 304
    assert str(media_id) in client.get(f"/api/media/lqip?ids={media_id}").json()["items"]

    with services.db.connect() as conn:
        conn.execute("UPDATE media SET duration=NULL WHERE id=?", (media_id,))
        keyframe_id = conn.execute("INSERT INTO video_keyframes(media_id, t) VALUES (?, 0)", (media_id,)).lastrowid
    keyframe = services.video.keyframe_path(keyframe_id)
    keyframe.parent.mkdir(exist_ok=True)
    keyframe.write_bytes(legacy_bytes)
    assert client.get(f"/api/keyframes/{keyframe_id}/image").status_code == 200
    assert client.get(f"/api/keyframes/{keyframe_id}/image?skim=true").status_code == 404

    storyboard_url = f"/api/media/{media_id}/storyboard"
    board = client.get(storyboard_url)
    assert board.status_code == 200
    frames = board.json()["frames"]
    assert frames and all(frame["t"] >= 2 for frame in frames)
    for frame in frames:
        image = client.get(f"{storyboard_url}/{frame['i']}")
        assert image.status_code == 200
        with Image.open(io.BytesIO(image.content)) as preview:
            assert preview.convert("L").getextrema()[1] > 90
    assert client.get(storyboard_url).json()["frames"] == frames

    clip = client.get(f"/api/media/{media_id}/hover-preview")
    assert clip.status_code == 200
    first_frame = subprocess.run(
        [ffmpeg, "-loglevel", "error", "-i", "pipe:0", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
        input=clip.content, capture_output=True, check=True, timeout=10,
    )
    with Image.open(io.BytesIO(first_frame.stdout)) as preview:
        assert preview.convert("L").getextrema()[1] > 90

    original.rename(original.with_suffix(".offline"))
    assert client.get(url).content == response.content
    assert hashlib.sha256(original.with_suffix(".offline").read_bytes()).digest() == original_hash
    assert legacy.read_bytes() == legacy_bytes


def test_video_with_no_usable_preview_returns_a_fallback_status(client, services, lib):
    media_id = lib.media("video")
    legacy = services.config.data_dir / "thumbnails" / f"media-{media_id}.jpg"
    legacy.parent.mkdir(exist_ok=True)
    Image.new("RGB", (160, 90), "#808080").save(legacy)

    assert client.get(f"/api/media/{media_id}/thumbnail?size=384").status_code == 404
    assert client.get(f"/api/media/lqip?ids={media_id}").json()["items"] == {}
