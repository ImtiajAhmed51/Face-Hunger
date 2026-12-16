"""Pages of one hybrid search must agree: the same total on every page, and pages that join up into one
ranked list (no result twice, none skipped). The search page loads pages as you scroll; when the total
changed from page to page (it used to be 3 × page × limit), the results grid kept resizing and crashed."""
import pytest

from backend.services import search as search_mod


@pytest.fixture
def ranked_library(lib, services, monkeypatch):
    ids = [lib.media(captured_at=f"2024-01-{d % 28 + 1:02d}T10:00:00") for d in range(40)]
    lib.refresh()
    order = sorted(ids, key=lambda i: ((i * 37) % 101, i))     # a fixed "most similar first" order

    # A vector index returns the top-`want` most similar items, like the real ANN search.
    monkeypatch.setattr(search_mod.HybridSearch, "_text_vector", lambda self, text: (object(), None, None))
    monkeypatch.setattr(search_mod.HybridSearch, "_ranked_from_space",
                        lambda self, space, vec, allowed, want, broad=None: [(m, 1 - r / 1000) for r, m in enumerate(order[:want])])
    monkeypatch.setattr(search_mod, "CANDIDATE_POOL", 25, raising=False)      # smaller than the library, so the pool is the limit
    return ids


def _page(services, page, limit=10):
    return services.search.run({"text": "beach", "page": page, "limit": limit})


def test_every_page_reports_the_same_total(ranked_library, services):
    totals = {_page(services, p)["total"] for p in range(1, 6)}
    assert totals == {25}


def test_pages_join_into_one_list_without_repeats_or_gaps(ranked_library, services):
    first = _page(services, 1)
    total, seen = first["total"], []
    for p in range(1, (total + 9) // 10 + 1):
        seen += [i["id"] for i in _page(services, p)["items"]]
    assert len(seen) == total == len(set(seen))
    assert _page(services, (total + 9) // 10 + 1)["items"] == []          # past the end: nothing, no error


def test_page_size_does_not_change_the_order(ranked_library, services):
    big = [i["id"] for i in _page(services, 1, limit=25)["items"]]
    small = [i["id"] for p in (1, 2, 3) for i in _page(services, p, limit=10)["items"]][:25]
    assert big == small


def test_every_page_asks_for_the_same_candidates(lib, services, monkeypatch):
    """The root cause: the candidate depth used to grow with the page number (3 × page × limit), so each
    page ranked a different pool. It must not depend on which page is asked for."""
    asked = []
    monkeypatch.setattr(search_mod.HybridSearch, "_text_vector", lambda self, text: (object(), None, None))
    monkeypatch.setattr(search_mod.HybridSearch, "_ranked_from_space",
                        lambda self, space, vec, allowed, want, broad=None: asked.append(want) or [])
    for page in (1, 2, 3):
        services.search.run({"text": "beach", "page": page, "limit": 200})
    assert len(set(asked)) == 1, asked
