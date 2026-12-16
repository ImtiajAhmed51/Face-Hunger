"""Request hardening: Host and Origin checks and security headers.

* **Host check** (DNS rebinding): a request is served only when its Host is an IP literal,
  ``localhost``, the configured host, or a name listed in ``LFS_ALLOWED_HOSTS``.
* **Origin check** (CSRF, second layer under the ``X-LFS-Request`` header): a state-changing
  request that carries an Origin must come from the app's own origin.
"""

from __future__ import annotations

import ipaddress
import json
import re
from typing import Optional
from urllib.parse import parse_qs, urlsplit

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
GUEST_READ_PATH = re.compile(
    r"/api/(?:dashboard|timeline|map|memories|media|media/lqip|people|events|albums|collections"
    r"|(?:albums|events)/[0-9]+|collections/[0-9]+/items"
    r"|people/[0-9]+(?:/faces|/timeline|/moments)?|faces/[0-9]+/thumbnail|keyframes/[0-9]+/image"
    r"|media/[0-9]+(?:/thumbnail|/preview|/file|/video|/edits|/quality|/conversion-status|/hover-preview|/storyboard(?:/[0-9]+)?)?)"
)
DEV_ORIGINS = {"127.0.0.1:5173", "localhost:5173"}
MEDIA_CACHE_PATH = re.compile(r"/api/(?:media|faces)/[0-9]+/thumbnail")
VIEWER_MEDIA = re.compile(r"/api/media/([0-9]+)(?:/.*)?")
VIEWER_FACE = re.compile(r"/api/faces/([0-9]+)/thumbnail")
VIEWER_KEYFRAME = re.compile(r"/api/keyframes/([0-9]+)/image")
SENSITIVE_DOWNLOAD_PATH = re.compile(r"/api/(?:backup(?:/.*)?|packages(?:/.*)?|media/[0-9]+/(?:original|share-file))")
APP_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
           "media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; "
           "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'")
