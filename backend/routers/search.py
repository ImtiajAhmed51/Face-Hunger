"""Search API routes: query parsing, hybrid search and saved searches."""

from __future__ import annotations

import calendar
import json
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, HTTPException, Request

from ..deps import db, models, services
from ..schemas import HybridSearchBody, ParseSearchBody, SavedSearchBody, SavedSearchRunBody
from ..services.presenters import _now, _require_csrf

router = APIRouter()

MONTHS = {name.lower(): i for i, name in enumerate(calendar.month_name) if name}
MONTHS.update({name.lower(): i for i, name in enumerate(calendar.month_abbr) if name})
DATE_PREPOSITIONS = {"in", "from", "during", "on", "since", "after", "before", "until"}
STOPWORDS = {"a", "an", "the", "of", "with", "and", "or", "at", "to", "in", "on", "me", "my"}


def _year(token: str) -> Optional[int]:
    if token.isdigit() and len(token) == 4 and 1900 <= int(token) <= 2100:
        return int(token)
    return None


# Northern-hemisphere meteorological seasons (documented in DECISIONS: no location-based guess).
SEASONS = {"spring": (3, 5), "summer": (6, 8), "autumn": (9, 11), "fall": (9, 11), "winter": (12, 2)}


def _season_range(season: str, year: int) -> tuple[str, str]:
    start, end = SEASONS[season]
    end_year = year + 1 if end < start else year  # winter 2023 = Dec 2023 - Feb 2024
    return f"{year:04d}-{start:02d}-01", f"{end_year:04d}-{end:02d}-{calendar.monthrange(end_year, end)[1]:02d}"


def _month_range(year: int, month: int) -> tuple[str, str]:
    last = calendar.monthrange(year, month)[1]
    return f"{year:04d}-{month:02d}-01", f"{year:04d}-{month:02d}-{last:02d}"


def parse_dates(tokens: list[str], today: date) -> tuple[Optional[str], Optional[str], list[bool]]:
    """Return (date_from, date_to, consumed-mask) for natural date phrases."""
    used = [False] * len(tokens)
    lower = [t.lower().strip(",.") for t in tokens]
    date_from = date_to = None

    def span(start: str, end: str, preposition: Optional[str]):
        nonlocal date_from, date_to
        if preposition in ("since", "after", "from"):
            date_from = start
        elif preposition in ("before", "until"):
            date_to = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
        else:
            date_from, date_to = start, end

    i = 0
    while i < len(lower):
        prep = lower[i - 1] if i > 0 and lower[i - 1] in DATE_PREPOSITIONS and not used[i - 1] else None
        word, nxt = lower[i], lower[i + 1] if i + 1 < len(lower) else ""
        matched = 0
        if word in ("today", "yesterday"):
            d = today if word == "today" else today - timedelta(days=1)
            span(d.isoformat(), d.isoformat(), prep)
            matched = 1
        elif word in ("last", "this") and nxt in ("year", "month", "week"):
            if nxt == "year":
                y = today.year - (word == "last")
                span(f"{y}-01-01", f"{y}-12-31", prep)
            elif nxt == "month":
                first = today.replace(day=1)
                ref = (first - timedelta(days=1)).replace(day=1) if word == "last" else first
                span(*_month_range(ref.year, ref.month), prep)
            else:
                monday = today - timedelta(days=today.weekday())
                start = monday - timedelta(days=7) if word == "last" else monday
                span(start.isoformat(), (start + timedelta(days=6)).isoformat(), prep)
            matched = 2
        elif word in ("last", "this") and nxt in SEASONS:
            year = today.year - (word == "last")
            span(*_season_range(nxt, year), prep)
            matched = 2
        elif word in SEASONS:
            y = _year(nxt)
            # A bare season means the most recent one that has started.
            year = y or (today.year if date.fromisoformat(_season_range(word, today.year)[0]) <= today else today.year - 1)
            span(*_season_range(word, year), prep)
            matched = 2 if y else 1
        elif word in MONTHS and len(word) >= 3:
            y = _year(nxt)
            month = MONTHS[word]
            year = y or (today.year if month <= today.month else today.year - 1)
            span(*_month_range(year, month), prep)
            matched = 2 if y else 1
        elif _year(word):
            span(f"{word}-01-01", f"{word}-12-31", prep)
            matched = 1
        if matched:
            for j in range(i, i + matched):
                used[j] = True
            if prep:
                used[i - 1] = True
            i += matched
        else:
            i += 1
    return date_from, date_to, used


