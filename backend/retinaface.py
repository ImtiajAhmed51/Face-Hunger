"""RetinaFace (ResNet-50) face detector for ONNX models exported from the PyTorch RetinaFace project.

The model takes a BGR image minus the per-channel means (104, 117, 123) and returns, for every prior
box, a box offset (``loc``), background/face scores after softmax (``conf``) and five landmark offsets
(``landms``). This class decodes them into the same shape InsightFace detectors return, so the engine
can use either: ``detect()`` gives ``(boxes[N, 5] = x1, y1, x2, y2, score; landmarks[N, 5, 2])`` with
the landmarks ordered left eye, right eye, nose, left mouth corner, right mouth corner.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np

MEANS = np.array([104.0, 117.0, 123.0], dtype=np.float32)
STEPS = (8, 16, 32)
MIN_SIZES = ((16, 32), (64, 128), (256, 512))
VARIANCES = (0.1, 0.2)
NMS_THRESHOLD = 0.4


def _priors(height: int, width: int) -> np.ndarray:
    """Anchor centres and sizes, relative to the padded input, in the order the model emits them."""
    rows = []
    for step, sizes in zip(STEPS, MIN_SIZES):
        fh, fw = math.ceil(height / step), math.ceil(width / step)
        ys, xs = np.meshgrid(np.arange(fh), np.arange(fw), indexing="ij")
        cx = ((xs + 0.5) * step / width).reshape(-1, 1)
        cy = ((ys + 0.5) * step / height).reshape(-1, 1)
        # Both sizes of one cell sit next to each other: (cell, size) order.
        cells = np.concatenate([np.concatenate([cx, cy, np.full_like(cx, s / width), np.full_like(cy, s / height)], axis=1)
                                for s in sizes], axis=1).reshape(-1, 4)
        rows.append(cells)
    return np.concatenate(rows, axis=0).astype(np.float32)


def _nms(boxes: np.ndarray, scores: np.ndarray, threshold: float) -> list[int]:
    x1, y1, x2, y2 = boxes.T
    areas = (x2 - x1 + 1) * (y2 - y1 + 1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size:
        i = order[0]
        keep.append(int(i))
        xx1, yy1 = np.maximum(x1[i], x1[order[1:]]), np.maximum(y1[i], y1[order[1:]])
        xx2, yy2 = np.minimum(x2[i], x2[order[1:]]), np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1 + 1) * np.maximum(0.0, yy2 - yy1 + 1)
        overlap = inter / (areas[i] + areas[order[1:]] - inter)
        order = order[1:][overlap <= threshold]
    return keep


def fixed_shape_model(source: Path, width: int, height: int, cache_dir: Path) -> Path:
    """A copy of the model with the input fixed to 1x3xHxW and its shape arithmetic folded into constants.

    The exported graph computes anchor/reshape sizes at runtime (Shape, Gather, Unsqueeze, Concat). CoreML
    cannot run those, so the graph used to split into 3 CoreML parts with CPU work between them. With the
    size fixed and folded, 188 of 191 nodes run in CoreML; measured 183 ms -> 34 ms per 640x640 frame with
    identical detections. Built once per model file and size, then reused."""
    import onnx
    import onnxruntime as ort
    from onnxruntime.tools.make_dynamic_shape_fixed import make_input_shape_fixed

    stat = source.stat()
    target = cache_dir / f"{source.stem}-{width}x{height}-{stat.st_size}-{stat.st_mtime_ns}.onnx"
    if target.is_file():
        return target
    cache_dir.mkdir(parents=True, exist_ok=True)
    model = onnx.load(str(source))
    make_input_shape_fixed(model.graph, model.graph.input[0].name, [1, 3, height, width])
    staging = target.with_suffix(".fixed.tmp")
    folded = target.with_suffix(".folded.tmp")
    onnx.save(model, str(staging))
    try:
        options = ort.SessionOptions()
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC  # constant folding only
        options.optimized_model_filepath = str(folded)
        ort.InferenceSession(str(staging), options, providers=["CPUExecutionProvider"])
        folded.replace(target)
    finally:
        staging.unlink(missing_ok=True)
        folded.unlink(missing_ok=True)
    for old in cache_dir.glob(f"{source.stem}-{width}x{height}-*.onnx"):  # an older copy of a replaced model
        if old != target:
            old.unlink(missing_ok=True)
    return target


class _Sessions:
    """One ONNX Runtime session per input size, behaving like a single session for the engine's
    provider checks (``get_providers``) and its CoreML-to-CPU fallback (``set_providers``)."""

    def __init__(self, factory):
        self._factory, self._by_size, self._providers = factory, {}, None

    def get(self, size):
        if size not in self._by_size:
            session = self._factory(size)
            if self._providers is not None:
                session.set_providers(self._providers)
            self._by_size[size] = session
        return self._by_size[size]

    def get_providers(self):
        sessions = list(self._by_size.values())
        return sessions[0].get_providers() if sessions else []

    def set_providers(self, providers):
        self._providers = list(providers)
        for session in self._by_size.values():
            session.set_providers(self._providers)


class RetinaFaceDetector:
    """Drop-in for an InsightFace detection model: same ``taskname``, ``input_size``, ``session``,
    ``prepare()`` and ``detect()``."""

    taskname = "detection"

    def __init__(self, model_file: str | Path, providers=None, sess_options=None, cache_dir: str | Path | None = None):
        import onnxruntime as ort

        self.model_file = str(model_file)
        source = Path(model_file)
        probe = ort.InferenceSession(self.model_file, providers=["CPUExecutionProvider"])
        inputs = probe.get_inputs()
        outputs = [o.name for o in probe.get_outputs()]
        if len(inputs) != 1 or len(inputs[0].shape) != 4 or not {"loc", "conf", "landms"} <= set(outputs):
            raise RuntimeError("Not a RetinaFace model: expected one image input and loc/conf/landms outputs")
        self.input_name = inputs[0].name
        self.output_names = ["loc", "conf", "landms"]
        del probe

        def factory(size):
            width, height = size
            path = fixed_shape_model(source, width, height, Path(cache_dir)) if cache_dir else source
            return ort.InferenceSession(str(path), sess_options=sess_options, providers=providers)

        self.session = _Sessions(factory)
        self.input_size = (640, 640)
        self.det_thresh = 0.5
        self._prior_cache: dict[tuple[int, int], np.ndarray] = {}

    def prepare(self, ctx_id=0, input_size=None, det_thresh=None, **_):
        if input_size is not None:
            self.input_size = tuple(int(v) for v in input_size)
        if det_thresh is not None:
            self.det_thresh = float(det_thresh)
        self.session.get(self.input_size)  # build and compile the usual size now, not on the first photo

    def _anchors(self, height: int, width: int) -> np.ndarray:
        key = (height, width)
        if key not in self._prior_cache:
            self._prior_cache[key] = _priors(height, width)
        return self._prior_cache[key]

    def detect(self, img, input_size=None, max_num=0, metric="default"):
        import cv2

        size_w, size_h = input_size or self.input_size
        height, width = img.shape[:2]
        # Letterbox into a fixed canvas: one input shape lets CoreML reuse its compiled model.
        scale = min(size_w / width, size_h / height)
        new_w, new_h = max(1, round(width * scale)), max(1, round(height * scale))
        canvas = np.zeros((size_h, size_w, 3), dtype=np.float32)
        canvas[:new_h, :new_w] = cv2.resize(img, (new_w, new_h)).astype(np.float32)
        canvas -= MEANS
        blob = canvas.transpose(2, 0, 1)[None]
        loc, conf, landms = self.session.get((size_w, size_h)).run(self.output_names, {self.input_name: blob})
        loc, scores, landms = loc[0], conf[0][:, 1], landms[0]
        priors = self._anchors(size_h, size_w)
        if priors.shape[0] != loc.shape[0]:
            raise RuntimeError(f"RetinaFace returned {loc.shape[0]} boxes for {priors.shape[0]} anchors")
        keep = scores >= self.det_thresh
        if not keep.any():
            return np.zeros((0, 5), dtype=np.float32), np.zeros((0, 5, 2), dtype=np.float32)
        loc, scores, landms, priors = loc[keep], scores[keep], landms[keep], priors[keep]
        centres = priors[:, :2] + loc[:, :2] * VARIANCES[0] * priors[:, 2:]
        sizes = priors[:, 2:] * np.exp(loc[:, 2:] * VARIANCES[1])
        boxes = np.concatenate([centres - sizes / 2, centres + sizes / 2], axis=1)
        points = priors[:, None, :2] + landms.reshape(-1, 5, 2) * VARIANCES[0] * priors[:, None, 2:]
        # From relative canvas units to pixels of the original image.
        boxes *= np.array([size_w, size_h, size_w, size_h], dtype=np.float32) / scale
        points *= np.array([size_w, size_h], dtype=np.float32) / scale
        order = _nms(boxes, scores, NMS_THRESHOLD)
        boxes, scores, points = boxes[order], scores[order], points[order]
        if max_num and len(order) > max_num:
            boxes, scores, points = boxes[:max_num], scores[:max_num], points[:max_num]
        dets = np.concatenate([boxes, scores[:, None]], axis=1).astype(np.float32)
        return dets, points.astype(np.float32)
