"""Database open and migrations: fresh database, re-open, upgrading an older database, backups.

The opt-in test opens a *copy* of a Phase A backup to prove the
current code opens real data without changing it. The original is never opened.
"""
import os
import shutil
import sqlite3

import pytest

from backend import migrations
from backend.db import DEFAULTS, Database

PHASE_A_BACKUP = os.environ.get("FH_PHASE_A_BACKUP")


def _tables(path):
    with sqlite3.connect(path) as conn:
        return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _versions(path):
    with sqlite3.connect(path) as conn:
        return sorted(r[0] for r in conn.execute("SELECT version FROM schema_migrations"))


def test_fresh_database_has_every_migration_and_default(tmp_path):
    path = tmp_path / "index.sqlite"
    db = Database(path)
    assert _versions(path) == [m[0] for m in migrations.MIGRATIONS]
    assert {"faces", "people", "media", "face_confidence", "face_signal", "audit_log", "jobs"} <= _tables(path)
    settings = {r["key"] for r in db.all("SELECT key FROM settings")}
    assert set(DEFAULTS) <= settings
    with sqlite3.connect(path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == migrations.LATEST
    assert not (tmp_path / "backups").exists()            # nothing to back up on a new database


def test_reopening_changes_nothing_and_makes_no_backup(tmp_path):
    path = tmp_path / "index.sqlite"
    Database(path)
    with sqlite3.connect(path) as conn:
        conn.execute("INSERT INTO people(name) VALUES ('Anna')")
    again = Database(path)
    assert again.applied_migrations == []
    assert not (tmp_path / "backups").exists()
    assert again.one("SELECT name FROM people")["name"] == "Anna"


def test_user_settings_survive_reopen(tmp_path):
    path = tmp_path / "index.sqlite"
    db = Database(path)
    with db.connect() as conn:
        conn.execute("UPDATE settings SET value='0.7' WHERE key='review_confidence_threshold'")
    assert Database(path).one("SELECT value FROM settings WHERE key='review_confidence_threshold'")["value"] == "0.7"


def test_older_database_is_backed_up_then_upgraded_without_losing_rows(tmp_path):
    path = tmp_path / "index.sqlite"
    db = Database(path)
    with db.connect() as conn:
        conn.execute("INSERT INTO libraries(id,path,name) VALUES (1,'/x','X')")
        conn.execute("INSERT INTO media(id,library_id,path,name,kind,size,mtime_ns) VALUES (1,1,'/x/a.jpg','a.jpg','photo',1,1)")
        conn.execute("INSERT INTO people(id,name) VALUES (1,'Anna')")
        conn.execute("INSERT INTO faces(media_id,person_id,bbox,detection,embedding_offset,embedding_sha,review_state,manual) "
                     "VALUES (1,1,'[0,0,1,1]',0.9,0,'x','confirmed',1)")
    # Pretend the last three migrations never ran (an older install).
    newest = [m[0] for m in migrations.MIGRATIONS[-3:]]
    with sqlite3.connect(path) as conn:
        conn.execute(f"DELETE FROM schema_migrations WHERE version IN ({','.join('?' * len(newest))})", newest)
    upgraded = Database(path)
    assert upgraded.applied_migrations == [m[1] for m in migrations.MIGRATIONS[-3:]]
    assert _versions(path) == [m[0] for m in migrations.MIGRATIONS]
    backups = list((tmp_path / "backups").glob("index-pre-v*.sqlite"))
    assert len(backups) == 1                                # a copy was taken first
    with sqlite3.connect(backups[0]) as conn:              # and it holds the data as it was
        assert conn.execute("SELECT review_state, manual FROM faces").fetchone() == ("confirmed", 1)
    assert upgraded.one("SELECT review_state, manual FROM faces")["manual"] == 1


def test_every_migration_can_run_twice(tmp_path):
    """Migrations must be idempotent: a crash between DDL and version bump cannot wedge startup."""
    path = tmp_path / "index.sqlite"
    Database(path)
    with sqlite3.connect(path) as conn:
        for _, _, fn in migrations.MIGRATIONS:
            fn(conn)
        conn.commit()


def test_opening_does_not_relabel_a_running_scan_of_another_process(tmp_path):
    import fcntl
    path = tmp_path / "index.sqlite"
    db = Database(path)
    with db.connect() as conn:
        conn.execute("INSERT INTO jobs(kind,status) VALUES ('index','running')")
    lock = tmp_path / ".worker.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)                      # "another process is scanning"
        Database(path)
        assert db.one("SELECT status FROM jobs")["status"] == "running"
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
    Database(path)                                          # nobody scanning: it was interrupted
    assert db.one("SELECT status FROM jobs")["status"] == "interrupted"


@pytest.mark.skipif(not PHASE_A_BACKUP, reason="set FH_PHASE_A_BACKUP to opt in")
def test_real_library_copy_opens_without_changes(tmp_path):
    copy = tmp_path / "index.sqlite"
    shutil.copy2(PHASE_A_BACKUP, copy)
    with sqlite3.connect(copy) as conn:
        before = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                  for t in ("media", "faces", "people", "audit_log", "separate_people", "face_match_feedback")}
        states = conn.execute("SELECT review_state, manual, COUNT(*) FROM faces GROUP BY 1,2").fetchall()
    db = Database(copy)
    # The Phase A backup is v18: opening it may only add the v19 table (and back up first).
    assert db.applied_migrations in ([], ["assistant_dismissals"])
    if db.applied_migrations:
        assert list((tmp_path / "backups").glob("index-pre-v19-*.sqlite"))
    with sqlite3.connect(copy) as conn:
        after = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in before}
        assert conn.execute("SELECT review_state, manual, COUNT(*) FROM faces GROUP BY 1,2").fetchall() == states
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert after == before


