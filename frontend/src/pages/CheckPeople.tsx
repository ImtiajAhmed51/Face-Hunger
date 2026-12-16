import { Button } from "@/components/primitives/button";
import { ReviewPage, FacePortrait } from "../components/review/ReviewPage";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { number } from "../api";
import { Icon } from "../components/Icon";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { PersonCleanup, type CheckTab } from "../components/PersonCleanup";
import { Empty, ErrorNotice, GallerySkeleton } from "../components/ui";
import { useResource } from "../hooks";

interface Row {
  id: number;
  name: string;
  named: boolean;
  face_id: number | null;
  face_count: number;
  top: { person_id: number; name: string; face_id: number | null; face_count: number; similarity: number; mutual: boolean } | null;
  same: number;
  maybe: number;
  spread: number;
  mixed: boolean;
  merged_in: number;
  needs_check: boolean;
}

type Filter = "check" | "same" | "mixed" | "merged" | "all";
const FILTERS: { key: Filter; label: string; test: (r: Row) => boolean }[] = [
  { key: "check", label: "Needs a check", test: r => r.needs_check },
  { key: "same", label: "Same person elsewhere", test: r => r.same > 0 },
  { key: "mixed", label: "Others inside", test: r => r.mixed },
  { key: "merged", label: "Merged in", test: r => r.merged_in > 0 },
  { key: "all", label: "Everyone", test: () => true },
];
const PAGE = 60;

