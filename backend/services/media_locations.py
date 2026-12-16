"""Keep the indexed path and library-relative identity synchronized."""

from pathlib import Path
from sqlite3 import Connection

from ..netlib import relative_identity


def update_media_location(conn: Connection, media_id: int, path: Path, library_id: int, root: Path) -> None:
    if path.is_relative_to(root):
        relative, key = relative_identity(str(root), str(path))
    else:
        # Files moved out of a registered library have no relative identity.
        relative = key = None
    conn.execute(
        "UPDATE media SET path=?, name=?, library_id=?, rel_path=?, rel_key=? WHERE id=?",
        (str(path), path.name, library_id, relative, key, media_id),
    )
