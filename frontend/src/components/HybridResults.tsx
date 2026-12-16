import { useMemo, useRef } from "react";
import { number, request } from "../api";
import { useSelection } from "../hooks";
import type { HybridMedia, HybridQuery, HybridResult } from "../types";
import { useWindowedPages } from "../virtual/useWindowedPages";
import { Icon } from "./Icon";
import { SelectLoaded } from "./MediaGrid";
import { SharedMediaGrid } from "./media/SharedMediaGrid";
import { SelectionBar } from "./SelectionBar";
import { Badge, Empty, ErrorNotice } from "./ui";
import { describeWhy } from "../lib/searchChips";

const SIGNAL_LABELS: Record<string, string> = {
  text: "Content",
  similar_media: "Looks similar",
  similar_face: "Same face",
  recency: "Recent",
};

/** Virtualized hybrid-search results with selection and undoable delete. */
export function HybridResults({ query }: { query: HybridQuery }) {
  const key = JSON.stringify(query);
  const windowed = useWindowedPages<HybridMedia>(`hybrid:${key}`, 120, (page, limit, signal) =>
    request<HybridResult>("/search/hybrid", { method: "POST", body: { ...query, page, limit }, signal }));
  const first = windowed.firstPage as HybridResult | undefined;
  const selection = useSelection(key);
  const ids = Array.from(selection.selected);
  const aspects = useResultAspects(windowed, key);

  return (
    <section className="collection" aria-label="Search results">
      <div className="collection-bar photos-summary">
        <div className="inline-actions">
          <SelectLoaded items={windowed.loaded} selection={selection} compact />
          <span className="muted small-text" role="status">
            {windowed.count === 1 ? '1 result' : `${number(windowed.count)} results`}{first ? ` in ${Math.round(first.took_ms)} ms` : ""}
            {ids.length ? ` · ${number(ids.length)} selected` : ""}
          </span>
          <span className="search-signals" aria-label="Signals used">
            {first?.signals.map((signal) => <Badge key={signal} tone="teal">{SIGNAL_LABELS[signal] ?? signal}</Badge>)}
          </span>
        </div>
      </div>
      {first && first.items.length > 0 && <WhySummary items={first.items} />}
      {first?.warnings.map((warning) => (
        <div key={warning} className="search-unmatched" role="status">
          <Icon name="alert" size={18} />
          <div><p>{warning}</p></div>
        </div>
      ))}
      <ErrorNotice error={windowed.error} retry={windowed.reload} />
      {windowed.error && !windowed.count ? null : !windowed.loading && !windowed.count ? (
        <Empty icon="search" title="No moments match just yet"
          description="Try different words, a wider date range, ANY instead of ALL, or fewer people." />
      ) : (
        <SharedMediaGrid compact source={windowed} loading={windowed.loading}
          selection={selection}
          label="Search results"
          aspects={aspects}
          describe={(item) => describeWhy((item as HybridMedia).why)}
        />
      )}
      <SelectionBar ids={ids} onClear={selection.clear} onDeleted={() => windowed.reload()} />
    </section>
  );
}

/**
 * Width/height ratio of every result, in rank order, so search shows the same justified rows as Photos
 * (every picture keeps its shape). Search ranks page by page, so ratios come from the pages loaded so far;
 * results not seen yet take the typical shape of those seen. Ratios are remembered for the whole search and only
 * ever added — never forgotten when a page scrolls out of the loaded window — so rows of results already
 * seen never move, and the layout cannot oscillate (rows → scroll range → pages → rows).
 */
export function useResultAspects(windowed: { count: number; getItem: (index: number) => HybridMedia | undefined }, query: string) {
  const { count, getItem } = windowed;
  const memory = useRef<{ query: string; ratios: Float32Array; known: number }>({ query: "", ratios: new Float32Array(0), known: 0 });
  let m = memory.current;
  if (m.query !== query || m.ratios.length !== count) {
    const ratios = new Float32Array(count);
    if (m.query === query) ratios.set(m.ratios.subarray(0, Math.min(count, m.ratios.length)));
    m = memory.current = { query, ratios, known: m.query === query ? m.known : 0 };
  }
  let added = 0;
  for (let i = 0; i < count; i++) {
    if (m.ratios[i]) continue;
    const item = getItem(i);
    if (item?.width && item.height) { m.ratios[i] = item.width / item.height; added++; }
  }
  if (added) m.known += added;
  const known = m.known;
  // A new array only when something new became known (the grid re-lays out on identity change).
  return useMemo(() => {
    if (!count) return null;
    // Results not seen yet take the typical (median) shape of those seen, so the page height — and the
    // scrollbar — barely change as more pages arrive.
    const seen = Array.from(memory.current.ratios).filter((r) => r > 0).sort((a, b) => a - b);
    const typical = seen.length ? seen[Math.floor(seen.length / 2)] : 0;
    return Float32Array.from(memory.current.ratios, (r) => r || typical);
  }, [query, count, known]);
}

/** What the first page of results has in common, in words (each tile's tooltip has the details). */
function WhySummary({ items }: { items: HybridMedia[] }) {
  const withWhy = items.filter((i) => i.why);
  if (!withWhy.length) return null;
  const guessed = withWhy.filter((i) => i.why!.date && !i.why!.date.reliable).length;
  const faces = withWhy.map((i) => i.why!.faces);
  const lo = Math.min(...faces), hi = Math.max(...faces);
  const people = new Map<number, { name: string; n: number }>();
  for (const i of withWhy) for (const p of i.why!.people ?? []) people.set(p.id, { name: p.name, n: (people.get(p.id)?.n ?? 0) + 1 });
  return (
    <p className="search-why" role="note">
      <Icon name="info" size={14} />
      <span>
        {[...people.values()].map((p) => `${p.name} in ${p.n === withWhy.length ? "all" : p.n} of ${withWhy.length}`).join(" · ")}
        {people.size ? " · " : ""}{lo === hi ? `${lo} clear ${lo === 1 ? "face" : "faces"} each` : `${lo}–${hi} clear faces`}
        {guessed ? ` · ${guessed} with a guessed date` : ""} · hover a picture for why it matched
      </span>
    </p>
  );
}