def _match_people_spans(tokens: list[str], used: list[bool], database=None) -> list[tuple[int, int, int]]:
    """Greedy longest-phrase match of person names (up to 3 words), then single-word partials.
    Returns (person id, first token, width) in query order and marks the tokens used."""
    database = database if database is not None else db
    spans: list[tuple[int, int, int]] = []
    i = 0
    while i < len(tokens):
        if used[i]:
            i += 1
            continue
        hit = None
        for width in (3, 2, 1):
            if i + width > len(tokens) or any(used[i:i + width]):
                continue
            phrase = " ".join(tokens[i:i + width]).lower()
            row = database.one("SELECT id FROM people WHERE lower(name)=? AND face_count>0 LIMIT 1", (phrase,))
            if row:
                hit = (row["id"], width)
                break
        if hit is None:
            lower = tokens[i].lower()
            if len(lower) > 2 and lower not in STOPWORDS and lower not in KEYWORDS:
                rows = database.all(
                    "SELECT id FROM people WHERE face_count>0 AND lower(name) LIKE ? ORDER BY face_count DESC LIMIT 3",
                    (f"%{lower}%",),
                )
                if len(rows) == 1:
                    hit = (rows[0]["id"], 1)
        if hit:
            spans.append((hit[0], i, hit[1]))
            for j in range(i, i + hit[1]):
                used[j] = True
            i += hit[1]
        else:
            i += 1
    return spans


def _match_people(tokens: list[str], used: list[bool], database=None) -> tuple[list[int], list[bool]]:
    """Person ids in query order (kept for callers that only need the ids)."""
    people: list[int] = []
    for pid, _, _ in _match_people_spans(tokens, used, database):
        if pid not in people:
            people.append(pid)
    return people, used


# Words the parser understands (never treated as part of a name).
NEGATIONS = {"not", "without", "except", "excluding", "minus", "but-not"}
TOGETHER_WORDS = {"and", "all", "together", "&", "+", "plus"}
EITHER_WORDS = {"or", "any", "either"}
ALONE_PHRASES = [("by", "himself"), ("by", "herself"), ("by", "themselves"), ("on", "his", "own"), ("on", "her", "own"),
                 ("on", "their", "own")]
NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10}
PEOPLE_NOUNS = {"people", "persons", "faces", "person", "face"}
KEYWORDS = NEGATIONS | TOGETHER_WORDS | EITHER_WORDS | {"alone", "solo", "group", "groups", "photo", "photos", "video", "videos",
                                                        "but", "with"} | PEOPLE_NOUNS


def _number(token: str) -> Optional[int]:
    t = token.lower().rstrip("+")
    if t.isdigit() and 0 < int(t) <= 50:
        return int(t)
    return NUMBER_WORDS.get(t)


def _date_label(date_from: Optional[str], date_to: Optional[str]) -> Optional[str]:
    if not date_from and not date_to:
        return None
    if date_from and date_to:
        if date_from[5:] == "01-01" and date_to[5:] == "12-31" and date_from[:4] == date_to[:4]:
            return date_from[:4]
        if date_from[:7] == date_to[:7] and date_from[8:] == "01":
            return f"{calendar.month_abbr[int(date_from[5:7])]} {date_from[:4]}"
        return f"{date_from} – {date_to}"
    return f"from {date_from}" if date_from else f"until {date_to}"


