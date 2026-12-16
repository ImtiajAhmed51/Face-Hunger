import pytest


@pytest.mark.parametrize("kind", [None, "photo"])
def test_gallery_date_pages_use_index_without_changing_order(services, lib, kind):
    lib.media("photo", "2024-09-01")
    lib.media("video", "2024-09-01")
    lib.media("photo", None)
    lib.media("photo", "2030-01-01")
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET indexed_at='2025-01-01' WHERE id=3")
        conn.execute("UPDATE media SET deleted_at='2031-01-01' WHERE id=4")
    clause = " AND kind=?" if kind else ""
    params = (kind,) if kind else ()
    sql = ("SELECT id FROM media WHERE deleted_at IS NULL" + clause
           + " ORDER BY COALESCE(captured_at, indexed_at) DESC, id DESC LIMIT 2 OFFSET 1")
    plan = services.db.all("EXPLAIN QUERY PLAN " + sql, params)
    assert any("media_gallery_" in row["detail"] for row in plan)
    assert all("TEMP B-TREE" not in row["detail"] for row in plan)
    assert [row["id"] for row in services.db.all(sql, params)] == ([1] if kind else [2, 1])
