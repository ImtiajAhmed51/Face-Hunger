"""A lifetime lock shared by the server CLI and offline index maintenance."""

import os
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def library_instance(data_dir: Path):
    fd = os.open(data_dir / ".instance.lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError("Another Face Hunger process is using this index. Stop it before continuing.") from exc
        yield
    finally:
        os.close(fd)
