"""Read-only insights about people (Phase C): the person timeline (and, in C3, frequently together)."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..deps import db

router = APIRouter()


@router.get("/api/people/{person_id}/timeline")
def person_timeline(person_id: int):
    """When this person appears, year by year and month by month, with reliable and guessed dates
    kept apart, a face for each year, gaps, and the events they are in. Nothing is changed."""
    from ..person_timeline import cached
    with db.connect() as conn:
        result = cached(conn, person_id)
    if result is None:
        raise HTTPException(404, "Person not found")
    return result


@router.get("/api/together")
def together_list(kind: str = "pairs", min_days: int = 1, named_only: bool = False, confirmed_only: bool = False,
                  offset: int = 0, limit: int = 30):
    """People who appear together most: pairs, or groups of 3-4 (``kind=groups``), with photos, videos,
    distinct reliable days, first/last reliable dates and sample pictures. See backend/together.py for
    the counting rules. Nothing is changed."""
    from ..together import listing
    if kind not in ("pairs", "groups"):
        raise HTTPException(400, "kind must be pairs or groups")
    with db.connect() as conn:
        return listing(conn, kind=kind, min_days=max(0, min(int(min_days), 10_000)), named_only=named_only,
                       confirmed_only=confirmed_only, offset=max(0, int(offset)), limit=max(1, min(int(limit), 100)))


@router.get("/api/together/detail")
def together_detail(people: str, confirmed_only: bool = False, samples: int = 24):
    """One pair or group: the counts and the clearest pictures of them together."""
    from ..together import detail
    try:
        ids = [int(x) for x in people.split(",") if x.strip()]
    except ValueError as exc:
        raise HTTPException(400, "people must be ids separated by commas") from exc
    if len(set(ids)) < 2 or len(set(ids)) > 4:
        raise HTTPException(400, "Choose 2 to 4 different people")
    with db.connect() as conn:
        return detail(conn, ids, confirmed_only=confirmed_only, samples=max(1, min(int(samples), 100)))


@router.get("/api/people/{person_id}/together")
def person_together(person_id: int, min_days: int = 1, confirmed_only: bool = False, limit: int = 20):
    """Who this person is most often seen with ("Often seen with"). Nothing is changed."""
    from ..together import for_person
    if not db.one("SELECT 1 AS x FROM people WHERE id=?", (person_id,)):
        raise HTTPException(404, "Person not found")
    with db.connect() as conn:
        return for_person(conn, person_id, min_days=max(0, int(min_days)), confirmed_only=confirmed_only,
                          limit=max(1, min(int(limit), 100)))
