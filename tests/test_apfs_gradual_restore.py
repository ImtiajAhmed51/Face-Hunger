import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from backend import duplicates as dup_mod
from backend.config import Config
from backend.netlib import relative_identity
from backend.services.container import Services


class ApfsGradualRestoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="fh-apfs-test-")
        self.tmp_path = Path(self._tmp.name).resolve()
        self.lib_root = self.tmp_path / "library"
        self.lib_root.mkdir()
        config = Config(
            data_dir=self.tmp_path / "data",
            model_dir=self.tmp_path / "models",
            watch=False,
        )
        config.allow_root(self.lib_root)
        self.services = Services(config, engine=SimpleNamespace())
        self.worker = self.services.worker
        with self.services.db.connect() as conn:
            conn.execute(
                "INSERT INTO libraries(id, path, name) VALUES (1, ?, 'SSD')",
                (str(self.lib_root),),
            )
            self.library = dict(
                conn.execute("SELECT * FROM libraries WHERE id=1").fetchone()
            )
        self.settings = self.services.libraries.options(self.library)

    def tearDown(self):
        self.services.close()
        self._tmp.cleanup()

    def _seed_media_with_person(self, rel: str, payload: bytes, *, kind: str = "photo", missing: int = 0):
        file_path = self.lib_root / rel
        file_path.parent.mkdir(parents=True, exist_ok=True)
        file_path.write_bytes(payload)
        stat_info = file_path.stat()
        digest = dup_mod.content_hash(file_path)
        rel_path, rel_key = relative_identity(str(self.lib_root), str(file_path))

        vec = np.ones(512, dtype=np.float32)
        vec /= np.linalg.norm(vec)
        offset, sha = self.services.store.append(vec)

        with self.services.db.connect() as conn:
            person_id = conn.execute("INSERT INTO people(name) VALUES ('Anik')").lastrowid
            media_id = conn.execute(
                "INSERT INTO media(library_id, path, name, rel_path, rel_key, kind, size, mtime_ns, content_hash, status, missing, missing_checks, indexed_at) "
                "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', ?, ?, CURRENT_TIMESTAMP)",
                (
                    str(file_path),
                    file_path.name,
                    rel_path,
                    rel_key,
                    kind,
                    stat_info.st_size,
                    stat_info.st_mtime_ns,
                    digest,
                    missing,
                    2 if missing else 0,
                ),
            ).lastrowid
            conn.execute(
                "INSERT INTO faces(media_id, person_id, bbox, detection, embedding_offset, embedding_sha, review_state) "
                "VALUES (?, ?, ?, 0.99, ?, ?, 'confirmed')",
                (media_id, person_id, json.dumps([0, 0, 50, 50]), offset, sha),
            )
            self.services.cluster.refresh(conn, [person_id])
        return file_path, media_id, person_id, stat_info.st_mtime_ns

    def test_same_path_mtime_shift_identical_bytes_skips_reindexing(self):
        file_path, media_id, _, orig_mtime = self._seed_media_with_person("2025/photo.jpg", b"apfs-photo-bytes")
        new_mtime = orig_mtime + 10_000_000_000
        os.utime(file_path, ns=(new_mtime, new_mtime))

        def fail_stage(*_args, **_kwargs):
            raise AssertionError("_stage should NOT be called for unchanged content with shifted mtime_ns")

        self.worker._stage = fail_stage
        outcome, faces = self.worker._index_file(
            self.library, self.lib_root, file_path, "photo", self.settings, force=False, retry_failed=False
        )
        self.assertEqual((outcome, faces), ("skipped", 0))
        row = self.services.db.one("SELECT mtime_ns, missing FROM media WHERE id=?", (media_id,))
        self.assertEqual(row["mtime_ns"], new_mtime)
        self.assertEqual(row["missing"], 0)

    def test_gradual_restore_same_path_mtime_shift_refreshes_person_count(self):
        file_path, media_id, person_id, orig_mtime = self._seed_media_with_person(
            "2025/video.mp4", b"apfs-video-bytes", kind="video", missing=1
        )
        # While missing=1, person's visible face_count is 0.
        self.assertEqual(self.services.db.one("SELECT face_count FROM people WHERE id=?", (person_id,))["face_count"], 0)

        new_mtime = orig_mtime + 5_000_000_000
        os.utime(file_path, ns=(new_mtime, new_mtime))

        def fail_stage(*_args, **_kwargs):
            raise AssertionError("_stage should NOT be called when restored file matches content_hash")

        self.worker._stage = fail_stage
        outcome, faces = self.worker._index_file(
            self.library, self.lib_root, file_path, "video", self.settings, force=False, retry_failed=False
        )
        self.assertEqual((outcome, faces), ("skipped", 0))
        media_row = self.services.db.one("SELECT mtime_ns, missing, missing_checks FROM media WHERE id=?", (media_id,))
        self.assertEqual(media_row["mtime_ns"], new_mtime)
        self.assertEqual(media_row["missing"], 0)
        self.assertEqual(media_row["missing_checks"], 0)
        self.assertEqual(self.services.db.one("SELECT face_count FROM people WHERE id=?", (person_id,))["face_count"], 1)

    def test_same_size_different_bytes_still_reindexes(self):
        file_path, _, _, orig_mtime = self._seed_media_with_person("2025/edited.jpg", b"original-123456")
        file_path.write_bytes(b"modified-123456")  # exact same size, different bytes
        os.utime(file_path, ns=(orig_mtime + 1_000_000_000, orig_mtime + 1_000_000_000))

        stage_called = False

        def fake_stage(path, kind, settings, staged):
            nonlocal stage_called
            stage_called = True
            return {"width": 10, "height": 10}, None, {}

        self.worker._stage = fake_stage
        self.worker._publish = lambda *args, **kwargs: ("indexed", 0)
        outcome, _ = self.worker._index_file(
            self.library, self.lib_root, file_path, "photo", self.settings, force=False, retry_failed=False
        )
        self.assertTrue(stage_called)
        self.assertEqual(outcome, "indexed")

    def test_adopt_moved_from_missing_refreshes_person_count(self):
        old_path, media_id, person_id, _ = self._seed_media_with_person(
            "old/photo.jpg", b"moved-apfs-photo", missing=1
        )
        self.assertEqual(self.services.db.one("SELECT face_count FROM people WHERE id=?", (person_id,))["face_count"], 0)

        new_path = self.lib_root / "new" / "photo.jpg"
        new_path.parent.mkdir(parents=True, exist_ok=True)
        old_path.rename(new_path)

        def fail_stage(*_args, **_kwargs):
            raise AssertionError("_stage should NOT be called for moved file adopted by SHA-256")

        self.worker._stage = fail_stage
        outcome, _ = self.worker._index_file(
            self.library, self.lib_root, new_path, "photo", self.settings, force=False, retry_failed=False
        )
        self.assertEqual(outcome, "skipped")
        row = self.services.db.one("SELECT path, missing FROM media WHERE id=?", (media_id,))
        self.assertEqual(row["path"], str(new_path))
        self.assertEqual(row["missing"], 0)
        self.assertEqual(self.services.db.one("SELECT face_count FROM people WHERE id=?", (person_id,))["face_count"], 1)


if __name__ == "__main__":
    unittest.main()
