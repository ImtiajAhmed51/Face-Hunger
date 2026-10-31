"""Request hardening: Host and Origin checks and security headers.

* **Host check** (DNS rebinding): a request is served only when its Host is an IP literal,
  ``localhost``, the configured host, or a name listed in ``LFS_ALLOWED_HOSTS``.
* **Origin check** (CSRF, second layer under the ``X-LFS-Request`` header): a state-changing
  request that carries an Origin must come from the app's own origin.
"""

from __future__ import annotations

import ipaddress
import json
from typing import Optional
from urllib.parse import urlsplit

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
DEV_ORIGINS = {"127.0.0.1:5173", "localhost:5173"}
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
        method, path = scope.get("method", "GET"), scope.get("path", "")
        origin = headers.get(b"origin")
        if method not in SAFE_METHODS and origin and origin != "null":
            netloc = urlsplit(origin).netloc.lower()
            if netloc != host.lower() and netloc not in DEV_ORIGINS:
                return await self._reject(send, 403, "Cross-origin requests are not allowed")
        elif method not in SAFE_METHODS and origin == "null":
            return await self._reject(send, 403, "Cross-origin requests are not allowed")
        # CSRF: enforced here for every state-changing API call, before any body is parsed.
        if method not in SAFE_METHODS and path.startswith("/api/") and headers.get(b"x-lfs-request") != "1":
            return await self._reject(send, 403, "Missing X-LFS-Request header")

        async def send_hardened(message):
            if message["type"] == "http.response.start":
                current = list(message.get("headers") or [])
                names = {k.lower() for k, _ in current}
                current += [(k, v) for k, v in HEADERS if k not in names]
                content_type = next((v for k, v in current if k.lower() == b"content-type"), b"")
                if content_type.startswith(b"text/html") and b"content-security-policy" not in names:
                    current.append((b"content-security-policy", APP_CSP.encode()))
                message = {**message, "headers": current}
            await send(message)

        await self.app(scope, receive, send_hardened)
