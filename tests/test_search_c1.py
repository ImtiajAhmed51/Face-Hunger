"""Phase C1 search: the query parser, the people-count filter, explanations, and compatibility.

Explicit /api/search/hybrid bodies (and saved searches, which store those bodies) must mean exactly
what they meant before; only free-text parsing gained new understanding.
"""
from datetime import date

import pytest

from backend.routers.search import parse_query

TODAY = date(2026, 11, 19)


@pytest.fixture
def people(lib):
    ids = {}
    for name in ("Lia", "Anik", "Moni", "Sunny Leone", "Mary Ann", "Labony"):
        ids[name] = lib.person(name)
        lib.faces_of(name.lower().replace(" ", ""), ids[name], 1)
    lib.refresh()
    return ids


def P(q, services):
    return parse_query(q, today=TODAY, database=services.db)


# -- parser table: (query, include, mode, exclude, faces_min, faces_max, kind, text) -----------------
CASES = [
    ("Lia", ["Lia"], "ALL", [], None, None, None, ""),
    ("Lia Anik", ["Lia", "Anik"], "ALL", [], None, None, None, ""),
    ("Lia Anik beach", ["Lia", "Anik"], "ALL", [], None, None, None, "beach"),
    ("Lia and Anik", ["Lia", "Anik"], "ALL", [], None, None, None, ""),
    ("Lia & Anik", ["Lia", "Anik"], "ALL", [], None, None, None, ""),
    ("Lia, Anik, Moni", ["Lia", "Anik", "Moni"], "ALL", [], None, None, None, ""),
    ("Lia together with Anik", ["Lia", "Anik"], "ALL", [], None, None, None, ""),
    ("Lia or Anik beach", ["Lia", "Anik"], "ANY", [], None, None, None, "beach"),
    ("either Lia or Anik", ["Lia", "Anik"], "ANY", [], None, None, None, ""),
    ("Lia but not Anik", ["Lia"], "ALL", ["Anik"], None, None, None, ""),
    ("photos with Lia but not Anik", ["Lia"], "ALL", ["Anik"], None, None, "photo", ""),
    ("Lia without Anik", ["Lia"], "ALL", ["Anik"], None, None, None, ""),
    ("Lia not Anik 2023", ["Lia"], "ALL", ["Anik"], None, None, None, ""),
    ("Lia except Anik and Moni", ["Lia"], "ALL", ["Anik", "Moni"], None, None, None, ""),
    ("Lia excluding Moni beach", ["Lia"], "ALL", ["Moni"], None, None, None, "beach"),
    ("not Anik", [], "ALL", ["Anik"], None, None, None, ""),
    ("Lia without Anik with Moni", ["Lia", "Moni"], "ALL", ["Anik"], None, None, None, ""),
    ("Anik alone", ["Anik"], "ALL", [], None, 1, None, ""),
    ("Anik solo", ["Anik"], "ALL", [], None, 1, None, ""),
    ("Lia by herself", ["Lia"], "ALL", [], None, 1, None, ""),
    ("Lia and Anik alone", ["Lia", "Anik"], "ALL", [], None, 2, None, ""),
    ("alone at the beach", [], "ALL", [], 1, 1, None, "at the beach"),
    ("3 people at a wedding", [], "ALL", [], 3, 3, None, "at a wedding"),
    ("three people", [], "ALL", [], 3, 3, None, ""),
    ("at least 4 people", [], "ALL", [], 4, None, None, ""),
    ("5+ people", [], "ALL", [], 5, None, None, ""),
    ("more than 2 people", [], "ALL", [], 3, None, None, ""),
    ("up to 2 people", [], "ALL", [], None, 2, None, ""),
    ("group photos 2016", [], "ALL", [], 3, None, "photo", ""),
    ("Lia group photo", ["Lia"], "ALL", [], 3, None, "photo", ""),
    ("videos of Sunny Leone", ["Sunny Leone"], "ALL", [], None, None, "video", ""),
    ("Sunny Leone photos 2024", ["Sunny Leone"], "ALL", [], None, None, "photo", ""),
    ("Mary Ann and Lia", ["Mary Ann", "Lia"], "ALL", [], None, None, None, ""),
    ("beach", [], "ALL", [], None, None, None, "beach"),
    ("birthday cake", [], "ALL", [], None, None, None, "birthday cake"),
    ("Lia and Anik or Moni", ["Lia", "Anik", "Moni"], "ANY", [], None, None, None, ""),
]


@pytest.mark.parametrize("query,inc,mode,exc,fmin,fmax,kind,text", CASES, ids=[c[0] for c in CASES])
def test_parser_table(people, services, query, inc, mode, exc, fmin, fmax, kind, text):
    r = P(query, services)
    assert r["people"] == [people[n] for n in inc]
    assert r["mode"] == mode
    assert r["exclude_people"] == [people[n] for n in exc]
    assert (r["faces_min"], r["faces_max"]) == (fmin, fmax)
    assert r["kind"] == kind
    assert r["text"] == text


def test_dates_still_parsed_and_labelled(people, services):
    r = P("Lia not Anik 2023", services)
    assert (r["date_from"], r["date_to"]) == ("2023-01-01", "2023-12-31")
    assert {"key": "date", "type": "date", "label": "2023", "from": "2023-01-01", "to": "2023-12-31"} in r["understood_as"]


