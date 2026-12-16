"""Face quality scoring from detection score, pose (from 5-point landmarks), and blur.

Quality is used to:
- down-weight low-quality faces when forming person centroids / matching
- apply a heavier penalty in review_threshold decisions
- prefer high-quality faces as representatives
"""

from __future__ import annotations

import math
from typing import Optional, Sequence, Tuple

import numpy as np


def _landmark_pose(kps: np.ndarray) -> Tuple[float, float]:
    """Estimate rough yaw/pitch in [-1, 1] from InsightFace 5-point landmarks.

    Points: 0 left-eye, 1 right-eye, 2 nose, 3 left-mouth, 4 right-mouth.
    Returns (yaw, pitch) where |value| closer to 1 means more extreme pose.
    """
    if kps is None or np.asarray(kps).shape != (5, 2) or not np.isfinite(kps).all():
        return 0.0, 0.0
    pts = np.asarray(kps, dtype=np.float64)
    left_eye, right_eye, nose = pts[0], pts[1], pts[2]
    eye_mid = (left_eye + right_eye) * 0.5
    interocular = float(np.linalg.norm(right_eye - left_eye))
    if interocular < 1e-6:
        return 0.0, 0.0
    # Horizontal offset of nose relative to eye midpoint → yaw proxy
    yaw = float(np.clip((nose[0] - eye_mid[0]) / (interocular * 0.85), -1.5, 1.5))
    # Vertical: nose should sit below eyes; extreme up/down → pitch
    expected_y = eye_mid[1] + interocular * 0.55
    pitch = float(np.clip((nose[1] - expected_y) / (interocular * 0.9), -1.5, 1.5))
    return yaw, pitch


def _blur_score(bgr_crop: np.ndarray) -> float:
    """Laplacian variance based sharpness in [0, 1]. Higher = sharper."""
    if bgr_crop is None or bgr_crop.size == 0:
        return 0.5
    try:
        import cv2
        gray = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2GRAY) if bgr_crop.ndim == 3 else bgr_crop
        if gray.shape[0] < 8 or gray.shape[1] < 8:
            return 0.5
        var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        # Typical face crops: blurry < 50, sharp > 200
        return float(np.clip(math.log1p(var) / math.log1p(400.0), 0.0, 1.0))
    except Exception:
        return 0.5


def face_sharpness(bgr: Optional[np.ndarray], bbox: Optional[Sequence[float]]) -> float:
    """Sharpness of the face itself, independent of its size: Laplacian variance of the face crop
    scaled to 112 px (the recognizer's input size). Motion blur, camera shake and out-of-focus faces
    score low. Measured on real videos: below ~45 a face's embedding often no longer matches the
    rest of its own track (18-25%), from 45 up it almost always does (1-2%)."""
    if bgr is None or bbox is None:
        return float("nan")
    try:
        import cv2
        x, y, w, h = map(float, bbox)
        h_img, w_img = bgr.shape[:2]
        x1, y1 = max(0, int(x)), max(0, int(y))
        x2, y2 = min(w_img, int(x + w)), min(h_img, int(y + h))
        if x2 - x1 < 8 or y2 - y1 < 8:
            return 0.0
        crop = cv2.resize(bgr[y1:y2, x1:x2], (112, 112), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
        return float(cv2.Laplacian(gray, cv2.CV_64F).var())
    except Exception:
        return float("nan")


def face_pose(kps: Optional[np.ndarray]) -> float:
    """How frontal the face is, 1 = straight on, 0 = full profile / looking far up or down."""
    if kps is None:
        return float("nan")
    yaw, pitch = _landmark_pose(np.asarray(kps))
    return float(1.0 - min(1.0, 0.55 * abs(yaw) + 0.35 * abs(pitch)))


def face_quality(
    detection: float,
    kps: Optional[np.ndarray] = None,
    bgr: Optional[np.ndarray] = None,
    bbox: Optional[Sequence[float]] = None,
) -> float:
    """Combined quality in [0, 1].

    Components:
    - detection confidence (InsightFace det_score)
    - pose penalty from landmarks (profile / extreme pitch hurt)
    - blur penalty from Laplacian on the face crop
    """
    det = float(np.clip(detection, 0.0, 1.0))
    yaw, pitch = _landmark_pose(kps) if kps is not None else (0.0, 0.0)
    pose_penalty = min(1.0, 0.55 * abs(yaw) + 0.35 * abs(pitch))
    pose = 1.0 - pose_penalty

    blur = 0.5
    if bgr is not None and bbox is not None:
        try:
            x, y, w, h = map(float, bbox)
            h_img, w_img = bgr.shape[:2]
            x1 = max(0, int(x))
            y1 = max(0, int(y))
            x2 = min(w_img, int(x + w))
            y2 = min(h_img, int(y + h))
            if x2 > x1 and y2 > y1:
                blur = _blur_score(bgr[y1:y2, x1:x2])
        except Exception:
            blur = 0.5

    # Weighted geometric-ish combination; detection is primary gate
    quality = (det ** 0.55) * (0.35 + 0.65 * pose) * (0.4 + 0.6 * blur)
    return float(np.clip(quality, 0.0, 1.0))