/** Page state kept for this browser tab, so opening a person and coming back returns to the same place. */
type Saved = { filter: Filter; query: string; openId: number | null; shown: number };
const KEY = "check-people";
function readSaved(): Saved | null {
  try { return JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch { return null; }
}

function likeness(value: number) {
  if (value >= 0.6) return { label: "Looks like the same person", tone: "good" };
  if (value >= 0.45) return { label: "Might be the same person", tone: "maybe" };
  return { label: "Likely someone else", tone: "bad" };
}

/** "Check this person" for everyone: the people most worth a look first, each one's full check inline. */
export function CheckPeople() {
  const list = useResource<{ items: Row[] }>("/people-check");
  const saved = useMemo(readSaved, []);
  const [filter, setFilter] = useState<Filter>(saved?.filter ?? "check");
  const [query, setQuery] = useState(saved?.query ?? "");
  const [openId, setOpenId] = useState<number | null>(saved?.openId ?? null);
  const [shown, setShown] = useState(saved?.shown ?? PAGE);
  useEffect(() => {
    try { sessionStorage.setItem(KEY, JSON.stringify({ filter, query, openId, shown })); } catch { /* nothing kept */ }
  }, [filter, query, openId, shown]);

  const items = list.data?.items ?? [];
  const counts = useMemo(() => Object.fromEntries(FILTERS.map(f => [f.key, items.filter(f.test).length])) as Record<Filter, number>, [items]);
  const rows = useMemo(() => {
    const test = FILTERS.find(f => f.key === filter)!.test;
    const q = query.trim().toLowerCase();
    const picked = items.filter(r => test(r) && (!q || r.name.toLowerCase().includes(q) || String(r.id) === q));
    // Most worth a look first: a clear look-alike (strongest first), then varied faces, then the rest.
    return picked.sort((a, b) => {
      const score = (r: Row) => (r.same > 0 ? 2 + (r.top?.similarity ?? 0) : 0) + (r.mixed ? 1 + r.spread : 0) + (r.merged_in ? 0.01 : 0);
      return filter === "all" ? b.face_count - a.face_count : score(b) - score(a) || b.face_count - a.face_count;
    });
  }, [items, filter, query]);

  const startTab = (r: Row): CheckTab => (r.same > 0 ? "elsewhere" : r.mixed ? "inside" : r.merged_in ? "merged" : "elsewhere");

  const stats = list.data ? (
    <div className="photos-hero-stats" aria-label="People check summary">
      <span className="photos-stat-pill">
        <strong>{number(counts.check)}</strong>
        <span>need a check</span>
      </span>
      <span className="photos-stat-pill">
        <strong>{number(counts.same)}</strong>
        <span>same elsewhere</span>
      </span>
      <span className="photos-stat-pill">
        <strong>{number(counts.mixed)}</strong>
        <span>others inside</span>
      </span>
      {counts.merged > 0 && (
        <span className="photos-stat-pill">
          <strong>{number(counts.merged)}</strong>
          <span>merged</span>
        </span>
      )}
    </div>
  ) : undefined;

  return (
    <ReviewPage
      className="review-hub-page"
      title="Check people"
      stats={stats}
      action={
        <Link className="button small" to="/people">
          <Icon name="people" size={15} />
          People
        </Link>
      }
      rail={
        <MediaFilterRail
          label="Show people"
          selected={filter}
          choices={FILTERS.map(f => ({
            key: f.key,
            label: `${f.label}${list.data ? ` (${number(counts[f.key])})` : ""}`,
            icon: f.key === "merged" ? "merge" : "people",
          }))}
          onSelect={key => { setFilter(key as Filter); setShown(PAGE); }}
        />
      }
    >
      <div className="collection-filters check-toolbar">
        <label className="input-icon check-search-pill">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Find a person"
            value={query}
            onChange={e => { setQuery(e.target.value); setShown(PAGE); }}
            aria-label="Find a person"
          />
          {query && (
            <Button
              type="button"
              className="icon-button check-search-clear"
              aria-label="Clear search"
              onClick={() => { setQuery(""); setShown(PAGE); }}
            >
              <Icon name="close" size={14} />
            </Button>
          )}
        </label>
        {list.data && (
          <span className="people-count-pill">
            {number(rows.length)} {rows.length === 1 ? "person" : "people"}
          </span>
        )}
      </div>

      {list.loading && !list.data && <GallerySkeleton label="Checking people" />}
      {list.error && <ErrorNotice error={list.error} retry={list.reload} />}
      {!list.error && list.data && rows.length === 0 && (
        <Empty
          icon="people"
          title={filter === "check" ? "Nothing to check" : "No one here"}
          description={filter === "check" ? "No one looks like someone else, and no one has very varied faces." : "No people match."}
        />
      )}

      <div className="collection check-list">
        {rows.slice(0, shown).map(r => {
          const open = openId === r.id;
          const like = r.top ? likeness(r.top.similarity) : null;
          const panelId = `check-person-panel-${r.id}`;
          return (
            <article key={r.id} className={`quick-review check-person-card${open ? " is-open" : ""}`}>
              <button
                type="button"
                className="check-person-trigger"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpenId(open ? null : r.id)}
              >
                <span className="check-person-avatar"><FacePortrait id={r.face_id} /></span>
                <span className="check-person-meta">
                  <strong>{r.name}</strong>
                  <small>{number(r.face_count)} faces</small>
                </span>
                <span className="inline-actions check-person-badges">
                  {r.top && r.same > 0 && (
                    <span className="person-token has-avatar" title={like?.label}>
                      <span className="person-token-avatar"><FacePortrait id={r.top.face_id} /></span>
                      <span>{r.top.name} · {Math.round(r.top.similarity * 100)}%{r.same > 1 ? ` · +${r.same - 1}` : ""}</span>
                    </span>
                  )}
                  {r.mixed && <span className="badge">Others inside?</span>}
                  {r.merged_in > 0 && <span className="badge">{r.merged_in} merged</span>}
                  {!r.same && !r.mixed && !r.merged_in && <span className="muted small-text">Looks fine</span>}
                </span>
                <span className="check-person-chevron" aria-hidden="true">
                  <Icon name="chevronRight" size={16} />
                </span>
              </button>
              {open && (
                <div id={panelId} className="collection check-person-body">
                  <PersonCleanup personId={r.id} name={r.name} onChanged={list.reload} startTab={startTab(r)} title={r.name} />
                  <div className="check-person-footer">
                    <Link className="button small" to={`/people/${r.id}`}>
                      Open {r.name}
                      <Icon name="arrow" size={14} />
                    </Link>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>
      {rows.length > shown && (
        <div className="unknown-more-row">
          <Button type="button" className="button" onClick={() => setShown(n => n + PAGE)}>
            Show more ({number(rows.length - shown)} left)
          </Button>
        </div>
      )}
    </ReviewPage>
  );
}