def test_understood_as_chips_cover_every_part(people, services):
    r = P("photos with Lia but not Anik 2023 beach", services)
    assert [c["type"] for c in r["understood_as"]] == ["person", "not_person", "date", "kind", "text"]
    assert [c["label"] for c in r["understood_as"]] == ["Lia", "not Anik", "2023", "photos", "“beach”"]
    r = P("Lia Anik", services)
    assert {"key": "mode", "type": "mode", "value": "ALL", "label": "together in the picture"} in r["understood_as"]
    r = P("Lia or Anik", services)
    assert next(c for c in r["understood_as"] if c["type"] == "mode")["label"] == "any of them"
    assert next(c for c in P("Anik alone", services)["understood_as"] if c["type"] == "faces")["label"] == "alone"
    assert next(c for c in P("3 people", services)["understood_as"] if c["type"] == "faces")["label"] == "3 people"


def test_mixed_and_or_is_flagged(people, services):
    r = P("Lia and Anik or Moni", services)
    assert r["notes"] and "any of them" in r["notes"][0]


def test_parse_endpoint_returns_ready_filters(people, client):
    r = client.post("/api/search/parse", json={"query": "Lia but not Anik 3 people"}).json()
    f = r["filters"]
    assert f["people"] == [people["Lia"]] and f["exclude_people"] == [people["Anik"]]
    assert (f["faces_min"], f["faces_max"], f["people_mode"]) == (3, 3, "ALL")


# -- the people-count filter, against ground truth --------------------------------------------------------
@pytest.fixture
def scenes(lib, people):
    lia, anik = people["Lia"], people["Anik"]
    out = {}
    m = out["lia_alone"] = lib.media()
    lib.face(m, lib.vector("lia"), lia, quality=0.9)
    lib.face(m, lib.vector("stranger"), None, quality=0.2)          # blurry stranger in the background
    m = out["lia_anik"] = lib.media()
    lib.face(m, lib.vector("lia"), lia, quality=0.9)
    lib.face(m, lib.vector("anik"), anik, quality=0.9)
    m = out["three"] = lib.media()
    for name in ("lia", "x1", "x2"):
        lib.face(m, lib.vector(name), lia if name == "lia" else None, quality=0.8)
    v = out["video"] = lib.media("video")
    lib.face(v, lib.vector("lia"), lia, quality=0.9, timestamp=1.0)    # Lia alone at 1 s,
    lib.face(v, lib.vector("anik"), anik, quality=0.9, timestamp=5.0)  # Anik alone at 5 s: max 1 per frame
    lib.refresh()
    return out


def _ids(client, **body):
    return {i["id"] for i in client.post("/api/search/hybrid", json={"limit": 200, **body}).json()["items"]}


def test_faces_filter_matches_ground_truth(scenes, client, people):
    lia = people["Lia"]
    assert {scenes["lia_alone"], scenes["video"]} <= _ids(client, people=[lia], faces_max=1)
    assert scenes["lia_anik"] not in _ids(client, people=[lia], faces_max=1)
    assert _ids(client, faces_min=3, faces_max=3) == {scenes["three"]}
    assert scenes["lia_anik"] in _ids(client, faces_min=2, faces_max=2)
    assert scenes["video"] not in _ids(client, faces_min=2)                 # never two in one frame
    assert scenes["three"] in _ids(client, faces_min=3)


def test_but_not_returns_nothing_with_the_excluded_person(scenes, client, people):
    parsed = client.post("/api/search/parse", json={"query": "Lia but not Anik"}).json()["filters"]
    got = _ids(client, **{k: v for k, v in parsed.items() if v is not None})
    assert scenes["lia_anik"] not in got and scenes["lia_alone"] in got


def test_explanations_say_why(scenes, client, people, services):
    with services.db.connect() as conn:
        conn.execute("UPDATE media SET captured_at='2024-01-01T10:00:00', date_source='mtime' WHERE id=?", (scenes["lia_alone"],))
        conn.execute("UPDATE media SET captured_at='2024-02-01T10:00:00', date_source='exif' WHERE id=?", (scenes["lia_anik"],))
    items = {i["id"]: i for i in client.post("/api/search/hybrid", json={"people": [people["Lia"]], "limit": 50}).json()["items"]}
    alone, both = items[scenes["lia_alone"]]["why"], items[scenes["lia_anik"]]["why"]
    assert alone["people"] == [{"id": people["Lia"], "name": "Lia"}] and alone["faces"] == 1
    assert alone["date"]["reliable"] is False and both["date"]["reliable"] is True
    assert both["faces"] == 2


# -- compatibility -------------------------------------------------------------------------------------------
def test_explicit_body_without_mode_still_means_any(scenes, client, people):
    """people_mode defaults to ANY for explicit API bodies, exactly as before Phase C."""
    lia_or_anik = _ids(client, people=[people["Lia"], people["Anik"]])
    assert scenes["video"] in lia_or_anik and scenes["lia_alone"] in lia_or_anik


def test_saved_search_keeps_its_meaning(scenes, client, people):
    body = {"people": [people["Lia"], people["Anik"]]}                     # saved before Phase C: means ANY
    saved = client.post("/api/search/saved", json={"name": "old", "query": body}).json()
    ran = {i["id"] for i in client.post(f"/api/search/saved/{saved['id']}/run", json={"page": 1, "limit": 200}).json()["items"]}
    assert ran == _ids(client, **body)
    assert saved["query"].get("people_mode", "ANY") == "ANY"


def test_new_fields_are_optional_and_validated(client):
    assert client.post("/api/search/hybrid", json={"faces_min": -1}).status_code == 422
    assert client.post("/api/search/hybrid", json={"faces_max": 99}).status_code == 422


def test_assistant_rewrite_keeps_exclusions(people, services):
    rewritten = services.assistant.rewrite("Lia but not Anik at the beach", use_model=False) if hasattr(services, "assistant") else None
    if rewritten is None:
        pytest.skip("assistant service not wired in this build")
    assert rewritten["filters"]["exclude_people"] == [people["Anik"]]
    q = services.assistant.hybrid_query(rewritten)
    assert q["exclude_people"] == [people["Anik"]]
