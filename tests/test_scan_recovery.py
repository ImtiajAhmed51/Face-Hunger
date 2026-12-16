from threading import Event

from PIL import Image

from backend.routers import jobs
from backend.services import libraries


def test_scan_pause_reasons_and_battery_resume(services, lib, client, monkeypatch):
    worker = services.worker
    release = Event()
    entered = Event()

    def scan():
        worker._update(phase="loading_model")
        entered.set()
        release.wait()
        worker._checkpoint()

    job_id = worker._launch(1, scan)["id"]
    try:
        assert entered.wait(timeout=30), "Scan worker did not reach the pause test barrier"
        monkeypatch.setattr(libraries, "on_battery", lambda: True)
        monkeypatch.setattr(jobs, "on_battery", lambda: True)
        services.libraries._battery_guard()
        worker._update(phase="scanning")  # late progress must preserve the current pause reason
        assert client.get(f"/api/jobs/{job_id}").json()["phase"] == "waiting_for_power"
        rejected = client.post(f"/api/index/{job_id}/resume")
        assert rejected.status_code == 409 and "pauses scans on battery" in rejected.json()["detail"]
        monkeypatch.setattr(libraries, "on_battery", lambda: False)
        monkeypatch.setattr(jobs, "on_battery", lambda: False)
        services.libraries._battery_guard()
        assert client.get(f"/api/jobs/{job_id}").json()["phase"] == "scanning"
        assert client.post(f"/api/index/{job_id}/pause").json()["phase"] == "paused_by_user"
        assert client.patch("/api/libraries/1", json={"paused": True}).status_code == 200
        assert client.get(f"/api/jobs/{job_id}").json()["phase"] == "paused_in_library"
        assert client.post(f"/api/index/{job_id}/resume").json()["status"] == "running"
        assert not services.db.one("SELECT paused FROM libraries WHERE id=1")["paused"]
    finally:
        release.set()
        worker._thread.join(timeout=30)
        assert not worker._thread.is_alive(), "Scan worker failed to exit after releasing the barrier"


def test_retry_failed_scan_only_indexes_failed_files(services, lib, client):
    config = services.config
    config.allow_root(lib.root)
    worker = services.worker
    worker.engine.configure = lambda **kw: None
    worker.engine.load = lambda: {"provider_label": "fixture"}
    worker.engine.detect = lambda image: []
    worker.on_finished = None
    broken = lib.root / "broken.png"
    broken.write_bytes(b"invalid")
    healthy = lib.root / "healthy.png"
    Image.new("RGB", (80, 80)).save(healthy)

    def scan(retry_failed=False):
        response = client.post("/api/index", json={"library_id": 1, "retry_failed": retry_failed})
        assert response.status_code == 200, response.text
        worker._thread.join(timeout=45)
        assert not worker.busy, f"Scan worker did not finish job {response.json()['id']}"
        return client.get(f"/api/jobs/{response.json()['id']}").json()

    first = scan()
    assert first["status"] == "completed" and first["failed"] == 1
    assert "broken.png" in first["error"]
    Image.new("RGB", (80, 80)).save(broken)
    Image.new("RGB", (90, 90)).save(lib.root / "new.png")
    retried = scan(retry_failed=True)
    assert retried["status"] == "completed" and retried["failed"] == 0
    assert retried["skipped"] == 2
    files = services.db.all("SELECT name,status FROM media ORDER BY name")
    assert files == [{"name": "broken.png", "status": "indexed"}, {"name": "healthy.png", "status": "indexed"}]
