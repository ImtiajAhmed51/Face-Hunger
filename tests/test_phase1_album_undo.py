import pytest

from backend.services.library import UndoError


def test_creation_undo_refuses_reused_album_id(services):
    library = services.library
    old = library.create_album("Same name")
    library.delete_album(old["album_id"])
    replacement = library.create_album("Same name")
    assert old["album_id"] == replacement["album_id"]
    with pytest.raises(UndoError):
        library.undo(old["audit_id"])
    assert library.albums()[0]["name"] == "Same name"
    assert library.undo(replacement["audit_id"])["ok"] is True


def test_creation_undo_preserves_subsequent_changes(services, lib):
    library = services.library
    original = library.create_album("First")
    library.add_to_album(original["album_id"], [lib.media()])
    with pytest.raises(UndoError):
        library.undo(original["audit_id"])
    assert library.albums()[0]["item_count"] == 1
