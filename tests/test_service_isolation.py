from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

from fastapi.testclient import TestClient

from backend.app import create_app
from backend.config import Config
from backend.services.container import Services


def test_two_app_instances_keep_overlapping_album_ids_isolated(services, tmp_path):
    other_config = Config(data_dir=tmp_path / "second-data", model_dir=tmp_path / "models", watch=False)
    other_config.allowed_hosts = "testserver"
    other = Services(other_config, engine=SimpleNamespace())
    first = TestClient(create_app(services=services))
    second = TestClient(create_app(services=other))
    headers = {"X-LFS-Request": "1"}
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            a = executor.submit(first.post, "/api/albums", headers=headers, json={"name": "First"})
            b = executor.submit(second.post, "/api/albums", headers=headers, json={"name": "Second"})
            assert a.result().is_success
            assert b.result().is_success
        assert services.db.one("SELECT id,name FROM albums") == {"id": 1, "name": "First"}
        assert other.db.one("SELECT id,name FROM albums") == {"id": 1, "name": "Second"}
    finally:
        second.close()
        first.close()
        other.close()


def test_album_favorite_and_zip_contracts(client, lib):
    schemas = client.app.openapi()["paths"]
    for path, method, model in (
        ("/api/albums", "post", "AlbumCreated"),
        ("/api/albums/{album_id}/items", "post", "AlbumItemsAdded"),
        ("/api/albums/{album_id}/items/remove", "post", "AlbumItemsRemoved"),
        ("/api/favorites", "post", "FavoritesChanged"),
    ):
        response = schemas[path][method]["responses"]["200"]["content"]["application/json"]
        assert response["schema"]["$ref"].endswith(f"/{model}")
    binary = schemas["/api/backup/files/{name}"]["get"]["responses"]["200"]["content"]["application/zip"]
    assert binary["schema"]["format"] == "binary"
    media_id = lib.media()
    created = client.post("/api/albums", json={"name": "Fixture", "media_ids": [media_id]})
    assert set(created.json()) == {"album_id", "added", "audit_id"}
    favorites = client.post("/api/favorites", json={"media_ids": [media_id, 9999], "favorite": True})
    assert favorites.json()["skipped_ids"] == [9999]


def test_shutdown_does_not_close_stores_under_an_active_job(services):
    from threading import Event

    started = Event()
    release = Event()

    def blocked(ctx):
        started.set()
        release.wait()

    services.jobs.register("fixture_wait", blocked)
    services.jobs.enqueue("fixture_wait", {})
    services.jobs.start()
    try:
        assert started.wait(5)
        assert services.close(timeout=0) is False
        assert services._stores_closed is False
    finally:
        release.set()
    assert services.close() is True
    assert services._stores_closed is True
