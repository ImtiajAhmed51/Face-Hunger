import hashlib
import json
from io import BytesIO

from scripts import fetch_models


def test_siglip_setup_reports_optional_head_without_running_missing_script(tmp_path, monkeypatch, capsys):
    def download(_url, target):
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"fixture")

    pin = tmp_path / "pins.json"
    sources = json.loads(fetch_models.PIN_FILE.read_text())
    source = sources["siglip2-base-patch16-224"]
    for path in source["files"]:
        source["files"][path] = {"bytes": 7, "sha256": hashlib.sha256(b"fixture").hexdigest()}
    pin.write_text(json.dumps(sources))
    monkeypatch.setattr(fetch_models, "PIN_FILE", pin)
    monkeypatch.setattr(fetch_models, "download", download)
    assert fetch_models.main(["--model-dir", str(tmp_path), "--only", "siglip2-base-patch16-224"]) == 0
    assert (tmp_path / "siglip2-base-patch16-224" / "MANIFEST.json").is_file()
    assert "separate aesthetic_head.json" in capsys.readouterr().out


def test_short_download_reports_failure_without_installing_file(tmp_path, monkeypatch, capsys):
    response = BytesIO(b"partial")
    response.headers = {"Content-Length": "100"}
    monkeypatch.setattr(fetch_models.urllib.request, "urlopen", lambda *_args, **_kwargs: response)

    assert fetch_models.main(["--model-dir", str(tmp_path), "--only", "dinov2-small"]) == 1
    assert "Incomplete download" in capsys.readouterr().err
    assert not (tmp_path / "dinov2-small").exists()
    assert not list(tmp_path.glob(".model-stage-*"))
