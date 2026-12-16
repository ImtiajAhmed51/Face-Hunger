def test_rename_rejects_blank_album_name(client):
    album = client.post("/api/albums", json={"name": "Fixture"}).json()
    url = f"/api/albums/{album['album_id']}"
    assert client.patch(url, json={"name": "   "}).status_code == 400
    assert client.get(url).json()["name"] == "Fixture"
    assert client.patch(url, json={"name": "  New name  "}).status_code == 200
    assert client.get(url).json()["name"] == "New name"


def test_dataset_query_validates_numeric_boundaries(client):
    for name, low, high, invalid in (
        ("min_quality", 0, 1, (-0.1, 1.1)),
        ("min_face_px", 0, 1000, (-1, 1001)),
        ("min_per_person", 1, 10000, (0, 10001)),
        ("max_per_person", 0, 1_000_000, (-1, 1_000_001)),
    ):
        for value in (low, high):
            assert client.get("/api/face-dataset", params={name: value}).status_code == 200
        for value in invalid:
            response = client.get("/api/face-dataset", params={name: value})
            assert response.status_code == 422
            assert response.json()["detail"][0]["loc"] == ["query", name]


def test_exclusion_reports_stale_references_and_is_idempotent(client, lib):
    person_id = lib.person("Fixture")
    media_id = lib.media()
    assert client.post("/api/exclusions", json={"person_id": 999, "media_id": media_id}).status_code == 404
    assert client.post("/api/exclusions", json={"person_id": person_id, "media_id": 999}).status_code == 404
    body = {"person_id": person_id, "media_id": media_id}
    for _ in range(2):
        assert client.post("/api/exclusions", json=body).status_code == 200
    assert len(client.get("/api/exclusions").json()["items"]) == 1
    assert client.request("DELETE", "/api/exclusions", json=body).status_code == 200


def test_favorite_counts_only_changed_rows_and_audits_only_real_ids(client, services, lib):
    import json

    media_id = lib.media()
    body = {"media_ids": [999, media_id, media_id], "favorite": True}
    result = client.post("/api/favorites", json=body).json()
    assert result["changed"] == 1
    assert result["skipped_ids"] == [999]
    entry = services.db.one("SELECT undo,item_count FROM audit_log WHERE id=?", (result["audit_id"],))
    assert entry["item_count"] == 1
    assert json.loads(entry["undo"])["media_ids"] == [media_id]
    assert client.post("/api/favorites", json=body).json()["changed"] == 0
    assert client.post(f"/api/audit/{result['audit_id']}/undo").status_code == 200
    assert services.db.one("SELECT media_id FROM favorites") is None


def test_merge_history_distinguishes_empty_from_missing(client, lib):
    person_id = lib.person("Fixture")
    response = client.get(f"/api/people/{person_id}/merges")
    assert response.status_code == 200
    assert response.json()["items"] == []
    assert client.get("/api/people/999/merges").status_code == 404