HEADERS = [(b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"),
           (b"x-frame-options", b"SAMEORIGIN"), (b"cross-origin-resource-policy", b"same-origin"),
           (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), payment=(), usb=()")]


def _hostname(value: str) -> str:
    value = value.strip().lower()
    if value.startswith("["):
        return value[1:value.find("]")] if "]" in value else value
    return value.rsplit(":", 1)[0] if value.count(":") == 1 else value


def host_allowed(header: str, extra: set[str]) -> bool:
    name = _hostname(header)
    if not name:
        return False
    try:
        ipaddress.ip_address(name)
        return True  # rebinding needs a DNS name; an address is what the user typed
    except ValueError:
        pass
    return name == "localhost" or name.endswith(".localhost") or name in extra


class SecurityMiddleware:
    def __init__(self, app, *, services):
        self.app = app
        self.services = services
        config = services.config
        self.hosts = {h.strip().lower() for h in str(getattr(config, "allowed_hosts", "")).replace(",", ";").split(";") if h.strip()}
        self.hosts.add(str(config.host).lower())

    async def _reject(self, send, status: int, detail: str, extra: Optional[dict] = None, headers: Optional[list] = None):
        body = json.dumps({"detail": detail, **(extra or {})}).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
                                (b"cache-control", b"no-store"), *HEADERS, *(headers or [])]})
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = {k: v.decode("latin-1") for k, v in scope.get("headers") or []}
        host = headers.get(b"host", "")
        if not host_allowed(host, self.hosts):
            return await self._reject(send, 400, "This host name is not allowed. Add it to LFS_ALLOWED_HOSTS to use it.")
        from .routers.auth import _is_loopback

        client = scope.get("client")
        client_ip = client[0] if client else ""
        if not _is_loopback(client_ip) and scope.get("scheme") != "https":
            return await self._reject(send, 403, "Network access requires HTTPS")
        method, path = scope.get("method", "GET"), scope.get("path", "")
        origin = headers.get(b"origin")
        if method not in SAFE_METHODS and origin and origin != "null":
            origin_url = urlsplit(origin)
            netloc = origin_url.netloc.lower()
            if (netloc != host.lower() or origin_url.scheme != scope.get("scheme")) and not (
                _is_loopback(client_ip) and origin_url.scheme == "http" and netloc in DEV_ORIGINS
            ):
                return await self._reject(send, 403, "Cross-origin requests are not allowed")
        elif method not in SAFE_METHODS and origin == "null":
            return await self._reject(send, 403, "Cross-origin requests are not allowed")
        # CSRF: enforced here for every state-changing API call, before any body is parsed.
        if method not in SAFE_METHODS and path.startswith("/api/") and headers.get(b"x-lfs-request") != "1":
            return await self._reject(send, 403, "Missing X-LFS-Request header")

        # LAN PIN lock & Read-Only Guest Mode enforcement for /api/* routes.
        if path.startswith("/api/"):
            from .routers.auth import PUBLIC_AUTH_PATHS, SAFE_GUEST_POSTS, resolve_request_role

            if path not in PUBLIC_AUTH_PATHS:
                role = resolve_request_role(client_ip, headers.get(b"cookie", ""), self.services.db)
                if role is None:
                    return await self._reject(send, 401, "LAN PIN required", {"pin_required": True})
                if role == "guest" and not (
                    (method in {"GET", "HEAD"} and GUEST_READ_PATH.fullmatch(path))
                    or (method == "POST" and path in SAFE_GUEST_POSTS)
                ):
                    return await self._reject(send, 403, "This action requires the library owner", {"guest_read_only": True})
                if role == "guest":
                    scope.setdefault("state", {})["read_only_viewer"] = True
                    if path == "/api/media" or path.endswith("/faces"):
                        flags = parse_qs(scope.get("query_string", b"").decode("latin-1")).get("deleted", [])
                        if any(flag.lower() not in {"0", "false", "off", "no", "n", "f"} for flag in flags):
                            return await self._reject(send, 403, "Deleted media is available to the library owner")
                    match = VIEWER_MEDIA.fullmatch(path)
                    if match and self.services.db.one("SELECT 1 FROM media WHERE id=? AND deleted_at IS NOT NULL", (match[1],)):
                        return await self._reject(send, 404, "Media not found")
                    face = VIEWER_FACE.fullmatch(path)
                    if face and self.services.db.one("""SELECT 1 FROM faces f JOIN media m ON m.id=f.media_id
                                                       WHERE f.id=? AND (f.deleted_at IS NOT NULL OR m.deleted_at IS NOT NULL)""", (face[1],)):
                        return await self._reject(send, 404, "Face not found")
                    keyframe = VIEWER_KEYFRAME.fullmatch(path)
                    if keyframe and self.services.db.one("""SELECT 1 FROM video_keyframes k JOIN media m ON m.id=k.media_id
                                                           WHERE k.id=? AND m.deleted_at IS NOT NULL""", (keyframe[1],)):
                        return await self._reject(send, 404, "Frame not found")

        async def send_hardened(message):
            if message["type"] == "http.response.start":
                current = list(message.get("headers") or [])
                if SENSITIVE_DOWNLOAD_PATH.fullmatch(path):
                    current = [(k, v) for k, v in current if k.lower() != b"cache-control"]
                    current.append((b"cache-control", b"private, no-store"))
                elif MEDIA_CACHE_PATH.fullmatch(path) and message["status"] in {200, 206, 304}:
                    if not any(k.lower() == b"cache-control" for k, _ in current):
                        current.append((b"cache-control", b"private, no-cache"))
                names = {k.lower() for k, _ in current}
                current += [(k, v) for k, v in HEADERS if k not in names]
                content_type = next((v for k, v in current if k.lower() == b"content-type"), b"")
                if content_type.startswith(b"text/html") and b"content-security-policy" not in names:
                    current.append((b"content-security-policy", APP_CSP.encode()))
                message = {**message, "headers": current}
            await send(message)

        await self.app(scope, receive, send_hardened)
