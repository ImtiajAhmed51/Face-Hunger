import numpy as np

from backend.services import person_outlines
from backend.services.person_outlines import contour_paths, subject_paths


def test_contours_attach_only_to_matching_face():
    labels = np.zeros((100, 100), dtype=np.uint8)
    labels[10:90, 10:35] = 1
    labels[20:95, 60:90] = 2
    paths = contour_paths(labels, [(1, [12, 12, 20, 20]), (2, [62, 22, 20, 20]), (3, [40, 8, 14, 14])], 100, 100)
    assert sorted(item["face_ids"] for item in paths) == [[1], [2]]
    assert all(item["path"].startswith("M") and item["path"].endswith("Z") for item in paths)


def test_nearby_people_share_outline_and_distant_person_stays_separate():
    labels = np.zeros((200, 240), dtype=np.uint8)
    labels[25:175, 20:75] = 1
    labels[40:190, 78:128] = 2
    labels[25:160, 174:220] = 3
    faces = [(4, [24, 30, 25, 25]), (5, [82, 50, 25, 25]), (6, [180, 30, 25, 25])]
    paths = contour_paths(labels, faces, 240, 200)
    assert sorted(item["face_ids"] for item in paths) == [[4, 5], [6]]

    # Vision people stay visible even with no face records in the index.
    assert len(contour_paths(labels, [], 240, 200)) == 2


def test_subject_paths_keep_touching_instances_separate():
    labels = np.zeros((100, 120), dtype=np.uint8)
    labels[10:90, 10:60] = 1
    labels[10:90, 60:110] = 2
    items = subject_paths(labels, [(8, 20, [16, 12, 20, 20]), (9, 21, [64, 12, 20, 20])], 120, 100)
    assert [(item["id"], item["face_id"], item["person_id"]) for item in items] == [(1, 8, 20), (2, 9, 21)]
    assert items[0]["path"] != items[1]["path"]
    assert all(item["path"].endswith("Z") for item in items)
    assert subject_paths(labels, [], 120, 100)[0]["face_id"] is None


def test_subject_cache_reuses_masks_and_invalidates_changed_media(tmp_path, monkeypatch):
    video = tmp_path / "video.mp4"
    video.write_bytes(b"test source")
    labels = np.arange(6, dtype=np.uint8).reshape(2, 3)
    calls = []
    monkeypatch.setattr(person_outlines, "_frame_input", lambda path, at: calls.append((path, at)) or labels)
    monkeypatch.setattr(person_outlines, "_infer", lambda image, cache: image)
    cache = tmp_path / "mask-cache"
    for time in (1.0, 1.0, 2.0):
        np.testing.assert_array_equal(person_outlines._cached_subject_mask(video, cache, time), labels)
    assert calls == [(video, 1.0), (video, 2.0)]
    video.write_bytes(b"changed source")
    person_outlines._cached_subject_mask(video, cache, 1.0)
    assert calls[-1] == (video, 1.0)
    assert len(calls) == 3


def test_halo_layer_masks_out_subject_interior():
    import base64

    import cv2

    alpha = np.zeros((200, 200), dtype=np.uint8)
    cv2.circle(alpha, (100, 100), 40, 255, -1, lineType=cv2.LINE_AA)
    built = person_outlines._halo_layer(alpha)
    assert built is not None
    url, box = built
    assert url.startswith("data:image/png;base64,")
    assert len(box) == 4 and all(0 <= v <= 1000 for v in box)
    raw = base64.b64decode(url.split(",", 1)[1])
    img = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    assert img is not None and img.shape[2] == 4
    # Center of the circle (inside the person) must have zero glow alpha (no inward haze).
    cy, cx = img.shape[0] // 2, img.shape[1] // 2
    assert int(img[cy, cx, 3]) == 0
    # Outer rim must have bright white alpha.
    assert int(img[:, :, 3].max()) > 200


def test_clockwise_wave_paths_order_left_to_right_and_wind_clockwise():
    labels = np.zeros((200, 300), dtype=np.uint8)
    labels[30:190, 20:90] = 1
    labels[40:190, 200:270] = 2
    waves = person_outlines._clockwise_wave_paths(labels)
    assert len(waves) == 2
    assert all(w["path"].startswith("M") and w["path"].endswith("Z") and w["length"] > 100 for w in waves)
