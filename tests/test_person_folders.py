from pathlib import Path

from PIL import Image


def test_move_original_preserves_faces_and_includes_shared_and_skips_collisions(client, services, lib):
    services.config.allow_root(lib.root)
    person = lib.person("Alex")
    other = lib.person("Sam")
    files = []
    for i in range(4):
        mid = lib.media("video" if i == 3 else "photo")
        path = Path(lib.db.one("SELECT path FROM media WHERE id=?", (mid,))["path"])
        if i == 3:
            path.write_bytes(b"video fixture")
        else:
            Image.new("RGB", (8, 8)).save(path)
        with lib.db.connect() as conn:
            conn.execute("UPDATE media SET size=?,mtime_ns=? WHERE id=?", (path.stat().st_size,path.stat().st_mtime_ns,mid))
        lib.face(mid, lib.vector("Alex"), person)
        files.append((mid,path))
        if i >= 2:
            lib.face(mid, lib.vector("Alex"), person)
            lib.face(mid, lib.vector("Sam"), other)
    group, shared = client.get("/api/person-folders").json()["items"]
    assert shared["photos"] == shared["videos"] == 1
    assert group["photos"] == 3 and group["videos"] == 1
    dest = Path(group["destination"])
    dest.mkdir(parents=True)
    collision = dest / files[1][1].name
    collision.write_bytes(b"preserve")
    body = {k: group[k] for k in ("person_id","library_id","token")}
    result = client.post("/api/person-folders/move", json=body)
    assert result.status_code == 200, result.text
    assert result.json()["moved"] == 3 and len(result.json()["failed"]) == 1
    mid, old = files[0]
    assert not old.exists() and (dest / old.name).is_file()
    assert lib.db.one("SELECT path FROM media WHERE id=?", (mid,))["path"] == str(dest / old.name)
    assert lib.db.one("SELECT person_id FROM faces WHERE media_id=?", (mid,))["person_id"] == person
    assert collision.read_bytes() == b"preserve" 
    for mid, old in files[2:]:
        assert not old.exists() and (dest / old.name).is_file()
        detail = client.get(f"/api/media/{mid}").json()
        assert {face["person_id"] for face in detail["faces"]} == {person, other}
        assert client.get(f"/api/media/{mid}/file").status_code == 200
    assert client.post("/api/person-folders/move", json=body).status_code == 409
    remaining = client.get("/api/person-folders").json()["items"]
    assert all(g["person_id"] != other for g in remaining)
    outdated = {k: shared[k] for k in ("person_id", "library_id", "token")}
    assert client.post("/api/person-folders/move", json=outdated).status_code == 409
    assert all((dest / old.name).is_file() for _, old in files[2:])
    history, = client.get("/api/person-folders/history").json()["items"]
    assert history["count"] == 3
    old_path = files[0][1]
    old_path.write_bytes(b"keep existing")
    undone = client.post("/api/person-folders/undo", json={"token": history["token"]}).json()
    assert undone["restored"] == 2 and len(undone["failed"]) == 1
    assert old_path.read_bytes() == b"keep existing"
    for mid, old in files[2:]:
        assert old.exists()
        assert lib.db.one("SELECT path FROM media WHERE id=?", (mid,))["path"] == str(old)


def test_batch_undo_across_folders(client, services, lib):
    services.config.allow_root(lib.root)
    originals = []
    for name in ("Anik", "Lia"):
        mid = lib.media()
        path = Path(lib.db.one("SELECT path FROM media WHERE id=?", (mid,))["path"])
        path.write_bytes(name.encode())
        originals.append(path)
        with lib.db.connect() as conn:
            conn.execute("UPDATE media SET size=?,mtime_ns=? WHERE id=?", (path.stat().st_size,path.stat().st_mtime_ns,mid))
        lib.face(mid, lib.vector(name), lib.person(name))
    for g in client.get("/api/person-folders").json()["items"]:
        assert client.post("/api/person-folders/move", json=g).json()["moved"] == 1
    tokens = [g["token"] for g in client.get("/api/person-folders/history").json()["items"]]
    url = "/api/person-folders/undo-batch"
    assert client.post(url, json={"tokens": tokens + ["stale"]}).status_code == 409
    assert all(not p.exists() for p in originals)
    assert client.post(url, json={"tokens": tokens}).json() == {"restored": 2, "failed": []}
    assert [p.read_text() for p in originals] == ["Anik", "Lia"]
    assert client.get("/api/person-folders/history").json()["items"] == []
