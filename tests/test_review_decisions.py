"""Review decisions: yes / no / reset, group decisions, the review queue, and undo."""


def _setup(lib):
    anna = lib.person("Anna")
    faces = lib.faces_of("anna", anna, 4)
    lib.refresh([anna])
    return anna, faces


def test_yes_confirms_as_human_and_undo_restores(lib, client):
    anna, faces = _setup(lib)
    before = lib.state()
    response = client.post("/api/faces/review", json={"face_ids": faces[:2], "decision": "yes"})
    assert response.status_code == 200, response.text
    audit_id = response.json()["audit_id"]
    after = lib.state()
    for fid in faces[:2]:
        assert after[fid] == (anna, "confirmed", 1)      # human confirmation: manual=1
    for fid in faces[2:]:
        assert after[fid] == before[fid]                 # untouched
    assert client.post(f"/api/audit/{audit_id}/undo").status_code == 200
    assert lib.state() == before


def test_no_rejects_keeps_person_link_and_undo_restores(lib, client):
    anna, faces = _setup(lib)
    before = lib.state()
    response = client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "no"})
    assert response.status_code == 200, response.text
    assert lib.state()[faces[0]][1] == "rejected"
    client.post(f"/api/audit/{response.json()['audit_id']}/undo")
    assert lib.state() == before


def test_repeated_decision_is_a_no_op(lib, client):
    anna, faces = _setup(lib)
    client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "yes"})
    again = client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "yes"}).json()
    assert again.get("already") is True


def test_deleted_face_cannot_be_reviewed(lib, client, services):
    anna, faces = _setup(lib)
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET deleted_at=CURRENT_TIMESTAMP WHERE id=?", (faces[0],))
    assert client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "yes"}).status_code == 409


def test_review_requires_csrf_header(lib, client):
    anna, faces = _setup(lib)
    response = client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "yes"},
                           headers={"X-LFS-Request": ""})
    assert response.status_code == 403


def test_review_queue_one_face_per_person_per_media(lib, client):
    anna = lib.person("Anna")
    video = lib.media("video")
    for t in range(5):                                    # one person, five frames of one video
        lib.face(video, lib.vector("anna"), anna, track_id=1, timestamp=float(t))
    lib.faces_of("anna", anna, 2)                         # and two photos
    lib.refresh([anna])
    items = client.get("/api/review", params={"limit": 50}).json()["items"]
    assert len(items) == 3                                # the video counts once


def test_review_decision_requests_confidence_refresh(lib, client, services):
    anna, faces = _setup(lib)
    services.confidence_requests.clear()
    client.post("/api/faces/review", json={"face_ids": [faces[0]], "decision": "yes"})
    assert services.confidence_requests, "a decision must schedule a confidence refresh"
