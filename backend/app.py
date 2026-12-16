"""FastAPI application factory."""

from __future__ import annotations

import gzip
from contextlib import asynccontextmanager
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from .config import Config
from .netlib import ReadOnlyLibrary
from .ops.logging import RequestIdMiddleware
from .routers import (
    assistant,
    auth,
    cleanup,
    connections,
    dashboard,
    discovery,
    duplicates,
    edits,
    events,
    exclusions,
    face_dataset,
    faces,
    fs,
    health,
    insights,
    jobs,
    libraries,
    library,
    media,
    models,
    ocr,
    packages,
    people,
    places,
    quality,
    review,
    search,
    settings,
    shares,
    storage,
    timeline,
    video,
)
from .security import SecurityMiddleware
from .services.container import Services, bind_services, set_current

# Registration order matters: static media paths (e.g. /api/media/soft-originals)
# must precede /api/media/{media_id}, matching the original single-module layout.
ROUTERS = (
    auth.router,
    dashboard.router,
    discovery.router,
    connections.router,
    insights.router,
    people.router,
    faces.router,
    face_dataset.router,
    ocr.router,
    media.router,
    review.router,
    exclusions.router,
    search.router,
    cleanup.router,
    duplicates.router,
    libraries.router,
    jobs.router,
    settings.router,
    models.router,
    health.router,
    quality.router,
    events.router,
    places.router,
    video.router,
    library.router,
    edits.router,
    packages.router,
    assistant.router,
    storage.router,
    timeline.router,
    fs.router,
    shares.router,
)


class ServiceScopeMiddleware:
    def __init__(self, app, services: Services):
        self.app = app
        self.services = services

    async def __call__(self, scope, receive, send):
        with bind_services(self.services):
            await self.app(scope, receive, send)


def create_app(config: Optional[Config] = None, services: Optional[Services] = None) -> FastAPI:
    config = config or (services.config if services else Config())
    services = services or Services(config)
    set_current(services)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Startup: nothing heavy — engine and models stay lazy; the job runner and
        # watcher are light threads.
        services.start_background()
        try:
            yield
        finally:
            services.close()

    app = FastAPI(
        title="Face Hunger",
        version="1.0.0",
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
    )
    app.state.services = services
    app.add_middleware(SecurityMiddleware, services=services)
    app.add_middleware(ServiceScopeMiddleware, services=services)
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://127.0.0.1:8765", "http://localhost:8765", "http://127.0.0.1:5173", "http://localhost:5173"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    @app.exception_handler(ReadOnlyLibrary)
    async def read_only_library(_request, _exc):
        return JSONResponse({"detail": "This item is on a network library, which Face Hunger never changes. "
                                       "Change or delete the file on the computer that shares it.", "read_only": True}, status_code=409)

    for router in ROUTERS:
        app.include_router(router)
    _mount_frontend(app, config)
    return app


_compression_lock = Lock()


@lru_cache(maxsize=16)
def _compressed_asset(file: Path, mtime_ns: int, size: int) -> bytes:
    return gzip.compress(file.read_bytes(), compresslevel=6, mtime=0)


def _get_compressed_asset(file: Path, mtime_ns: int, size: int) -> bytes:
    with _compression_lock:
        return _compressed_asset(file, mtime_ns, size)


def _accepts_gzip(header: str) -> bool:
    qualities = {}
    for entry in header.split(","):
        coding, *parameters = entry.lower().split(";")
        quality = 1.0
        for parameter in parameters:
            name, _, value = parameter.strip().partition("=")
            if name == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        qualities[coding.strip()] = quality
    return 0 < qualities.get("gzip", qualities.get("*", 0)) <= 1


class CompressedStatic(StaticFiles):
    """Compress small immutable assets in a bounded worker-side cache."""

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        file = Path(path)
        if response.status_code not in (200, 304):
            return response
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        if file.suffix not in (".js", ".css", ".svg", ".json"):
            return response
        response.headers["Vary"] = "Accept-Encoding"
        headers = dict(scope.get("headers") or {})
        if (not isinstance(response, FileResponse) or scope.get("method") != "GET"
                or b"range" in headers or not _accepts_gzip(headers.get(b"accept-encoding", b"").decode("latin-1"))):
            return response
        stat = response.stat_result
        if stat is None or stat.st_size > 16 * 1024 * 1024:
            return response
        try:
            body = await run_in_threadpool(
                _get_compressed_asset, Path(response.path), stat.st_mtime_ns, stat.st_size
            )
        except FileNotFoundError:
            return await super().get_response(path, scope)
        etag = response.headers.get("etag", "").removeprefix("W/")
        return Response(body, media_type=response.media_type, headers={
            "Content-Encoding": "gzip", "Vary": "Accept-Encoding", "Cache-Control": response.headers["Cache-Control"],
            "ETag": f"W/{etag}", "Last-Modified": response.headers["last-modified"],
        })


def _mount_frontend(app: FastAPI, config: Config) -> None:
    """Static frontend + SPA fallback."""
    frontend_dir = config.frontend_dir
    if not frontend_dir.is_dir():
        return
    assets_dir = frontend_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", CompressedStatic(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    def spa(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(404, "Not found")
        # Never serve anything outside the built frontend, whatever the URL decodes to.
        root = frontend_dir.resolve()
        candidate = (root / full_path).resolve()
        # The shell (index.html) names the current hashed bundles, so the browser must revalidate
        # it every time; without a Cache-Control it is cached heuristically and an updated app
        # keeps running its old JavaScript. Hashed /assets stay cached forever.
        revalidate = {"Cache-Control": "no-cache"}
        if full_path and candidate.is_relative_to(root) and candidate.is_file():
            return FileResponse(candidate, headers=revalidate)
        index = frontend_dir / "index.html"
        if index.is_file():
            return FileResponse(index, headers=revalidate)
        raise HTTPException(404, "Frontend not built")


def iter_routes(routes):
    """Flatten app routes, descending into lazily included routers (FastAPI >= 0.140)."""
    for route in routes:
        included = getattr(route, "original_router", None)
        if included is not None:
            yield from iter_routes(included.routes)
        else:
            yield route
