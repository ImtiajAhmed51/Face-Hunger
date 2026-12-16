"""Manual UI fixture: disposable synthetic library, bound only to localhost:8779."""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import uvicorn
from test_face_dataset import DatasetTests

from backend.app import create_app
from backend.services.container import Services

fixture = DatasetTests()
fixture.setUp()
config = fixture.config
config.frontend_dir = Path(__file__).resolve().parents[1] / "frontend" / "dist"
config.host = "127.0.0.1"
config.port = 8779
engine = SimpleNamespace(
    status=lambda: {
        "state": "idle",
        "provider": "CPUExecutionProvider",
        "provider_label": "CPU",
        "available_providers": ["CPUExecutionProvider"],
        "model": "fixture",
        "error": None,
        "detection_size": 640,
        "multi_scale": False,
    }
)
services = Services(config, engine=engine)
services.start_background = services.jobs.start
Path("/tmp/fh-dataset-fixture.json").write_text(json.dumps({"root": str(fixture.root), "destination": str(fixture.output)}))
try:
    uvicorn.run(create_app(services=services), host="127.0.0.1", port=8779, log_level="warning")
finally:
    fixture.doCleanups()