def parse_query(query: str, today: Optional[date] = None, database=None) -> dict:
    """Free text -> structured search. Names typed together mean *together* ("Lia Anik" = both in the
    picture); "or" means either; "not / without / except / but not" excludes the names after it; "alone",
    "N people", "group" filter by how many clear faces are in the picture. ``understood_as`` lists the
    interpretation as chips the user can remove. Explicit /api/search/hybrid bodies are unaffected."""
    database = database if database is not None else db
    tokens = query.strip().replace(",", " , ").split()
    date_from, date_to, used = parse_dates(tokens, today or date.today())
    lower = [t.lower() for t in tokens]
    kind = None
    either = together = False
    faces_min = faces_max = None
    alone = False
    notes: list[str] = []
    # "but not" -> one negation word
    for i in range(len(tokens) - 1):
        if not used[i] and lower[i] == "but" and lower[i + 1] in NEGATIONS:
            used[i] = True
    for i, word in enumerate(lower):
        if used[i]:
            continue
        if word in EITHER_WORDS:
            either, used[i] = True, True
        elif word in TOGETHER_WORDS:
            together, used[i] = True, True
        elif word in ("photo", "photos", "picture", "pictures", "pics") and kind is None:
            kind, used[i] = ("photo" if word.startswith("photo") else None), True
        elif word in ("video", "videos"):
            kind, used[i] = "video", True
        elif word in ("alone", "solo"):
            alone, used[i] = True, True
        elif word in ("group", "groups") and faces_min is None:
            faces_min, used[i] = 3, True
            if i + 1 < len(lower) and lower[i + 1] in ("photo", "photos", "shot", "shots", "picture", "pictures"):
                used[i + 1] = True
                kind = kind or ("photo" if lower[i + 1].startswith("photo") else None)
    for phrase in ALONE_PHRASES:
        for i in range(len(lower) - len(phrase) + 1):
            if tuple(lower[i:i + len(phrase)]) == phrase and not any(used[i:i + len(phrase)]):
                alone = True
                for j in range(i, i + len(phrase)):
                    used[j] = True
    # counts: "3 people", "three people", "at least 3 people", "3+ people", "more than 3 people"
    for i, word in enumerate(lower):
        n = _number(word)
        if n is None or used[i] or i + 1 >= len(lower) or lower[i + 1] not in PEOPLE_NOUNS:
            continue
        before = lower[max(0, i - 2):i]
        if word.endswith("+") or before[-2:] == ["at", "least"]:
            faces_min, faces_max = n, None
        elif before[-2:] == ["more", "than"]:
            faces_min, faces_max = n + 1, None
        elif before[-2:] == ["up", "to"] or before[-2:] == ["at", "most"]:
            faces_min, faces_max = None, n
        else:
            faces_min = faces_max = n
        for j in range(max(0, i - (2 if before[-2:] in (["at", "least"], ["more", "than"], ["up", "to"], ["at", "most"]) else 0)), i + 2):
            used[j] = True
    # names, and whether each one is negated (a negation covers every name after it, until "with")
    negated_at: list[int] = [i for i, w in enumerate(lower) if w in NEGATIONS and not used[i]]
    with_at = [i for i, w in enumerate(lower) if w == "with" and not used[i]]
    for i in negated_at:
        used[i] = True
    spans = _match_people_spans(tokens, used, database)
    people: list[int] = []
    excluded: list[int] = []
    for pid, start, _ in spans:
        neg = [n for n in negated_at if n < start]
        reset = [w for w in with_at if neg and neg[-1] < w < start]
        target = excluded if neg and not reset else people
        if pid not in target and pid not in people + excluded:
            target.append(pid)
    for i in with_at:
        used[i] = True
    if alone:
        if people:
            faces_max = 1 if len(people) == 1 else len(people)
            faces_min = None
        else:
            faces_min = faces_max = 1
    mode = "ANY" if either else "ALL"
    if either and together and len(people) > 1:
        notes.append("Both “and” and “or” were used; showing pictures with any of them. Use the chip to switch.")
    unmatched = [t for t, u in zip(tokens, used) if not u and t != ","]
    text = " ".join(t for t in unmatched if t.lower() not in STOPWORDS or len(unmatched) > 1).strip()
    names = {}
    if people or excluded:
        ids = people + excluded
        names = {r["id"]: (r["name"] or f"Person {r['id']}") for r in database.all(
            f"SELECT id, name FROM people WHERE id IN ({','.join('?' * len(ids))})", tuple(ids))}
    understood: list[dict] = []
    for pid in people:
        understood.append({"key": f"person:{pid}", "type": "person", "id": pid, "label": names.get(pid, f"Person {pid}")})
    if len(people) > 1:
        understood.append({"key": "mode", "type": "mode", "value": mode,
                           "label": "together in the picture" if mode == "ALL" else "any of them"})
    for pid in excluded:
        understood.append({"key": f"not:{pid}", "type": "not_person", "id": pid, "label": f"not {names.get(pid, f'Person {pid}')}"})
    if faces_min is not None or faces_max is not None:
        if alone and people:
            label = "alone" if len(people) == 1 else "only them"
        elif faces_min == faces_max:
            label = "1 person" if faces_min == 1 else f"{faces_min} people"
        elif faces_max is None:
            label = f"{faces_min}+ people"
        else:
            label = f"up to {faces_max} people"
        understood.append({"key": "faces", "type": "faces", "min": faces_min, "max": faces_max, "label": label})
    label = _date_label(date_from, date_to)
    if label:
        understood.append({"key": "date", "type": "date", "label": label, "from": date_from, "to": date_to})
    if kind:
        understood.append({"key": "kind", "type": "kind", "value": kind, "label": "photos" if kind == "photo" else "videos"})
    if text:
        understood.append({"key": "text", "type": "text", "label": f"“{text}”", "value": text})
    return {
        "people": people,
        "mode": mode,
        "exclude_people": excluded,
        "faces_min": faces_min,
        "faces_max": faces_max,
        "date_from": date_from,
        "date_to": date_to,
        "kind": kind,
        "unmatched": unmatched,
        "text": text,
        "understood_as": understood,
        "notes": notes,
    }