def _schema(path):
    with sqlite3.connect(path) as conn:
        return sorted(r for r in conn.execute("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"))


def test_v19_adds_only_the_dismissals_table_and_down_restores_v18_exactly(tmp_path):
    path = tmp_path / "index.sqlite"
    db = Database(path)
    with db.connect() as conn:
        conn.execute("INSERT INTO people(name) VALUES ('Anna')")
        conn.execute("INSERT INTO assistant_dismissals(kind, item_id) VALUES ('naming_skip', 1)")
    after = _schema(path)
    with sqlite3.connect(path) as conn:
        migrations.down_19(conn)
        conn.commit()
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 18
        assert conn.execute("SELECT name FROM people").fetchone()[0] == "Anna"     # nothing else touched
    v18 = _schema(path)
    assert {n for _, n, _ in after} - {n for _, n, _ in v18} == {"assistant_dismissals"}
    assert [x for x in after if x[1] != "assistant_dismissals"] == v18
    again = Database(path)                                   # up again: v19 is re-applied cleanly
    assert again.applied_migrations == ["assistant_dismissals"]
    assert _schema(path) == after


def test_v19_rejects_unknown_kinds(tmp_path):
    db = Database(tmp_path / "index.sqlite")
    with pytest.raises(sqlite3.IntegrityError):
        with db.connect() as conn:
            conn.execute("INSERT INTO assistant_dismissals(kind, item_id) VALUES ('other', 1)")


def test_bootstrap_indexes_wait_for_legacy_face_quality(tmp_path):
    from backend.db import SCHEMA

    path = tmp_path / "index.sqlite"
    with sqlite3.connect(path) as conn:
        conn.executescript(SCHEMA.replace(" quality REAL NOT NULL DEFAULT 0.5,\n", ""))
        conn.execute("INSERT INTO people(name) VALUES ('Fixture person')")

    db = Database(path)
    assert db.one("SELECT name FROM people")["name"] == "Fixture person"
    assert "quality" in {row["name"] for row in db.all("PRAGMA table_info(faces)")}
    backup, = (tmp_path / "backups").glob("index-pre-v*.sqlite")
    with sqlite3.connect(backup) as conn:
        assert "quality" not in {row[1] for row in conn.execute("PRAGMA table_info(faces)")}
        assert conn.execute("SELECT name FROM people").fetchone() == ("Fixture person",)
    assert "schema_migrations" not in _tables(backup)
