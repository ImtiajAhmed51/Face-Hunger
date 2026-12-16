"""Cleanup page, one tab at a time: each tab has its own read-only endpoint, the quick summary never runs
the slow face comparison or folder scans, and the original all-in-one /api/cleanup is unchanged."""
import sqlite3

import pytest

from backend.routers import cleanup as cleanup_router


@pytest.fixture
def media(lib, services):
    ok, failed, missing = lib.media(), lib.media(), lib.media()
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET status='failed' WHERE id=?", (failed,))
        conn.execute("UPDATE media SET missing=1 WHERE id=?", (missing,))
    return {"ok": ok, "failed": failed, "missing": missing}


def _fingerprint(services):
    with sqlite3.connect(services.db.path) as conn:
        return {t: conn.execute(f"SELECT * FROM {t} ORDER BY 1").fetchall() for t in ("faces", "people", "media", "audit_log")}


def test_summary_is_quick_counts_only(media, client, monkeypatch):
    def slow(*_a, **_k):
        raise AssertionError("the summary must not run the slow scans")
    monkeypatch.setattr(cleanup_router, "_possible_people", slow)
    monkeypatch.setattr(cleanup_router, "_list_soft_originals", slow)
    monkeypatch.setattr(cleanup_router, "_list_converted_backups", slow)
    s = client.get("/api/cleanup/summary").json()
    assert s["failed"] == 1 and s["missing"] == 1
    assert {"low_confidence", "unreviewed", "deleted_faces"} <= set(s)


def test_failed_and_missing_lists(media, client):
    failed = client.get("/api/cleanup/files", params={"kind": "failed"}).json()["items"]
    missing = client.get("/api/cleanup/files", params={"kind": "missing"}).json()["items"]
    assert [m["id"] for m in failed] == [media["failed"]]
    assert [m["id"] for m in missing] == [media["missing"]]
    assert client.get("/api/cleanup/files", params={"kind": "other"}).status_code == 422


def test_each_tab_returns_what_the_all_in_one_endpoint_returns(media, client):
    everything = client.get("/api/cleanup").json()
    assert client.get("/api/cleanup/files", params={"kind": "failed"}).json()["items"] == everything["failed_media"]
    assert client.get("/api/cleanup/files", params={"kind": "missing"}).json()["items"] == everything["missing_media"]
    people = client.get("/api/cleanup/people").json()
    assert people["items"] == everything["possible_people"] and people["diagnostics"] == everything["duplicate_diagnostics"]
    assert client.get("/api/cleanup/originals").json()["items"] == everything["soft_originals"]
    assert client.get("/api/cleanup/converted").json()["items"] == everything["converted_backups"]


def test_all_in_one_endpoint_keeps_its_shape(media, client):
    everything = client.get("/api/cleanup").json()
    assert {"duplicates", "low_confidence", "unreviewed", "failed", "missing", "deleted_faces", "soft_originals",
            "converted_backups", "possible_people", "duplicate_diagnostics", "failed_media", "missing_media",
            "embedding_errors"} <= set(everything)
    assert everything["duplicates"] == len(everything["possible_people"])


def test_tabs_never_change_anything(media, client, services):
    before = _fingerprint(services)
    for path in ("/api/cleanup/summary", "/api/cleanup/people", "/api/cleanup/originals", "/api/cleanup/converted", "/api/cleanup"):
        assert client.get(path).status_code == 200
    client.get("/api/cleanup/files", params={"kind": "failed"})
    assert _fingerprint(services) == before