@router.post("/api/search/parse")
def parse_search(body: ParseSearchBody, request: Request):
    """Parse a free-form query. The original keys are unchanged; ``filters`` and
    ``embedding_query`` are ready to post to /api/search/hybrid."""
    _require_csrf(request)
    parsed = parse_query(body.query)
    encoder = models.text_encoder()
    parsed["filters"] = {
        "people": parsed["people"], "people_mode": parsed["mode"], "kind": parsed["kind"],
        "date_from": parsed["date_from"], "date_to": parsed["date_to"],
        "exclude_people": parsed["exclude_people"], "faces_min": parsed["faces_min"], "faces_max": parsed["faces_max"],
    }
    parsed["embedding_query"] = {
        "text": parsed["text"],
        "model": encoder.spec.key if encoder else None,
        "available": bool(encoder and parsed["text"]),
    }
    if body.embed and encoder and parsed["text"]:
        parsed["embedding_query"]["vector"] = [round(float(x), 6) for x in encoder.embed_texts([parsed["text"]])[0]]
    return parsed


@router.post("/api/search/hybrid")
def hybrid_search(body: HybridSearchBody, request: Request):
    _require_csrf(request)
    if body.deleted and getattr(request.state, "read_only_viewer", False):
        raise HTTPException(403, "Deleted media is available to the library owner")
    return services().search.run(body.model_dump())


def _saved_row(row: dict) -> dict:
    return {"id": row["id"], "name": row["name"], "query": json.loads(row["query"]),
            "created_at": row["created_at"], "last_run_at": row["last_run_at"], "run_count": row["run_count"],
            "is_collection": bool(row["is_collection"])}


@router.get("/api/search/saved")
def list_saved_searches():
    return {"items": [_saved_row(r) for r in db.all("SELECT * FROM saved_searches ORDER BY name COLLATE NOCASE, id")]}


@router.post("/api/search/saved")
def create_saved_search(body: SavedSearchBody, request: Request):
    _require_csrf(request)
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "name required")
    query = body.query.model_dump(exclude={"page", "limit"}, exclude_none=True)
    if not query.get("expansions"):
        query.pop("expansions", None)
    with db.connect() as conn:
        sid = conn.execute("INSERT INTO saved_searches(name, query) VALUES (?,?)", (name, json.dumps(query))).lastrowid
    return _saved_row(db.one("SELECT * FROM saved_searches WHERE id=?", (sid,)))


@router.delete("/api/search/saved/{search_id}")
def delete_saved_search(search_id: int, request: Request):
    _require_csrf(request)
    with db.connect() as conn:
        if not conn.execute("DELETE FROM saved_searches WHERE id=? AND is_collection=0", (search_id,)).rowcount:
            if conn.execute("SELECT 1 FROM saved_searches WHERE id=? AND is_collection=1", (search_id,)).fetchone():
                raise HTTPException(409, "Remove this smart collection from Albums")
            raise HTTPException(404, "Saved search not found")
    return {"ok": True}


@router.post("/api/search/saved/{search_id}/run")
def run_saved_search(search_id: int, request: Request, body: Optional[SavedSearchRunBody] = None):
    _require_csrf(request)
    row = db.one("SELECT * FROM saved_searches WHERE id=?", (search_id,))
    if not row:
        raise HTTPException(404, "Saved search not found")
    query = HybridSearchBody(**json.loads(row["query"])).model_dump()
    if body is not None:
        query.update(page=body.page, limit=body.limit)
    with db.connect() as conn:
        conn.execute("UPDATE saved_searches SET last_run_at=?, run_count=run_count+1 WHERE id=?", (_now(), search_id))
    return {**services().search.run(query), "saved_search": _saved_row(db.one("SELECT * FROM saved_searches WHERE id=?", (search_id,)))}
