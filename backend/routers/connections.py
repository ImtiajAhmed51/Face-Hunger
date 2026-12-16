"""People connections graph (read-only): who appears together in photos and videos."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, HTTPException

from ..deps import db

router = APIRouter()


@router.get("/api/people-graph")
def people_graph(min_together: int = 3, max_people: int = 60, named_only: bool = False,
                 confirmed_only: bool = False, focus: Optional[int] = None,
                 media: Literal["all", "photos", "videos"] = "all"):
    """People (nodes) and how often each two appear together (links). See backend/people_graph.py
    for the counting rules. Nothing is changed."""
    from ..people_graph import graph
    if focus is not None and not db.one("SELECT 1 AS x FROM people WHERE id=?", (focus,)):
        raise HTTPException(404, "Person not found")
    with db.connect() as conn:
        return graph(conn, min_together=max(1, min(int(min_together), 1000)), max_people=max(2, min(int(max_people), 200)),
                     named_only=named_only, confirmed_only=confirmed_only, focus=focus, media=media)


@router.get("/api/people-graph/pair")
def people_graph_pair(a: int, b: int, confirmed_only: bool = False, limit: int = 24,
                      media: Literal["all", "photos", "videos"] = "all"):
    """One connection: how often, on how many days, first and last time, and the clearest pictures."""
    from ..people_graph import pair
    if a == b:
        raise HTTPException(400, "Choose two different people")
    with db.connect() as conn:
        return pair(conn, a, b, confirmed_only=confirmed_only, limit=max(1, min(int(limit), 100)), media=media)
