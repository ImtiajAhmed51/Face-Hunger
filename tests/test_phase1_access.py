"""Exercise library privacy using disposable databases and archives."""

import sqlite3
import zipfile

from fastapi.testclient import TestClient

from backend.app import create_app
from backend.ops.backup import DB_NAME, export_backup
from backend.routers.auth import _set_kv


def test_guest_can_browse_but_cannot_list_or_download_owner_backups(services, client, tmp_path):
    _set_kv(services.db, "lan_pin_hash", "fixture-hash")
    _set_kv(services.db, "lan_guest_enabled", "1")
    assert client.post("/api/settings/viewers", json={"name": "Fixture viewer"}).status_code == 201
    archive = export_backup(services.db, services.config.data_dir)
    archive_url = "/api/backup/files/" + archive["name"]

    with TestClient(create_app(services=services), base_url="https://testserver",
                    client=("192.0.2.10", 50000), headers={"X-LFS-Request": "1"}) as guest:
        assert guest.post("/api/auth/guest").status_code == 200
        assert guest.get("/api/media").status_code == 200
        for url in ("/api/backup", archive_url, "/api/jobs", "/api/audit"):
            assert guest.get(url).status_code == 403
        assert guest.post("/api/backup/export").status_code == 403

    assert client.get("/api/backup").status_code == 200
    assert client.get(archive_url).status_code == 200
    with zipfile.ZipFile(archive["path"]) as backup:
        snapshot = tmp_path / DB_NAME
        snapshot.write_bytes(backup.read(DB_NAME))
    with sqlite3.connect(snapshot) as copy:
        assert not copy.execute("SELECT key FROM settings WHERE key GLOB 'lan_*'").fetchall()
        assert not copy.execute("SELECT id FROM lan_viewers").fetchall()
    assert services.db.one("SELECT value FROM settings WHERE key='lan_pin_hash'") is not None


def test_network_requires_pairing_and_fails_closed_when_pin_is_removed(services, client):
    import pytest

    from backend.config import ConfigError
    from backend.routers.auth import require_lan_pairing

    with pytest.raises(ConfigError):
        require_lan_pairing("0.0.0.0", services.db)
    require_lan_pairing("127.0.0.1", services.db)
    with TestClient(create_app(services=services), base_url="https://testserver",
                    client=("192.0.2.10", 50000), headers={"X-LFS-Request": "1"}) as remote:
        assert remote.get("/api/media").status_code == 401
        assert remote.get("/api/auth/status").json()["authenticated"] is False
        assert remote.post("/api/auth/unlock", json={"pin": "fixture-network-passphrase"}).status_code == 403
        _set_kv(services.db, "lan_guest_enabled", "1")
        assert remote.post("/api/auth/guest").status_code == 403

        assert client.post("/api/settings/lan-security", json={"pin": "fixture-network-passphrase"}).status_code == 200
        require_lan_pairing("0.0.0.0", services.db)
        assert remote.post("/api/auth/unlock", json={"pin": "fixture-network-passphrase"}).status_code == 200
        assert remote.get("/api/media").status_code == 200
        assert remote.post("/api/settings/lan-security", json={"pin": ""}).status_code == 403

        assert client.post("/api/settings/lan-security", json={"pin": ""}).status_code == 200
        assert remote.get("/api/media").status_code == 401
        assert client.get("/api/media").status_code == 200


