"""LAN PIN authentication & Read-Only Guest session management."""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import sqlite3
import time
from http.cookies import CookieError, SimpleCookie
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..deps import db
from ..services.presenters import _require_csrf

router = APIRouter()

COOKIE_NAME = "lfs_lan_session"
SESSION_TTL = 12 * 3600
SESSION_IDLE = 30 * 60
SAFE_GUEST_POSTS = {"/api/search/parse", "/api/search/hybrid"}
PUBLIC_AUTH_PATHS = {"/api/auth/status", "/api/auth/unlock", "/api/auth/guest", "/api/auth/viewer", "/api/auth/logout"}

PASSPHRASE_ROUNDS = 600_000
LEGACY_PIN_ROUNDS = 120_000
ATTEMPT_WINDOW = 60


def _is_loopback(client_host: str) -> bool:
    h = (client_host or "").strip().lower()
    return h in ("127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1", "testclient")


def _get_kv(database, key: str) -> str:
    row = database.one("SELECT value FROM settings WHERE key=?", (key,))
    if not row or row["value"] is None:
        return ""
    try:
        val = json.loads(row["value"])
        return str(val) if val is not None else ""
    except Exception:
        return str(row["value"])


def _set_kv(database, key: str, value: str) -> None:
    with database.connect() as conn:
        _write_kv(conn, key, value)


def _write_kv(conn, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, json.dumps(value)),
    )


def _pin_digest(pin: str, salt: str, rounds: int) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("ascii"), rounds).hex()


def _hash_pin(pin: str) -> str:
    salt = secrets.token_hex(16)
    digest = _pin_digest(pin, salt, PASSPHRASE_ROUNDS)
    return f"v2${salt}${digest}"


def _verify_pin(pin: str, stored: str) -> bool:
    parts = stored.split("$")
    if len(parts) == 3 and parts[0] == "v2":
        _, salt, digest = parts
        rounds = PASSPHRASE_ROUNDS
    elif len(parts) == 2:
        salt, digest = parts
        rounds = LEGACY_PIN_ROUNDS
    else:
        return False
    return hmac.compare_digest(_pin_digest(pin, salt, rounds), digest)


def _check_unlock(database, client_ip: str, pin: str) -> str:
    now = int(time.time())
    failure = None
    epoch = ""
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM lan_attempts WHERE failed_at<=?", (now - ATTEMPT_WINDOW,))
        attempts, from_client = conn.execute(
            "SELECT count(*), count(CASE WHEN client_ip=? THEN 1 END) FROM lan_attempts", (client_ip,)
        ).fetchone()
        if from_client >= 6 or attempts >= 40:
            raise HTTPException(429, "Too many sign-in attempts. Try again in a minute.",
                                headers={"Retry-After": str(ATTEMPT_WINDOW)})
        stored = _get_kv(database, "lan_pin_hash")
        if not stored:
            raise HTTPException(403, "Network access must be configured on the host Mac")
        if not _verify_pin(pin, stored):
            conn.execute("INSERT INTO lan_attempts VALUES (?, ?)", (client_ip, now))
            failure = HTTPException(401, "Incorrect network passphrase")
        else:
            conn.execute("DELETE FROM lan_attempts WHERE client_ip=?", (client_ip,))
            epoch = _get_kv(database, "lan_auth_epoch") or "1"
    if failure:
        raise failure
    return epoch


def _session_key(cookie_header: str) -> str | None:
    jar = SimpleCookie()
    try:
        jar.load(cookie_header)
    except (CookieError, ValueError):
        return None
    morsel = jar.get(COOKIE_NAME)
    token = morsel.value if morsel else ""
    if len(token) != 43 or not token.isascii():
        return None
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _new_session(role: Literal["admin", "guest"], epoch: str, database, viewer_id: int | None = None) -> str:
    token = secrets.token_urlsafe(32)
    key = hashlib.sha256(token.encode("ascii")).hexdigest()
    now = int(time.time())
    with database.connect() as conn:
        conn.execute("DELETE FROM lan_sessions WHERE expires_at<=? OR last_seen<=?", (now, now - SESSION_IDLE))
        conn.execute(
            """INSERT INTO lan_sessions(token_hash, role, expires_at, last_seen, epoch, viewer_id)
               VALUES (?, ?, ?, ?, ?, ?)""", (key, role, now + SESSION_TTL, now, epoch, viewer_id),
        )
    return token


