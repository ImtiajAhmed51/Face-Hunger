import base64
import hashlib
import io
import json
import secrets
import struct
import tarfile

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from backend.ops import fhpack
from backend.services.packages import FORMAT


def _fixture_package(path, passphrase):
    payload = io.BytesIO()
    manifest = json.dumps({"format": FORMAT, "version": 1}).encode()
    with tarfile.open(fileobj=payload, mode="w") as tar:
        member = tarfile.TarInfo("manifest.json")
        member.size = len(manifest)
        tar.addfile(member, io.BytesIO(manifest))
    salt, prefix = secrets.token_bytes(16), secrets.token_bytes(4)
    cipher = AESGCM(fhpack._key(passphrase, salt, **fhpack.SCRYPT))
    check = cipher.encrypt(prefix + b"\xff" * 8, fhpack.CHECK_PLAINTEXT, fhpack.MAGIC)
    header = json.dumps({
        "version": 1, "cipher": "AES-256-GCM", "kdf": "scrypt", **fhpack.SCRYPT,
        "chunk_size": fhpack.CHUNK, "salt": base64.b64encode(salt).decode(),
        "nonce_prefix": base64.b64encode(prefix).decode(), "check": base64.b64encode(check).decode(),
    }).encode()
    envelope = fhpack.MAGIC + struct.pack(">I", len(header)) + header
    sealed = cipher.encrypt(prefix + bytes(8), payload.getvalue(), fhpack._aad(hashlib.sha256(envelope).digest(), 0, True))
    path.write_bytes(envelope + struct.pack(">I", len(sealed)) + sealed)


def test_encrypted_package_has_typed_preflight_and_verified_import(client, services):
    request = {"source": "fixture.fhpack", "passphrase": "fixture-passphrase"}
    assert client.post("/api/packages/import", json=request).status_code == 400
    source = services.packages.folder() / request["source"]
    source.write_bytes(b"unrecognized fixture format")
    assert client.post("/api/packages/import", json=request).status_code == 400
    _fixture_package(source, request["passphrase"])
    assert client.post("/api/packages/import", json={**request, "passphrase": "incorrect"}).status_code == 403
    assert client.post("/api/packages/import", json=request).status_code == 200
    assert services.packages.import_package(source, request["passphrase"])["media_new"] == 0
    source.write_bytes(source.read_bytes()[:-2])
    with pytest.raises(fhpack.IntegrityError):
        services.packages.import_package(source, request["passphrase"])
    assert services.db.one("SELECT count(*) AS n FROM media")["n"] == 0
