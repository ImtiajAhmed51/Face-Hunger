import hashlib
import json

import pytest

from scripts import fetch_models


def test_install_reuses_only_verified_artifacts_and_stages_replacements(tmp_path, monkeypatch):
    good = b"fixture model"
    revision = "a" * 40
    name = "fixture"
    remote = "onnx/fixture.onnx"
    monkeypatch.setattr(fetch_models, "MODELS", {
        name: {"repo": "fixture/mock", "license": "fixture",
               "files": {"model.onnx": {"int8": remote, "fp16": "onnx/fp16.onnx"}}}
    })
    pin = tmp_path / "pins.json"
    pin.write_text(json.dumps({name: {
        "repo": "fixture/mock", "revision": revision, "files": {
            remote: {"bytes": len(good), "sha256": hashlib.sha256(good).hexdigest()},
            "onnx/fp16.onnx": {"bytes": len(good), "sha256": hashlib.sha256(good).hexdigest()},
        }
    }}))
    monkeypatch.setattr(fetch_models, "PIN_FILE", pin)
    download_urls = []

    def verified(url, target):
        download_urls.append(url)
        target.write_bytes(good)

    monkeypatch.setattr(fetch_models, "download", verified)
    fetch_models.fetch(name, tmp_path, "int8", revision, False)
    fetch_models.fetch(name, tmp_path, "int8", None, False)
    assert len(download_urls) == 1
    assert f"/resolve/{revision}/" in download_urls[0]
    with pytest.raises(ValueError, match="reviewed revision"):
        fetch_models.fetch(name, tmp_path, "int8", "main", False)
    with pytest.raises(ValueError, match="differs"):
        fetch_models.fetch(name, tmp_path, "fp16", None, False)

    dest = tmp_path / name
    previous = (dest / "MANIFEST.json").read_bytes()
    monkeypatch.setattr(fetch_models, "download", lambda _url, path: path.write_bytes(b"short"))
    with pytest.raises(ValueError, match="reviewed digest"):
        fetch_models.fetch(name, tmp_path, "int8", None, True)
    assert (dest / "MANIFEST.json").read_bytes() == previous
    assert (dest / "model.onnx").read_bytes() == good

    (dest / "model.onnx").write_bytes(b"x" * len(good))
    with pytest.raises(ValueError, match="differs"):
        fetch_models.fetch(name, tmp_path, "int8", None, False)
