from backend.routers.auth import _set_kv


def test_clear_ai_index_schedules_regrouping_after_face_ids_restart(client, lib, services):
    lib.face(lib.media(), lib.vector("old fixture"))
    _set_kv(services.db, "people_watermark", "100")
    response = client.post("/api/maintenance", json={"action": "index", "confirm": "CLEAR AI INDEX"})
    assert response.status_code == 200
    assert services.db.one("SELECT value FROM settings WHERE key='people_watermark'") is None
    lib.store = services.store
    assert lib.face(lib.media(), lib.vector("new fixture")) == 1
    services.schedule_people()
    assert services.db.one("SELECT status FROM jobs WHERE kind='find_people'")["status"] == "queued"
