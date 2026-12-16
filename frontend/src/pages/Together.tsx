import { Icon } from "../components/Icon";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { Button } from "@/components/primitives/button";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { number, queryString, request } from "../api";
import { TogetherCard, type TogetherEntry } from "../components/Together";
import { Empty, ErrorNotice, GallerySkeleton } from "../components/ui";

type Kind = "pairs" | "groups";
const PAGE = 20;
function read<T>(key: string, fallback: T): T {
  try { const v = sessionStorage.getItem(`together:${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}

/** Frequently together, as lists: pairs, and groups of 3 or 4. (The graph is a separate page: People connections.) */
export function Together() {
  const [kind, setKind] = useState<Kind>(() => read("kind", "pairs"));
  const [minDays, setMinDays] = useState<number>(() => read("min", 2));
  const [namedOnly, setNamedOnly] = useState<boolean>(() => read("named", false));
  const [confirmedOnly, setConfirmedOnly] = useState<boolean>(() => read("confirmed", false));
  const [items, setItems] = useState<TogetherEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    try {
      for (const [k, v] of Object.entries({ kind, min: minDays, named: namedOnly, confirmed: confirmedOnly })) sessionStorage.setItem(`together:${k}`, JSON.stringify(v));
    } catch { /* nothing kept */ }
    setPage(0);
  }, [kind, minDays, namedOnly, confirmedOnly]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    request<{ items: TogetherEntry[]; total: number }>(`/together?${queryString({ kind, min_days: minDays, named_only: namedOnly,
      confirmed_only: confirmedOnly, offset: page * PAGE, limit: PAGE })}`)
      .then((d) => { if (!live) return; setItems((cur) => (page === 0 ? d.items : [...cur, ...d.items])); setTotal(d.total); setError(""); })
      .catch((c) => live && setError(c instanceof Error ? c.message : String(c)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [kind, minDays, namedOnly, confirmedOnly, page, attempt]);

  return (
    <section className="photos-page photos-bento-page people-bento-page together-bento-page">
      <div className="photos-hero-card people-hero-card">
        <div className="photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Together</h1>
            {(!loading || items.length > 0) && (
              <div className="photos-hero-stats">
                <span className="photos-stat-pill">
                  <strong>{number(total)}</strong> {kind === "pairs" ? "Pairs" : "Groups"}
                </span>
                {confirmedOnly && <span className="photos-stat-pill">Confirmed only</span>}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link to="/connections" className="button photos-organize">
              <Icon name="layers" size={16} />
              <span>Connections graph</span>
            </Link>
          </div>
        </div>

        <div className="people-hero-controls">
          <MediaFilterRail label="Show" selected={kind} choices={[
            { key: "pairs", label: "Pairs", icon: "people" },
            { key: "groups", label: "Groups of 3+", icon: "layers" },
          ]} onSelect={key => setKind(key as Kind)} />
          <span className="people-count-pill" role="status">
            {loading && !items.length ? "Loading…" : `${number(total)} ${kind === "pairs" ? "pairs" : "groups"}`}
          </span>
        </div>

        <div className="bento-filter-bar">
          <label className="bento-select-pill">
            <span>At least</span>
            <select aria-label="Together on at least" value={minDays} onChange={(e) => setMinDays(Number(e.target.value))}>
              {[1, 2, 3, 5, 10, 20].map((v) => <option key={v} value={v}>{v} {v === 1 ? "day" : "different days"}</option>)}
            </select>
          </label>
          <label className={`bento-toggle-pill${namedOnly ? " is-on" : ""}`}>
            <input type="checkbox" checked={namedOnly} onChange={(e) => setNamedOnly(e.target.checked)} />
            <span>Named people only</span>
          </label>
          <label className={`bento-toggle-pill${confirmedOnly ? " is-on" : ""}`}>
            <input type="checkbox" checked={confirmedOnly} onChange={(e) => setConfirmedOnly(e.target.checked)} />
            <span>Only faces I confirmed</span>
          </label>
        </div>
      </div>

      <div className="photos-results photos-stage-card tg-stage-card tg-page">
        <p className="tg-mode">
          {confirmedOnly
            ? "Counting only faces you confirmed yourself."
            : "Counting every face placed in a person, by you or by the app. Turn on “Only faces I confirmed” for the stricter count."}
        </p>
        <ErrorNotice error={error} retry={() => setAttempt(n => n + 1)} />
        {loading && !items.length && <GallerySkeleton label="Finding people seen together" />}
        {!loading && !items.length && !error && (
          <Empty icon="people" title="No one at this level" description="Lower “Together on at least”, or turn off the other filters." />
        )}
        {items.length > 0 && (
          <div className="tg-list">{items.map((e) => <TogetherCard key={e.people.map((p) => p.id).join("-")} entry={e} confirmedOnly={confirmedOnly} />)}</div>
        )}
        {items.length < total && (
          <Button type="button" className="button tg-more" disabled={loading} onClick={() => setPage((p) => p + 1)}>
            {loading ? "Loading…" : `Show more (${number(total - items.length)} left)`}
          </Button>
        )}
        <details className="pg-rules">
          <summary>How this is counted</summary>
          <ul>
            <li>People are together when they are in the same photo, or in the same frame of a video (being somewhere in the same video does not count).</li>
            <li>A photo counts once however many faces it has; a video counts once however many frames show them; copies of the same file count once.</li>
            <li>“Days” are different calendar days with a camera date. First and last together use camera dates only; pictures whose date is only a guess are counted separately.</li>
            <li>Faces you rejected or deleted, deleted or missing files, and photos excluded for a person do not count.</li>
            <li>Groups are 3 or 4 people; a group of 3 is left out when it was only ever seen with the same fourth person (that group of 4 is shown instead).</li>
            <li>Pictures with more than 12 recognised people (crowds, counting every face) count for pairs but not for groups, in both counting modes.</li>
            <li>A picture's date is the earliest camera date among its copies. “Only faces I confirmed” uses exactly the same pictures and dates and
              only leaves out faces you did not confirm, so its numbers are never higher than the full count.</li>
          </ul>
        </details>
      </div>
    </section>
  );
}
