import json

import pytest


@pytest.mark.parametrize("entries", [1, 50, 100])
def test_history_batches_face_and_person_metadata(services, lib, monkeypatch, entries):
    media = lib.media()
    person = lib.person("Fixture person")
    face = lib.face(media, lib.vector("fixture"), person)
    lib.refresh()
    with services.db.connect() as conn:
        conn.execute("UPDATE faces SET thumbnail='fixture.jpg' WHERE id=?", (face,))
        conn.executemany("INSERT INTO audit_log(action,summary,undo,item_count) VALUES ('faces.move','Fixture',?,1)",
                         [(json.dumps({"faces": [face], "media_ids": [media]}),)] * entries)
    queries = []
    original = services.db.all

    def count(sql, params=()):
        queries.append(sql)
        return original(sql, params)

    monkeypatch.setattr(services.db, "all", count)
    history = services.library.audit(limit=entries)
    assert len(queries) == 3
    assert len(history) == entries
    for row in history:
        assert "undo" not in row
        assert row["preview"]["faces"] == [face]
        assert row["preview"]["media"] == [media]
        assert row["preview"]["people"][0]["name"] == "Fixture person"


def test_history_pagination_covers_all_entries_without_gaps(services, lib):
    media = lib.media()
    person = lib.person("Fixture person")
    face = lib.face(media, lib.vector("fixture"), person)
    lib.refresh()
    with services.db.connect() as conn:
        conn.executemany(
            "INSERT INTO audit_log(action,summary,undo,item_count) VALUES ('faces.move',?,?,1)",
            [(f"Entry {i}", json.dumps({"faces": [face], "media_ids": [media]})) for i in range(25)],
        )
    total = services.library.audit_count()
    assert total == 25
    seen: list[int] = []
    for offset in range(0, total, 10):
        page_items = services.library.audit(limit=10, offset=offset)
        seen.extend(item["id"] for item in page_items)
    assert len(seen) == total
    assert len(set(seen)) == total
    assert seen == sorted(seen, reverse=True)
