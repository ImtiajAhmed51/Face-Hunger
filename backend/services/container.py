"""Process-wide service container.

Routers never construct services themselves; they read them from the active
container so tests can build an isolated app against a temporary data dir.
"""

from __future__ import annotations

import logging
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Optional

from ..clustering import Clustering
from ..config import Config
from ..db import Database
from ..embeddings import EmbeddingStore
from ..engine import Engine
from ..jobs.handlers import register_all as register_handlers
from ..jobs.manager import PRIORITY, JobManager
from ..jobs.watcher import LibraryWatcher
from ..ml.models import ModelHub
from ..ops.backup import apply_pending_restore
from ..vectors.spaces import Space, VectorSpaces
from ..vectors.specs import FACE_ARCFACE
from ..video.service import VideoService
from ..video_compat import init_video_compat
from ..worker import Worker
from .assistant import Assistant
from .dedupe import DedupeService
from .edits import EditService
from .events import EventService
from .libraries import LibraryManager
from .library import LibraryService
from .packages import PackageService
from .quality import QualityService
from .search import HybridSearch
from .shares import ShareService
from .storage import StorageService

logger = logging.getLogger(__name__)

class Services:
    def __init__(self, config: Config, engine: Optional[Engine] = None):
        self._closed = False
        self._stores_closed = False
        self._close_lock = threading.Lock()
        self._confidence_lock = threading.Lock()
        self._confidence_running = threading.Lock()
        self._confidence_timer: threading.Timer | None = None
        self._confidence_again = False
        config.prepare()
        self.config = config
        self.config_warnings = config.validate_runtime()
        # A restore staged by /api/backup/restore is swapped in before anything opens the files.
        self.restored = apply_pending_restore(config.data_dir)
        self.db = Database(config.data_dir / "index.sqlite")
        self.store = EmbeddingStore(config.data_dir / "embeddings.bin")
        self.engine = engine if engine is not None else Engine(config)
        self.cluster = Clustering(self.db, self.store)
        self.vectors = VectorSpaces(self.db, config.data_dir)
        self.models = ModelHub(config.model_dir, idle_seconds=config.model_idle_seconds,
                               dino_variant=config.dino_variant)
        for spec in self.models.installed_specs():
            self.vectors.register(spec)
        self.worker = self._make_worker()
        # File-level indexing for ingest jobs (shares the worker lock with full scans).
        self.ingest_worker = Worker(self.db, config, self.engine, self.store, self.cluster)
        self.ingest_worker.on_indexed = self.on_media_indexed
        self.search = HybridSearch(self)
        self.quality = QualityService(self)
        self.events = EventService(self)
        self.video = VideoService(self)
        self.library = LibraryService(self)
        self.dedupe = DedupeService(self)
        self.edits = EditService(self)
        self.packages = PackageService(self)
        self.assistant = Assistant(self)
        self.storage = StorageService(self)
        self.shares = ShareService(self)
        self.libraries = LibraryManager(self)
        self.keyframe_encoder = None  # tests may inject an image+text encoder
        self.extra_embedders: dict = {}  # model key -> embedder (tests)
        self.jobs = JobManager(self.db, scope=lambda: bind_services(self))
        register_handlers(self)
        self.watcher = LibraryWatcher(self)
        self.models.start()
        self.video_compat = init_video_compat(
            config.data_dir / "video_cache",
            on_replaced=self._on_video_replaced,
        )

    def _on_video_replaced(
        self,
        media_id: int,
        new_path: Path,
        new_name: str,
        size: int,
        mtime_ns: int,
        width,
        height,
        duration,
        original_path=None,
    ) -> None:
        """Persist path/name/size after conversion; keep soft-original path for UI."""
        with self.db.connect() as conn:
            conn.execute(
                """UPDATE media SET path=?, name=?, size=?, mtime_ns=?,
                       width=COALESCE(?, width), height=COALESCE(?, height),
                       duration=COALESCE(?, duration), error=NULL,
                       original_path=COALESCE(?, original_path)
                   WHERE id=?""",
                (
                    str(new_path),
                    new_name,
                    size,
                    mtime_ns,
                    width,
                    height,
                    duration,
                    str(original_path) if original_path else None,
                    media_id,
                ),
            )

    def _make_worker(self) -> Worker:
        worker = Worker(self.db, self.config, self.engine, self.store, self.cluster)
        worker.on_indexed = self.on_media_indexed
        # A stopped scan still leaves its faces needing people.
        worker.on_batch = self.schedule_people
        worker.on_finished = lambda status: self.after_indexing() if status == "completed" else self.schedule_people()
        return worker

    def start_background(self) -> None:
        """Start the job runner and file watcher (called from the app lifespan)."""
        self.jobs.start()
        if self.config.watch:
            self.watcher.start()
        self.schedule_embedding_backfill()
        self.libraries.start()
        self.storage.resume_upgrade()
        from .ocr import reconcile_ocr
        reconcile_ocr(self.config.data_dir)
        try:
            from ..media_removal import tidy_people
            tidy_people(self.db, self.cluster)   # leftovers of earlier permanent deletes
        except Exception:
            logger.exception("people tidy-up failed")

        def covers():
            try:
                from ..media_removal import refresh_covers_once
                if refresh_covers_once(self.db, self.cluster):
                    logger.info("person covers recomputed")
            except Exception:
                logger.exception("cover refresh failed")
        threading.Thread(target=covers, name="cover-refresh", daemon=True).start()
        self.schedule_confidence(delay=5.0)
        self.schedule_metadata_backfill()
        self.schedule_people()
        self.schedule_quality()
        self.schedule_events()
        self.schedule_video()

    def after_indexing(self) -> None:
        self.schedule_people()
        self.schedule_auto_identity()
        self.schedule_embedding_backfill()
        self.schedule_quality()
        self.schedule_events()
        self.schedule_video()

    def schedule_confidence(self, delay: float = 3.0) -> None:
        """Recompute which suggestions are confident a few seconds after the last change (debounced)."""
        with self._confidence_lock:
            if self._closed:
                return
            if self._confidence_timer is not None:
                self._confidence_timer.cancel()

            def run():
                with self._confidence_lock:
                    if self._closed or self._confidence_timer is not scheduled:
                        return
                    if not self._confidence_running.acquire(blocking=False):
                        self._confidence_again = True
                        return
                    self._confidence_again = False
                try:
                    from ..review_confidence import compute
                    with self.db.connect() as conn:
                        result = compute(conn, self.config.data_dir)
                    logger.info("review confidence: %s", result)
                    if not self._closed:
                        confirmed = self.library.auto_confirm_confident()
                        if confirmed.get("confirmed"):
                            logger.info("auto-confirmed: %s", confirmed)
                except Exception:
                    logger.exception("review confidence failed")
                finally:
                    self._confidence_running.release()
                if self._confidence_again:
                    self.schedule_confidence(delay)

            scheduled = threading.Timer(delay, run)
            scheduled.daemon = True
            self._confidence_timer = scheduled
            scheduled.start()

    def schedule_people(self) -> None:
        """Place faces that have no person yet (new from a scan) into people, all together."""
        if self.db.one("SELECT 1 AS x FROM faces f JOIN media m ON m.id=f.media_id WHERE f.person_id IS NULL "
                       "AND f.deleted_at IS NULL AND f.review_state='unreviewed' AND m.deleted_at IS NULL "
                       "AND f.id > ? LIMIT 1", (int(self.db.settings().get("people_watermark") or 0),)):
            self.jobs.enqueue("find_people", {}, priority=PRIORITY["normal"] + 5, dedupe_key="find_people")

    def schedule_auto_identity(self) -> None:
        if self.db.settings().get("auto_identity", False):
            self.jobs.enqueue("auto_identity", {}, priority=PRIORITY["normal"] + 10, dedupe_key="auto_identity")

    def schedule_video(self) -> None:
        if self.video.pending(1):
            self.jobs.enqueue("video_analysis", {}, priority=PRIORITY["background"], dedupe_key="video_analysis")

    def schedule_events(self, full: bool = False) -> None:
        from .events import EVENTS_VERSION

        settings = self.db.settings()
        watermark = settings.get("events_watermark")
        newest = self.db.one("SELECT COALESCE(MAX(id), 0) AS m FROM media")["m"]
        outdated = settings.get("events_version") != EVENTS_VERSION
        if full or outdated or watermark is None or newest > int(watermark):
            self.jobs.enqueue("event_detection", {"full": full}, priority=PRIORITY["normal"] + 20,
                              dedupe_key="event_detection")

    def schedule_quality(self) -> None:
        # After embeddings (so the aesthetic signal is usually available on the first pass).
        if self.db.one("SELECT 1 AS x FROM media m LEFT JOIN quality_signals q ON q.media_id=m.id "
                       "WHERE m.deleted_at IS NULL AND m.status IN ('indexed','stale') AND q.media_id IS NULL LIMIT 1"):
            self.jobs.enqueue("quality_scoring", {}, priority=PRIORITY["background"] + 5, dedupe_key="quality_scoring")

    def schedule_metadata_backfill(self) -> None:
        from ..metadata import META_VERSION

        if self.db.one("SELECT 1 AS x FROM media WHERE deleted_at IS NULL AND meta_version < ? LIMIT 1", (META_VERSION,)):
            self.jobs.enqueue("metadata_backfill", {}, priority=PRIORITY["normal"] + 10, dedupe_key="metadata_backfill")

    def schedule_embedding_backfill(self) -> None:
        for space in self.embedding_spaces_for_backfill():
            if self.embedder_for(space.key) is None:
                continue
            try:
                space.retry_unreachable()      # files skipped while a drive was disconnected
            except Exception:
                pass
            if space.pending(1):
                self.jobs.enqueue("embed_backfill", {}, priority=PRIORITY["background"], dedupe_key="embed_backfill")
                return

    def embedder_for(self, key: str):
        if key in self.extra_embedders:
            return self.extra_embedders[key]
        for role in ("text_image", "visual"):
            embedder = self.models.embedder(role)
            if embedder is not None and embedder.spec.key == key:
                return embedder
        return None

    # -- embeddings ------------------------------------------------------
    def embedding_spaces_for_backfill(self) -> list[Space]:
        """Spaces whose model is installed (or injected) and can compute new vectors."""
        specs = {s.key: s for s in self.models.installed_specs()}
        specs.update({k: e.spec for k, e in self.extra_embedders.items()})
        return [self.vectors.register(spec) for spec in specs.values()]

    def visual_space(self):
        """Space used for visual similarity / near-duplicates (newest complete one)."""
        return self.vectors.active("visual")

    def on_media_indexed(self, media_id: int, content_changed: bool) -> None:
        """New or changed media: drop stale vectors and move it to the front of the backfill."""
        if content_changed:
            with self.db.connect() as conn:
                conn.execute("DELETE FROM media_vectors WHERE media_id=?", (media_id,))
        for space in self.embedding_spaces_for_backfill():
            space.prioritize([media_id], priority=100)
        # Pick up ratings/crops from a sidecar next to the file (ours or another application's).
        try:
            self.edits.reconcile_media(media_id)
        except Exception:
            logger.exception("sidecar reconcile failed for media %s", media_id)

    def reopen_face_store(self) -> None:
        """Re-create the face embedding store and everything bound to it."""
        self.store.close()
        self.store = EmbeddingStore(self.config.data_dir / "embeddings.bin")
        self.vectors.forget(FACE_ARCFACE.key, drop_index=True)
        self.cluster = Clustering(self.db, self.store)
        self.worker = self._make_worker()
        self.ingest_worker = Worker(self.db, self.config, self.engine, self.store, self.cluster)
        self.ingest_worker.on_indexed = self.on_media_indexed

    def close(self, *, timeout: float = 5.0) -> bool:
        with self._close_lock:
            with self._confidence_lock:
                if self._stores_closed:
                    return True
                self._closed = True
                if self._confidence_timer is not None:
                    self._confidence_timer.cancel()
                self._confidence_timer = None
            self.watcher.stop()
            self.libraries.stop()
            confidence_stopped = self._confidence_running.acquire(timeout=timeout)
            if confidence_stopped:
                self._confidence_running.release()
            queue_stopped = self.jobs.stop(timeout=timeout)
            worker_stopped = self.worker.shutdown(timeout=timeout)
            if not (confidence_stopped and queue_stopped and worker_stopped):
                logger.warning("Background work did not drain. Keeping storage open until shutdown is retried.")
                return False
            for closer in (self.video.close, self.assistant.close, self.store.close,
                           self.vectors.close, self.models.close):
                try:
                    closer()
                except Exception:
                    logger.exception("Service cleanup failed")
            self._stores_closed = True
            return True


_current: Optional[Services] = None
_bound_services: ContextVar[Services | None] = ContextVar("bound_services", default=None)


@contextmanager
def bind_services(services: Services):
    token = _bound_services.set(services)
    try:
        yield
    finally:
        _bound_services.reset(token)


def set_current(services: Services) -> None:
    global _current
    _current = services


def current() -> Services:
    services = _bound_services.get() or _current
    if services is None:
        raise RuntimeError("Services not initialised; call create_app() first")
    return services