def _session_identity(cookie_header: str, database) -> tuple[str, str | None] | None:
    key = _session_key(cookie_header)
    if not key:
        return None
    row = database.one("""SELECT s.role, s.expires_at, s.last_seen, s.epoch, s.viewer_id, v.name
                          FROM lan_sessions s LEFT JOIN lan_viewers v ON v.id=s.viewer_id
                          WHERE s.token_hash=?""", (key,))
    now = int(time.time())
    if not row or row["expires_at"] <= now or row["last_seen"] <= now - SESSION_IDLE:
        return None
    if row["epoch"] != (_get_kv(database, "lan_auth_epoch") or "1"):
        return None
    role = row["role"]
    if role == "guest":
        if row["viewer_id"] is not None:
            if row["name"] is None:
                return None
        elif _get_kv(database, "lan_guest_enabled") != "1":
            return None
    if now - row["last_seen"] >= 60:
        with database.connect() as conn:
            updated = conn.execute("UPDATE lan_sessions SET last_seen=MAX(last_seen, ?) WHERE token_hash=?",
                                   (now, key)).rowcount
        if not updated:
            return None
    return role, row["name"]


def resolve_request_role(client_host: str, cookie_header: str, database) -> Optional[Literal["admin", "guest"]]:
    """Return 'admin', 'guest', or None (locked out until PIN entered)."""
    if _is_loopback(client_host):
        return "admin"
    pin_hash = _get_kv(database, "lan_pin_hash")
    if not pin_hash:
        return None
    identity = _session_identity(cookie_header, database)
    if identity:
        return "admin" if identity[0] == "admin" else "guest"
    return None


def require_lan_pairing(host: str, database) -> None:
    """Validate the listener before opening it to other devices."""
    from ..config import ConfigError

    if not _is_loopback(host) and not _get_kv(database, "lan_pin_hash"):
        raise ConfigError("Network access requires owner pairing. Start on 127.0.0.1 and set a network PIN first.")


class UnlockBody(BaseModel):
    pin: str = Field(..., min_length=4, max_length=128)


class LanSecurityBody(BaseModel):
    pin: Optional[str] = Field(None, max_length=128, description="Network passphrase, or empty string to disable")
    guest_enabled: Optional[bool] = None


class ViewerCreateBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)


@router.get("/api/auth/status")
def auth_status(request: Request, response: Response):
    client_ip = request.client.host if request.client else ""
    loopback = _is_loopback(client_ip)
    pin_enabled = bool(_get_kv(db, "lan_pin_hash"))
    guest_enabled = _get_kv(db, "lan_guest_enabled") == "1"
    identity = ("admin", None) if loopback else (_session_identity(request.headers.get("cookie", ""), db) if pin_enabled else None)
    response.headers["Cache-Control"] = "no-store"
    return {
        "pin_enabled": pin_enabled,
        "guest_enabled": guest_enabled,
        "is_local_host": loopback,
        "authenticated": identity is not None,
        "role": identity[0] if identity else None,
        "viewer_name": identity[1] if identity else None,
        "viewer_enabled": pin_enabled and bool(db.one("SELECT id FROM lan_viewers LIMIT 1")),
    }


@router.post("/api/auth/unlock")
def auth_unlock(body: UnlockBody, request: Request, response: Response):
    _require_csrf(request)
    client_ip = request.client.host if request.client else "unknown"
    epoch = _check_unlock(db, client_ip, body.pin.strip())
    token = _new_session("admin", epoch, db)
    response.set_cookie(
        COOKIE_NAME, token, max_age=SESSION_TTL, secure=True, httponly=True, samesite="lax", path="/"
    )
    return {"ok": True, "role": "admin"}


@router.post("/api/auth/guest")
def auth_guest(request: Request, response: Response):
    _require_csrf(request)
    if not _get_kv(db, "lan_pin_hash") or _get_kv(db, "lan_guest_enabled") != "1":
        raise HTTPException(403, "Guest mode is not enabled")
    epoch = _get_kv(db, "lan_auth_epoch") or "1"
    token = _new_session("guest", epoch, db)
    response.set_cookie(
        COOKIE_NAME, token, max_age=SESSION_TTL, secure=True, httponly=True, samesite="lax", path="/"
    )
    return {"ok": True, "role": "guest"}


