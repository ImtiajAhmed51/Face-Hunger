import errno
import sys
import types
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from backend.engine import Engine
from backend.ops.logging import _ResilientStream


class _BrokenStdio:
    def __init__(self, err_no: int):
        self.err_no = err_no

    def write(self, _data: str) -> int:
        raise OSError(self.err_no, "Input/output error")

    def flush(self) -> None:
        raise OSError(self.err_no, "Input/output error")


class EngineStdioTests(unittest.TestCase):
    def test_resilient_stream_swallows_detached_pty_errors(self):
        for err_no in (errno.EIO, errno.EPIPE, errno.EBADF):
            stream = _ResilientStream(_BrokenStdio(err_no))
            self.assertEqual(stream.write("Applied providers: []\n"), len("Applied providers: []\n"))
            stream.flush()

    def test_resilient_stream_propagates_unrelated_oserror(self):
        stream = _ResilientStream(_BrokenStdio(errno.ENOSPC))
        with self.assertRaises(OSError) as ctx:
            stream.write("disk full")
        self.assertEqual(ctx.exception.errno, errno.ENOSPC)

    def test_engine_load_survives_eio_stdout(self):
        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            model_dir = tmp_path / "models" / "buffalo_l"
            model_dir.mkdir(parents=True)
            (model_dir / "retinaface_r50.onnx").write_bytes(b"det")
            (model_dir / "w600k_r50.onnx").write_bytes(b"rec")
            data_dir = tmp_path / "data"
            data_dir.mkdir(parents=True)

            class FakeDetector:
                taskname = "detection"

                def __init__(self, *_args, **_kwargs):
                    self.session = SimpleNamespace(get_providers=lambda: ["CPUExecutionProvider"])

                def prepare(self, **_kwargs):
                    print("warning from detector prepare")

                def detect(self, _img):
                    return np.zeros((0, 5), dtype=np.float32), np.zeros((0, 5, 2), dtype=np.float32)

            class FakeRecognizer:
                taskname = "recognition"
                input_size = (112, 112)
                input_mean = 127.5
                input_std = 127.5

                def __init__(self):
                    self.session = SimpleNamespace(get_providers=lambda: ["CPUExecutionProvider"])

                def prepare(self, **_kwargs):
                    print("Applied providers: ['CPUExecutionProvider']")

                def get_feat(self, _img):
                    return np.ones((1, 512), dtype=np.float32)

            fake_ort = types.ModuleType("onnxruntime")
            fake_ort.disable_telemetry_events = lambda: None
            fake_ort.get_available_providers = lambda: ["CPUExecutionProvider"]
            fake_ort.ExecutionMode = SimpleNamespace(ORT_SEQUENTIAL=1)
            fake_ort.SessionOptions = lambda: SimpleNamespace(
                intra_op_num_threads=1,
                inter_op_num_threads=1,
                enable_mem_pattern=True,
                execution_mode=0,
            )

            fake_zoo = types.ModuleType("insightface.model_zoo")

            def fake_get_model(_path, **_kwargs):
                # Reproduce insightface.model_zoo.model_zoo:41 print on model open
                print("Applied providers: ['CPUExecutionProvider'], with options: {'CPUExecutionProvider': {}}")
                return FakeRecognizer()

            fake_zoo.get_model = fake_get_model
            fake_insightface = types.ModuleType("insightface")
            fake_insightface.model_zoo = fake_zoo

            cfg = SimpleNamespace(
                model_dir=tmp_path / "models",
                data_dir=data_dir,
                face_recognizer="w600k_r50.onnx",
                face_detector="retinaface_r50.onnx",
                face_provider="cpu",
                face_detection_threshold=0.6,
                face_min_size=24,
                face_min_embedding_norm=0.0,
                face_inference_threads=1,
            )

            with (
                patch.dict(
                    sys.modules,
                    {
                        "onnxruntime": fake_ort,
                        "insightface": fake_insightface,
                        "insightface.model_zoo": fake_zoo,
                    },
                ),
                patch("backend.retinaface.RetinaFaceDetector", FakeDetector),
                patch.object(sys, "stdout", _BrokenStdio(errno.EIO)),
                patch.object(sys, "stderr", _BrokenStdio(errno.EIO)),
            ):
                engine = Engine(cfg)
                status = engine.load()
                self.assertEqual(status["state"], "ready")
                self.assertEqual(status["provider"], "CPUExecutionProvider")


if __name__ == "__main__":
    unittest.main()
