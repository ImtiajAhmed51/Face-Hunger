from concurrent.futures import ThreadPoolExecutor

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.app import CompressedStatic, _compressed_asset


def test_asset_compression_is_shared_and_respects_content_negotiation(tmp_path):
    source = b'{"fixture": 100}' * 200
    (tmp_path / "fixture.json").write_bytes(source)
    app = FastAPI()
    app.mount("/assets", CompressedStatic(directory=tmp_path))
    _compressed_asset.cache_clear()
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=4) as executor:
        def fetch(_):
            return client.get("/assets/fixture.json", headers={"Accept-Encoding": "gzip"})

        responses = list(executor.map(fetch, range(12)))
        assert all(r.headers["content-encoding"] == "gzip" and r.content == source for r in responses)
        assert _compressed_asset.cache_info().misses == 1
        identity = client.get("/assets/fixture.json", headers={"Accept-Encoding": "*;q=1, gzip;q=0"})
        assert identity.headers.get("content-encoding") is None
        assert identity.headers["vary"] == "Accept-Encoding"
        partial = client.get("/assets/fixture.json", headers={"Accept-Encoding": "gzip", "Range": "bytes=0-7"})
        assert partial.status_code == 206
        assert partial.content == source[:8]
        fresh = client.get("/assets/fixture.json", headers={"If-None-Match": responses[0].headers["etag"]})
        assert fresh.status_code == 304
        assert fresh.headers["vary"] == "Accept-Encoding"