@router.post("/api/auth/viewer")
def auth_viewer(body: UnlockBody, request: Request, response: Response):
    _require_csrf(request)
    if not _get_kv(db, "lan_pin_hash"):
        raise HTTPException(403, "Network access must be configured on the host Mac")
    digest = hashlib.sha256(body.pin.strip().encode()).hexdigest()
    viewer = db.one("SELECT id FROM lan_viewers WHERE access_hash=?", (digest,))
    if viewer is None:
        raise HTTPException(401, "Invalid viewer access code")
    epoch = _get_kv(db, "lan_auth_epoch") or "1"
    try:
        token = _new_session("guest", epoch, db, viewer["id"])
    except sqlite3.IntegrityError as exc:
        # A revoked code can no longer create a session, even during redemption.
        if db.one("SELECT id FROM lan_viewers WHERE id=?", (viewer["id"],)) is None:
            raise HTTPException(401, "Invalid viewer access code") from exc
        raise
    response.set_cookie(COOKIE_NAME, token, max_age=SESSION_TTL, secure=True, httponly=True, samesite="lax", path="/")
    response.headers["Cache-Control"] = "no-store"
    return {"ok": True, "role": "guest"}


@router.get("/api/settings/viewers")
def list_viewers(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"items": db.all("SELECT id, name, created_at FROM lan_viewers ORDER BY id DESC")}


@router.post("/api/settings/viewers", status_code=201)
def create_viewer(body: ViewerCreateBody, request: Request, response: Response):
    _require_csrf(request)
    if not _get_kv(db, "lan_pin_hash"):
        raise HTTPException(409, "Set an admin network passphrase before adding viewers")
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Enter a viewer name")
    code = secrets.token_urlsafe(24)
    with db.connect() as conn:
        row = conn.execute("INSERT INTO lan_viewers(name, access_hash, created_at) VALUES (?, ?, ?) RETURNING id",
                           (name, hashlib.sha256(code.encode()).hexdigest(), int(time.time()))).fetchone()
    response.headers["Cache-Control"] = "no-store"
    return {"id": row[0], "code": code}


@router.delete("/api/settings/viewers/{viewer_id}", status_code=204)
def revoke_viewer(viewer_id: int, request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        conn.execute("DELETE FROM lan_sessions WHERE viewer_id=?", (viewer_id,))
        conn.execute("DELETE FROM lan_viewers WHERE id=?", (viewer_id,))


@router.post("/api/auth/logout")
def auth_logout(request: Request, response: Response):
    _require_csrf(request)
    key = _session_key(request.headers.get("cookie", ""))
    if key:
        with db.connect() as conn:
            conn.execute("DELETE FROM lan_sessions WHERE token_hash=?", (key,))
    response.delete_cookie(COOKIE_NAME, path="/", secure=True, httponly=True, samesite="lax")
    return {"ok": True}


@router.post("/api/settings/lan-security")
def update_lan_security(body: LanSecurityBody, request: Request):
    _require_csrf(request)
    client_ip = request.client.host if request.client else ""
    role = resolve_request_role(client_ip, request.headers.get("cookie", ""), db)
    if role != "admin":
        raise HTTPException(403, "Only admin can change LAN security settings")

    new_hash = None
    if body.pin is not None:
        cleaned = body.pin.strip()
        if cleaned == "":
            if not _is_loopback(client_ip):
                raise HTTPException(403, "Disable network access from the host Mac")
            new_hash = ""
        else:
            if len(cleaned) < 12 or cleaned.isdigit():
                raise HTTPException(400, "Use a network passphrase of 12 or more characters with at least one non-digit")
            new_hash = _hash_pin(cleaned)

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if new_hash is not None:
            _write_kv(conn, "lan_pin_hash", new_hash)
            _write_kv(conn, "lan_auth_epoch", secrets.token_hex(16))
            conn.execute("DELETE FROM lan_sessions")
            conn.execute("DELETE FROM lan_attempts")
        if body.guest_enabled is not None:
            _write_kv(conn, "lan_guest_enabled", "1" if body.guest_enabled else "0")
            if not body.guest_enabled:
                conn.execute("DELETE FROM lan_sessions WHERE role='guest' AND viewer_id IS NULL")

    return {
        "ok": True,
        "pin_enabled": bool(_get_kv(db, "lan_pin_hash")),
        "guest_enabled": _get_kv(db, "lan_guest_enabled") == "1",
    }