def test_remote_http_rejected_and_session_cookie_is_secure(services, client):
    assert client.post("/api/settings/lan-security", json={"pin": "fixture-network-passphrase", "guest_enabled": True}).status_code == 200
    app = create_app(services=services)
    headers = {"X-LFS-Request": "1"}
    with TestClient(app, base_url="http://testserver", client=("192.0.2.10", 50000), headers=headers) as remote:
        assert remote.get("/api/auth/status", headers={"X-Forwarded-Proto": "https"}).status_code == 403
        assert remote.post("/api/auth/unlock", json={"pin": "fixture-network-passphrase"}).status_code == 403
    with TestClient(app, base_url="https://testserver", client=("192.0.2.10", 50000), headers=headers) as remote:
        assert remote.post("/api/auth/guest", headers={"Origin": "http://testserver"}).status_code == 403
        for route, body in (("guest", {}), ("unlock", {"pin": "fixture-network-passphrase"})):
            response = remote.post("/api/auth/" + route, json=body)
            assert response.status_code == 200
            flags = response.headers["set-cookie"].lower()
            assert all(f in flags for f in ("secure", "httponly", "samesite=lax"))
            assert remote.get("/api/media").status_code == 200


def test_named_viewers_have_independent_read_only_access(services, client, lib):
    assert client.post("/api/settings/lan-security", json={"pin": "fixture-network-passphrase"}).status_code == 200
    first = client.post("/api/settings/viewers", json={"name": "First viewer"}).json()
    second = client.post("/api/settings/viewers", json={"name": "Second viewer"}).json()
    listed = client.get("/api/settings/viewers").json()["items"]
    assert {entry["name"] for entry in listed} == {"First viewer", "Second viewer"}
    assert all("access_hash" not in entry and "code" not in entry for entry in listed)
    assert first["code"] != second["code"]

    media_id = lib.media()
    deleted_id = lib.media()
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (deleted_id,))
    app = create_app(services=services)
    headers = {"X-LFS-Request": "1"}
    with (
        TestClient(app, base_url="https://testserver", client=("192.0.2.10", 50000), headers=headers) as viewer,
        TestClient(app, base_url="https://testserver", client=("192.0.2.11", 50000), headers=headers) as other,
    ):
        assert viewer.get("/api/auth/status").json()["viewer_enabled"]
        assert viewer.post("/api/auth/viewer", json={"pin": "invalid-fixture-code"}).status_code == 401
        for remote, invite in ((viewer, first), (other, second)):
            signed_in = remote.post("/api/auth/viewer", json={"pin": invite["code"]})
            assert signed_in.status_code == 200
            assert signed_in.headers["cache-control"] == "no-store"
            assert "httponly" in signed_in.headers["set-cookie"].lower()
        status = viewer.get("/api/auth/status").json()
        assert status["role"] == "guest" and status["viewer_name"] == "First viewer"
        assert viewer.get("/api/media").status_code == 200
        assert viewer.get("/api/albums").status_code == 200
        assert viewer.get(f"/api/media/{media_id}").status_code == 200
        assert viewer.get(f"/api/media/{deleted_id}").status_code == 404
        assert viewer.get("/api/media?deleted=true").status_code == 403
        assert viewer.get("/api/settings").status_code == 403
        assert viewer.post("/api/settings/viewers", json={"name": "Not allowed"}).status_code == 403
        assert viewer.delete(f"/api/media/{media_id}").status_code == 403
        assert viewer.delete(f"/api/settings/viewers/{second['id']}").status_code == 403

        assert client.delete(f"/api/settings/viewers/{first['id']}").status_code == 204
        assert viewer.get("/api/media").status_code == 401
        assert viewer.post("/api/auth/viewer", json={"pin": first["code"]}).status_code == 401
        assert other.get("/api/media").status_code == 200
        assert client.get(f"/api/media/{media_id}").status_code == 200


def test_private_cache_policy_for_cold_warm_and_range_responses(services, client, lib):
    from pathlib import Path

    from PIL import Image

    media_id = lib.media()
    path = Path(services.db.one("SELECT path FROM media WHERE id=?", (media_id,))["path"])
    Image.new("RGB", (80, 80), "green").save(path)
    thumbnail = f"/api/media/{media_id}/thumbnail"
    for _ in range(2):
        response = client.get(thumbnail)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-cache"
    response = client.get(thumbnail, headers={"If-None-Match": response.headers["etag"]})
    assert response.status_code == 304
    assert response.headers["cache-control"] == "private, no-cache"

    archive = export_backup(services.db, services.config.data_dir)
    response = client.get("/api/backup/files/" + archive["name"], headers={"Range": "bytes=0-9"})
    assert response.status_code == 206
    assert response.headers["cache-control"] == "private, no-store"


