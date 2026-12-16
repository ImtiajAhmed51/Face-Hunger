def test_saved_search_remove_cannot_delete_smart_collection_with_same_name(client):
    body = {"name": "Fixture", "query": {"kind": "photo"}}
    saved = client.post("/api/search/saved", json=body).json()
    collection = client.post("/api/collections", json=body).json()
    entries = client.get("/api/search/saved").json()["items"]
    assert {row["id"]: row["is_collection"] for row in entries} == {saved["id"]: False, collection["id"]: True}
    assert client.delete(f"/api/search/saved/{collection['id']}").status_code == 409
    assert client.delete(f"/api/search/saved/{saved['id']}").status_code == 200
    assert [row["id"] for row in client.get("/api/collections").json()["items"]] == [collection["id"]]
