"""Disposable synthetic pixels/labels; these do not measure recognition accuracy."""

import csv
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

from backend.config import Config
from backend.db import Database
from backend.services.face_dataset import aligned_crop, connect, create_snapshot, folder_name, run_dataset

POINTS = np.array(
    [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float32
)


# These tests check the export mechanics on a few synthetic faces, so they ask for every assigned
# face. The app's defaults (confirmed, sharp, >= 5 per person) are checked in test_default_options_*.
ALL = {"confirmed_only": False, "min_quality": 0, "min_face_px": 0, "one_per_track": False,
       "min_per_person": 1, "max_per_person": 0}


# Folders are person_<id>_<name>; an unsafe name must stay one folder directly inside the dataset.
P1, P2 = folder_name(1, "A / ../ unsafe"), folder_name(2, "B")


class Context:
    def __init__(self, root, interrupt_after=None):
        self.payload = {"root": str(root)}
        self.progress_state = {}
        self.interrupt_after = interrupt_after
        self.checks = 0

    def checkpoint(self):
        self.checks += 1
        if self.interrupt_after is not None and self.checks > self.interrupt_after:
            raise InterruptedError("synthetic interruption")

    def progress(self, **fields):
        self.progress_state.update(fields)


class DatasetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="fh-dataset-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.library = self.root / "library"
        self.library.mkdir()
        self.output = self.root / "output"
        self.output.mkdir()
        self.config = Config(data_dir=self.root / "data", model_dir=self.root / "models", watch=False)
        self.config.prepare()
        self.db = Database(self.config.data_dir / "index.sqlite")
        self.services = SimpleNamespace(db=self.db, config=self.config)
        with self.db.connect() as conn:
            conn.execute("INSERT INTO libraries(id,path,name) VALUES (1,?,'Synthetic')", (str(self.library),))
            conn.executemany("INSERT INTO people(id,name) VALUES (?,?)", [(1, "A / ../ unsafe"), (2, "B")])
        pixels = np.zeros((112, 224, 3), np.uint8)
        pixels[:, :112] = [5, 20, 240]
        pixels[:, 112:] = [240, 20, 5]
        self.source = self.library / "sample.png"
        cv2.imwrite(str(self.source), pixels)
        self.add_media(1, self.source)
        self.add_face(1, 1)
        self.add_face(2, 2, shift=112)

    def add_media(self, mid, path, kind="photo"):
        stat = path.stat()
        with self.db.connect() as conn:
            conn.execute(
                "INSERT INTO media(id,library_id,path,name,kind,size,mtime_ns,status) VALUES (?,1,?,?,?,?,?,'indexed')",
                (mid, str(path), path.name, kind, stat.st_size, stat.st_mtime_ns),
            )

    def add_face(self, fid, pid, shift=0, review="unreviewed", mid=1, landmarks=True):
        with self.db.connect() as conn:
            conn.execute(
                """INSERT INTO faces(id,media_id,person_id,bbox,detection,embedding_offset,embedding_sha,
                landmarks,review_state,manual,timestamp) VALUES (?,?,?,?,.99,0,'unused',?,?,?,0)""",
                (
                    fid,
                    mid,
                    pid,
                    json.dumps([shift, 0, 112, 112]),
                    json.dumps((POINTS + [shift, 0]).tolist()) if landmarks else None,
                    review,
                    int(review == "confirmed"),
                ),
            )

    def test_all_assigned_grouping_alignment_and_original_unchanged(self):
        before = hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.add_face(3, 1, review="confirmed")
        self.add_face(4, 1, review="rejected")
        self.add_face(5, 2, landmarks=False)
        root = create_snapshot(self.services, str(self.output), ALL)
        result = run_dataset(self.services, Context(root))
        self.assertEqual((result["written"], result["skipped"], result["failed"]), (3, 0, 0))   # face 5: no landmarks, not selected
        for name, channel in [(f"{P1}/face_000000001.jpg", 2), (f"{P2}/face_000000002.jpg", 0)]:
            image = cv2.imread(str(root / name))
            self.assertEqual(image.shape, (112, 112, 3))
            self.assertGreater(float(image[:, :, channel].mean()), 200)
        self.assertEqual(len(list(root.glob("person_*/*.jpg"))), 3)
        self.assertEqual({d.parent for d in root.glob("person_*")}, {root})   # no folder escapes the dataset
        with (root / "manifest.csv").open() as handle:
            rows = list(csv.DictReader(handle))
        self.assertEqual(len(rows), 3)
        self.assertEqual({r["review_state"] for r in rows}, {"unreviewed", "confirmed"})
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(), before)
        self.assertEqual(self.db.one("SELECT COUNT(*) AS n FROM faces")["n"], 5)

    def test_interrupted_resume_reuses_completed_crops(self):
        root = create_snapshot(self.services, str(self.output), ALL)
        with self.assertRaises(InterruptedError):
            run_dataset(self.services, Context(root, interrupt_after=1))
        path = root / P1 / "face_000000001.jpg"
        stamp = path.stat().st_mtime_ns
        result = run_dataset(self.services, Context(root))
        self.assertEqual(result["written"], 2)
        self.assertEqual(path.stat().st_mtime_ns, stamp)
        with (root / "manifest.csv").open() as handle:
            self.assertEqual(len(list(csv.DictReader(handle))), 2)

    def test_reassignment_invalidates_snapshot_and_corrupt_source_fails(self):
        root = create_snapshot(self.services, str(self.output), ALL)
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET person_id=2 WHERE id=1")
        self.source.write_bytes(b"corrupt")
        result = run_dataset(self.services, Context(root))
        self.assertEqual((result["skipped"], result["failed"], result["written"]), (1, 1, 0))

    def test_destinations_and_bad_landmarks_are_rejected(self):
        for destination in [self.library, self.config.data_dir]:
            with self.assertRaises(ValueError):
                create_snapshot(self.services, str(destination), ALL)
        image = np.zeros((112, 112, 3), np.uint8)
        for points in [np.zeros((5, 2)), np.full((5, 2), np.nan), POINTS + 1000]:
            with self.assertRaises(ValueError):
                aligned_crop(image, points, [0, 0, 112, 112])

    def test_missing_source_is_recorded(self):
        root = create_snapshot(self.services, str(self.output), ALL)
        self.source.unlink()
        result = run_dataset(self.services, Context(root))
        self.assertEqual(result["failed"], 2)
        with connect(root) as conn:
            self.assertTrue(all("unavailable" in row[0] for row in conn.execute("SELECT reason FROM samples")))

    def test_video_timestamp_produces_training_crop(self):
        path = self.library / "video.avi"
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 5, (112, 112))
        if not writer.isOpened():
            self.skipTest("MJPG encoder unavailable")
        for _ in range(10):
            writer.write(np.full((112, 112, 3), [10, 220, 10], np.uint8))
        writer.release()
        self.add_media(2, path, "video")
        self.add_face(3, 1, mid=2)
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET timestamp=1 WHERE id=3")
        root = create_snapshot(self.services, str(self.output), ALL)
        run_dataset(self.services, Context(root))
        image = cv2.imread(str(root / P1 / "face_000000003.jpg"))
        self.assertEqual(image.shape, (112, 112, 3))
        self.assertGreater(float(image[:, :, 1].mean()), 200)

    def test_exclusions_rejections_and_changed_labels_are_not_exported(self):
        with self.db.connect() as conn:
            conn.execute("INSERT INTO rejections(face_id,person_id) VALUES (1,1)")
        root = create_snapshot(self.services, str(self.output), ALL)
        with connect(root) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0], 1)
        with self.db.connect() as conn:
            conn.execute("INSERT INTO exclusions(person_id,media_id) VALUES (2,1)")
        result = run_dataset(self.services, Context(root))
        self.assertEqual((result["written"], result["skipped"]), (0, 1))

    def test_source_decode_is_reused_and_alignment_matches_insightface(self):
        import importlib.util
        from unittest.mock import patch

        from backend.services.face_dataset import media_io

        root = create_snapshot(self.services, str(self.output), ALL)
        with patch.object(media_io, "load_image", wraps=media_io.load_image) as decode:
            run_dataset(self.services, Context(root))
            self.assertEqual(decode.call_count, 1)
        # Load only the reference alignment module; no inference packages/models.
        spec = importlib.util.find_spec("insightface")
        reference_path = Path(spec.origin).parent / "utils" / "face_align.py"
        loader = importlib.util.spec_from_file_location("reference_face_align", reference_path)
        reference = importlib.util.module_from_spec(loader)
        loader.loader.exec_module(reference)
        image = np.random.default_rng(4).integers(0, 256, (150, 150, 3), dtype=np.uint8)
        points = POINTS * 1.1 + [5, 2]
        actual = aligned_crop(image, points, [0, 0, 150, 150])
        expected = reference.norm_crop(image, points.astype(np.float32), image_size=112)
        self.assertTrue(np.array_equal(actual, expected))

    def test_default_options_keep_only_confirmed_sharp_faces_of_people_with_enough_faces(self):
        # Defaults are for training: human-confirmed, quality >= 0.4, faces >= 40 px, >= 5 per person.
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET review_state='confirmed', manual=1, quality=0.9")
        for fid in range(10, 14):
            self.add_face(fid, 1, review="confirmed")
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET quality=0.9 WHERE id>=10")
            conn.execute("UPDATE faces SET quality=0.1 WHERE id=13")     # too blurry
        root = create_snapshot(self.services, str(self.output))
        with connect(root) as conn:
            rows = conn.execute("SELECT face_id, person_id FROM samples ORDER BY face_id").fetchall()
        # Person 1: faces 1, 10, 11, 12 pass (13 is too blurry) -> 4 < 5, so nobody qualifies.
        self.assertEqual(rows, [])
        self.add_face(14, 1, review="confirmed")
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET quality=0.9 WHERE id=14")
        root = create_snapshot(self.services, str(self.output))
        with connect(root) as conn:
            rows = conn.execute("SELECT face_id FROM samples ORDER BY face_id").fetchall()
        self.assertEqual([r[0] for r in rows], [1, 10, 11, 12, 14])

    def seed_preset_faces(self):
        for fid in range(3, 12):
            self.add_face(fid, 1, review="confirmed", landmarks=fid != 3)
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET quality=0.9,review_state='confirmed',manual=1 WHERE id IN (1,2)")
            conn.execute("UPDATE faces SET quality=0.9 WHERE id>=3")
            conn.execute("UPDATE faces SET quality=0.1 WHERE id IN (4,5)")
            conn.execute("UPDATE faces SET review_state='unreviewed' WHERE id=4")
            conn.execute("UPDATE faces SET bbox='[38,55,36,36]',landmarks=? WHERE id=6",
                         (json.dumps((POINTS * 0.3 + [38, 55]).tolist()),))
            conn.execute("UPDATE faces SET track_id=10 WHERE id IN (1,7)")

    def test_training_snapshot_requires_human_approval_and_rechecks_it_at_export(self):
        self.add_face(3, 1, review="confirmed")
        self.add_face(4, 1, review="confirmed")
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET manual=0 WHERE id=4")
        options = {**ALL, "confirmed_only": True}
        root = create_snapshot(self.services, str(self.output), options)
        with connect(root) as conn:
            self.assertEqual([row[0] for row in conn.execute("SELECT face_id FROM samples")], [3])
        with self.db.connect() as conn:
            conn.execute("UPDATE faces SET manual=0 WHERE id=3")
        outcome = run_dataset(self.services, Context(root))
        self.assertEqual((outcome["written"], outcome["skipped"]), (0, 1))

    def test_preset_preview_counts_match_written_crops_and_folders(self):
        from fastapi.testclient import TestClient

        from backend.app import create_app
        from backend.services.container import Services

        self.config.allowed_hosts = "testserver"
        svc = Services(self.config, engine=SimpleNamespace())
        self.addCleanup(svc.close)
        client = TestClient(create_app(services=svc), headers={"X-LFS-Request": "1"})
        self.addCleanup(client.close)
        self.seed_preset_faces()
        url = "/api/face-dataset"
        presets = client.get(url).json()["presets"]
        training = presets["training_quality"]
        actual = client.get(url, params={**training, "max_per_person": 4}).json()["summary"]
        self.assertEqual(actual["excluded"], {
            "missing_landmarks": 1, "unconfirmed": 1, "low_quality": 1, "small_face": 1,
            "repeated_track": 1, "below_minimum": 1, "above_maximum": 1,
        })
        self.assertEqual((actual["selected"], actual["selected_people"]), (4, 1))
        for key, expected in (("all_assigned", (10, 2)), ("training_quality", (5, 1))):
            options = presets[key]
            summary = client.get(url, params=options).json()["summary"]
            self.assertEqual((summary["selected"], summary["selected_people"]), expected)
            self.assertEqual(summary["selected"] + sum(summary["excluded"].values()), summary["eligible"])
            root = create_snapshot(svc, str(self.output), options)
            result = run_dataset(svc, Context(root))
            self.assertEqual((result["written"], result["skipped"], result["failed"]), (expected[0], 0, 0))
            self.assertEqual(len(list(root.glob("person_*"))), expected[1])

    def test_folder_merge_preflight_recovery_and_manifest(self):
        from unittest.mock import patch

        from fastapi.testclient import TestClient

        from backend.app import create_app
        from backend.services.container import Services

        self.config.allowed_hosts = "testserver"
        svc = Services(self.config, engine=SimpleNamespace())
        self.addCleanup(svc.close)
        client = TestClient(create_app(services=svc), headers={"X-LFS-Request": "1"})
        self.addCleanup(client.close)
        self.add_face(3, 2)
        job = client.post("/api/face-dataset", json={"destination": str(self.output), **ALL}).json()["id"]
        root = next(self.output.glob("face-dataset-*"))
        run_dataset(svc, Context(root))
        with svc.db.connect() as conn:
            conn.execute("UPDATE jobs SET status='completed' WHERE id=?", (job,))
        url = f"/api/face-dataset/{job}"
        body = {"source_person_ids": [2], "target_person_id": 1}
        manifest = root / "manifest.csv"
        original_manifest = manifest.read_bytes()
        missing = root / P2 / "face_000000003.jpg"
        held = self.root / "held.jpg"
        missing.rename(held)
        self.assertEqual(client.post(url + "/folders/merge", json=body).status_code, 409)
        self.assertEqual(manifest.read_bytes(), original_manifest)
        held.rename(missing)
        # A process exit after renames bypasses the ordinary Exception rollback path.
        with patch("backend.routers.face_dataset.write_manifest", side_effect=SystemExit):
            from backend.routers.face_dataset import MergeFoldersBody, dataset_merge
            with self.assertRaises(SystemExit):
                dataset_merge(job, MergeFoldersBody(**body), SimpleNamespace(headers={"X-LFS-Request": "1"}))
        self.assertEqual(client.get(url + "/image/2").status_code, 200)
        self.assertTrue(missing.is_file())
        self.assertEqual(manifest.read_bytes(), original_manifest)
        response = client.post(url + "/folders/merge", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["moved"], 2)
        self.assertEqual(client.get(url + "/faces", params={"person_id": 1}).json()["total"], 3)
        self.assertFalse((root / P2).exists())
        with manifest.open() as stream:
            for row in csv.DictReader(stream):
                self.assertEqual(row["person_id"], "1")
                self.assertTrue((root / row["output"]).is_file())
                self.assertEqual(client.get(url + "/image/" + row["face_id"]).status_code, 200)

    def test_http_create_duplicate_pause_resume_cancel_and_retry(self):
        from fastapi.testclient import TestClient

        from backend.app import create_app
        from backend.jobs.manager import JobContext
        from backend.services.container import Services

        self.config.allowed_hosts = "testserver"
        services = Services(self.config, engine=SimpleNamespace())
        self.addCleanup(services.close)
        client = TestClient(create_app(services=services))
        self.addCleanup(client.close)
        url = "/api/face-dataset"
        self.assertEqual(client.post(url, json={"destination": str(self.output), **ALL}).status_code, 403)
        client.headers["X-LFS-Request"] = "1"
        self.add_face(9, None)
        summary = client.get(url, params=ALL).json()["summary"]
        self.assertEqual((summary["eligible"], summary["unassigned"], summary["people"]), (2, 1, 2))
        for kind in ("index", "auto_identity"):
            with services.db.connect() as conn:
                blocker = conn.execute("INSERT INTO jobs(kind,status) VALUES (?,'running')", (kind,)).lastrowid
            blocked = client.post(url, json={"destination": str(self.output), **ALL})
            self.assertEqual(blocked.status_code, 409)
            self.assertIn("labels are still changing", blocked.json()["detail"])
            self.assertEqual(list(self.output.iterdir()), [])
            with services.db.connect() as conn:
                conn.execute("UPDATE jobs SET status='completed' WHERE id=?", (blocker,))
        created = client.post(url, json={"destination": str(self.output), **ALL})
        self.assertEqual(created.status_code, 200, created.text)
        job = created.json()
        self.assertEqual(client.post(url, json={"destination": str(self.output), **ALL}).status_code, 409)
        for action, expected in [("pause", "paused"), ("resume", "queued"), ("cancel", "cancelled")]:
            response = client.post(f"{url}/{job['id']}/{action}")
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["status"], expected)
        retry = client.post(f"{url}/{job['id']}/retry")
        self.assertEqual(retry.status_code, 200, retry.text)
        row = services.jobs.get(retry.json()["id"])
        # Execute the registered handler against the real API-created checkpoint.
        result = services.jobs.handlers["face_dataset"](JobContext(services.jobs, row))
        self.assertEqual(result["written"], 2)
        self.assertEqual(client.get(url).status_code, 200)
        remote = TestClient(create_app(services=services), client=("192.0.2.5", 1234))
        self.addCleanup(remote.close)
        self.assertEqual(
            remote.post(url, headers={"X-LFS-Request": "1"}, json={"destination": str(self.output), **ALL}).status_code, 403
        )


if __name__ == "__main__":
    unittest.main()