def test_crash_logging_excludes_queries_identifiers_and_raw_error_metadata(client, caplog):
    response = client.post("/api/client-error", json={
        "page": "#/people/847291?q=private-fixture",
        "message": "private-fixture",
        "stack": "private-fixture",
        "agent": "private-fixture",
    })
    assert response.status_code == 200
    assert "page=/people/:id" in caplog.text
    assert "private-fixture" not in caplog.text
    assert "847291" not in caplog.text
    assert client.post("/api/client-error", json=["bad body"]).status_code == 200


def test_sign_out_revokes_only_one_session_and_inactive_sessions_expire(client, services, monkeypatch):
    from backend.routers import auth

    now = 100_000
    monkeypatch.setattr(auth.time, "time", lambda: now)
    assert client.post("/api/settings/lan-security", json={"pin": "fixture-network-passphrase"}).status_code == 200
    app = create_app(services=services)
    address = ("192.0.2.10", 50000)
    headers = {"X-LFS-Request": "1"}
    with (TestClient(app, base_url="https://testserver", client=address, headers=headers) as first,
          TestClient(app, base_url="https://testserver", client=address, headers=headers) as second):
        for session in (first, second):
            assert session.post("/api/auth/unlock", json={"pin": "fixture-network-passphrase"}).status_code == 200
        revoked_cookie = first.cookies[auth.COOKIE_NAME]
        assert first.post("/api/auth/logout").status_code == 200
        assert first.get("/api/media", headers={"Cookie": f"{auth.COOKIE_NAME}={revoked_cookie}"}).status_code == 401
        assert second.get("/api/media").status_code == 200
        now += auth.SESSION_IDLE + 1
        assert second.get("/api/media").status_code == 401


def test_legacy_pin_and_persistent_attempt_window(client, services, monkeypatch):
    import hashlib

    from backend.routers import auth

    assert client.post("/api/settings/lan-security", json={"pin": "847291"}).status_code == 400
    salt = "fixture-salt"
    legacy = hashlib.pbkdf2_hmac("sha256", b"847291", salt.encode(), 120_000).hex()
    _set_kv(services.db, "lan_pin_hash", f"{salt}${legacy}")
    now = 100_000
    monkeypatch.setattr(auth.time, "time", lambda: now)
    address = ("192.0.2.10", 50000)
    headers = {"X-LFS-Request": "1"}
    with TestClient(create_app(services=services), base_url="https://testserver", client=address, headers=headers) as remote:
        for _ in range(6):
            assert remote.post("/api/auth/unlock", json={"pin": "incorrect"}).status_code == 401
    with TestClient(create_app(services=services), base_url="https://testserver", client=address, headers=headers) as remote:
        assert remote.post("/api/auth/unlock", json={"pin": "847291"}).status_code == 429
        now += auth.ATTEMPT_WINDOW + 1
        assert remote.post("/api/auth/unlock", json={"pin": "847291"}).status_code == 200
        assert services.db.one("SELECT count(*) AS n FROM lan_attempts")["n"] == 0


def test_backup_jobs_with_different_options_are_not_deduplicated(services, client):
    def enqueue(thumbnails):
        response = client.post("/api/backup/export", json={"include_thumbnails": thumbnails})
        assert response.status_code == 200
        return response.json()["id"]

    simple = enqueue(False)
    with_thumbnails = enqueue(True)
    assert simple != with_thumbnails
    assert enqueue(False) == simple
    assert enqueue(True) == with_thumbnails
    assert export_backup(services.db, services.config.data_dir)["name"] != export_backup(
        services.db, services.config.data_dir
    )["name"]
