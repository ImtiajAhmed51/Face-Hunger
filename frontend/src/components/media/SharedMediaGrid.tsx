import { TileCheck } from "./TileCheck";
import { flushSync } from "react-dom";
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { number, timeLabel } from "../../api";
import { useViewer, type ViewerSource } from "../../contexts/ViewerContext";
import type { useSelection } from "../../hooks";
import { useT } from "../../i18n";
import { useLongPress } from "../../longPress";
import { useLqip } from "../../lqip";
import { groupDays, groupDaysByWidth, layoutJustified, layoutRows, rowAt, scrubMarks, sectionLabel, type DayCount, type Section } from "../../timeline/sections";
import type { Media } from "../../types";
import { compactMediaColumns, gridGeometry, MEDIA_GRID_GAP as GAP } from "../../virtual/geometry";
import { Icon } from "../Icon";
import { Loading, Thumbnail } from "../ui";
import { Scrubber } from "./Scrubber";
import { VideoScrub } from "./VideoScrub";

/** Any ordered, possibly partly loaded list of media; ``useWindowedPages`` results fit as they are. */
export interface MediaListSource extends ViewerSource {
  getItem: (index: number) => Media | undefined;
  onRange: (first: number, last: number) => void;
  refreshing?: boolean;
}

export type Selection = ReturnType<typeof useSelection>;

export const MAX_PHOTOS_COLUMNS = 10;
export const PhotosColumnsContext = createContext<{
  columns?: number;
  updateColumns: (columns: number) => void;
} | null>(null);



const columnsKey = "face-hunger.photos.columns";

export function PhotosGridPreferences({ children }: { children: React.ReactNode }) {
  const [columns, setColumns] = useState<number | undefined>(() => {
    try {
      const saved = Number(localStorage.getItem(columnsKey));
      return Number.isInteger(saved) && saved >= 1 && saved <= MAX_PHOTOS_COLUMNS ? saved : undefined;
    } catch { return undefined; }
  });
  const updateColumns = useCallback((next: number | undefined) => {
    setColumns(next);
    try {
      if (next === undefined) localStorage.removeItem(columnsKey);
      else localStorage.setItem(columnsKey, String(next));
    } catch { /* The in-memory preference still applies. */ }
  }, []);
  return <PhotosColumnsContext.Provider value={{ columns, updateColumns }}>{children}</PhotosColumnsContext.Provider>;
}

const HEADER = 52;

/**
 * The photo grid used on every tab: justified rows (every item keeps its shape), optional date
 * headers with "select the whole day" checkboxes and a year scrubber, virtual scrolling for 100k+
 * items, multi-select (click the check, Cmd/Ctrl-click, Shift-click ranges, press-and-hold on touch)
 * and the shared full-screen viewer.
 *
 * - ``aspects``: width/height per item in list order (from ``?aspects=1``). Without it the grid is
 *   square, so every row height is still known before items load.
 * - ``days``: [day, count] newest first, in list order. Given: sparse days share rows under a ranged
 *   header. Omitted: a flat list without headers.
 * - ``selection``: from ``useSelection``; omit for a read-only grid.
 * - ``onOpen``: defaults to the app-wide viewer over this same list.
 */
export function SharedMediaGrid({ previewRow = false, compact = false, source, aspects, days, selection, onOpen, label, loading = false, layoutPending = false, scrubber = false, describe }: {
  compact?: boolean;
  /** Display a short highlight collection as one full-width row. */
  previewRow?: boolean;
  source: MediaListSource;
  aspects?: ArrayLike<number> | null;
  days?: DayCount[] | null;
  selection?: Selection;
  onOpen?: (index: number, item: Media) => void;
  label: string;
  loading?: boolean;
  /** Wait for the list geometry before showing tile placeholders. */
  layoutPending?: boolean;
  scrubber?: boolean;
  /** Optional tooltip per item (search: why it matched). */
  describe?: (item: Media) => string | undefined;
}) {
  const t = useT();
  const viewer = useViewer();
  const ref = useRef<HTMLDivElement>(null);
  const stickyRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setWidth] = useState(0);
  const width = measuredWidth || 320;
  const [desktop, setDesktop] = useState(() => typeof window !== "undefined" && window.innerWidth >= 1024);
  const [offset, setOffset] = useState(0);
  const [stickyTop, setStickyTop] = useState(0);
  const [scrollPosition, setScrollPosition] = useState(0);
  const current = Math.max(0, scrollPosition + stickyTop - offset);
  const total = layoutPending ? 0 : source.count || (loading ? aspects?.length ?? 0 : 0);
  const waitingForLayout = layoutPending || (loading && total === 0);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    // A page scrollbar that appears when the grid gets taller narrows the grid, which can make it
    // shorter again, the scrollbar goes away... Width flipping back and forth between the same two
    // values settles on the narrower one instead of re-laying out forever.
    const recent: number[] = [];
    const measure = () => {
      setDesktop(window.innerWidth >= 1024);
      const next = node.clientWidth;
      const [older, last] = [recent[recent.length - 2], recent[recent.length - 1]];
      const flipping = older === next && last !== undefined && last !== next && Math.abs(last - next) <= 24;
      recent.push(next);
      if (recent.length > 6) recent.shift();
      setWidth(flipping ? Math.min(last, next) : next);
      setOffset(node.getBoundingClientRect().top + window.scrollY);
      if (stickyRef.current) setStickyTop(parseFloat(getComputedStyle(stickyRef.current).top) || 0);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // Content above the grid that loads later (e.g. a person's video list) moves the grid down without
    // resizing it; re-measure when the page grows or shrinks so rows aren't drawn at the old position.
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [total, !!days]);

  // ---- layout: sections (date groups or one flat list) -> rows with exact heights ----
  const header = days ? (compact ? 38 : HEADER) : 0;
  const tier = width < 600 ? 0 : width < 1100 ? 1 : 2;
  const tileWidth = (compact ? [100, 170, 205] : [116, 170, 200])[tier];
  const targetHeight = (compact ? [115, 200, 238] : [140, 200, 250])[tier];
  // Account for the sidebar and year scrubber when sizing smaller layouts.
  const compactColumns = compactMediaColumns(width, desktop);
  const photosColumns = useContext(PhotosColumnsContext);
  const updateColumns = photosColumns?.updateColumns;
  const fixedColumns = previewRow ? Math.max(1, total) : compact ? photosColumns?.columns ?? compactColumns : undefined;
  const geometry = gridGeometry(width, 0, fixedColumns ? Math.max(1, (width - GAP * (fixedColumns - 1)) / fixedColumns) : tileWidth,
    GAP, 1, 0, fixedColumns);
  const rowHeight = previewRow ? Math.min(300, geometry.rowHeight) : geometry.rowHeight;
  const justified = !previewRow && !!aspects && aspects.length === total;
  const sections = useMemo<Section[]>(() => {
    if (!total) return [];
    if (!days) return [{ key: "all", from: "", to: "", count: total, start: 0 }];
    return justified && aspects ? groupDaysByWidth(days, aspects, width, targetHeight, GAP) : groupDays(days);
  }, [days, total, justified, aspects, width, targetHeight]);
  const { rows, height } = useMemo(() => justified && aspects
    ? layoutJustified(sections, aspects, width, targetHeight, GAP, header, fixedColumns)
    : layoutRows(sections, geometry.columns, rowHeight, header),
    [sections, justified, aspects, width, targetHeight, header, fixedColumns, geometry.columns, rowHeight]);
  const marks = useMemo(() => (days ? scrubMarks(sections, rows) : []), [days, sections, rows]);

  const virtualizer = useWindowVirtualizer({
    count: rows.length,
    estimateSize: (i) => rows[i]?.height ?? geometry.rowHeight,
    overscan: 6,
    scrollMargin: offset,
    initialRect: { width: 1024, height: 900 },
  });
  useEffect(() => { virtualizer.measure(); }, [rows, virtualizer]);
  const visible = virtualizer.getVirtualItems();
  const { onRange } = source;
  useEffect(() => {
    const itemRows = visible.map((v) => rows[v.index]).filter((r) => r?.kind === "items");
    if (!itemRows.length) return;
    const first = itemRows[0], last = itemRows[itemRows.length - 1];
    if (first.kind === "items" && last.kind === "items") onRange(first.first, last.first + last.count - 1);
  }, [visible, rows, onRange]);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setScrollPosition(window.scrollY));
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => { cancelAnimationFrame(frame); window.removeEventListener("scroll", onScroll); };
  }, [offset]);
  const currentRow = rows.length ? rows[rowAt(rows, current + 1)] : undefined;
  const currentSection = days && currentRow ? sections[currentRow.section] : undefined;
  const headerTop = useMemo(() => {
    const tops = new Map<number, number>();
    rows.forEach((row) => { if (row.kind === "header") tops.set(row.section, row.top); });
    return tops;
  }, [rows]);
  const nextHeader = currentRow && headerTop.get(currentRow.section + 1);
  const showSticky = currentRow !== undefined && !!days
    && current > (headerTop.get(currentRow.section) ?? 0) + header
    && (nextHeader === undefined || nextHeader - current >= header);
  const scrollToY = useCallback((y: number) => {
    window.scrollTo({ top: offset - stickyTop + Math.max(0, Math.min(height, y)), behavior: "instant" as ScrollBehavior });
  }, [offset, height, stickyTop]);

  const placeholders = useLqip(visible.flatMap(({ index }) => {
    const row = rows[index];
    if (row?.kind !== "items") return [];
    return Array.from({ length: row.count }, (_, i) => source.getItem(row.first + i)?.id)
      .filter((id): id is number => id !== undefined);
  }));

  // ---- selection ----
  const selected = selection?.selected;
  const selecting = !!selected && selected.size > 0;
  const anchor = useRef<number | null>(null);   // index of the last clicked item, for Shift-click ranges
  const [busySection, setBusySection] = useState<number | null>(null);
  /** Ids of items [from, to], loading pages that are not loaded yet. */
  const idsBetween = useCallback(async (from: number, to: number) => {
    const ids: number[] = [];
    for (let index = from; index <= to; index += 1) {
      const item = source.getItem(index) ?? await source.getItemAt(index);
      if (item) ids.push(item.id);
    }
    return ids;
  }, [source]);
  const toggleItem = useCallback((id: number, index: number, event?: ReactMouseEvent | KeyboardEvent) => {
    if (!selection) return;
    if (event?.shiftKey && anchor.current !== null && anchor.current !== index) {
      // Range from the last item you marked. If that item was unmarked since, it is not marked again;
      // items you unmarked elsewhere are outside the range and stay unmarked.
      const start = anchor.current;
      const startItem = source.getItem(start);
      const startMarked = !!startItem && selection.selected.has(startItem.id);
      const [from, to] = start < index ? [startMarked ? start : start + 1, index] : [index, startMarked ? start : start - 1];
      if (from <= to) void idsBetween(from, to).then(ids => selection.addRange(ids));
      anchor.current = index;
      return;
    }
    const wasMarked = selection.selected.has(id);
    selection.toggle(id);
    // Only marking moves the start of the next Shift range; unmarking a few items does not, so a
    // following Shift-click never re-marks what you just unmarked.
    if (!wasMarked) anchor.current = index;
  }, [idsBetween, selection, source]);
  const longPress = useLongPress((target) => {
    const tile = target.closest<HTMLElement>(".timeline-tile");
    if (tile?.dataset.id) toggleItem(Number(tile.dataset.id), Number(tile.dataset.index));
  });
  const pinchLayout = useRef({ rows, columns: geometry.columns });
  const pinchAnchor = useRef<{
    index: number; fraction: number; clientY: number; bounds: Map<string, DOMRect>;
  } | null>(null);
  useLayoutEffect(() => {
    pinchLayout.current = { rows, columns: geometry.columns };
    const target = pinchAnchor.current;
    const grid = ref.current;
    if (!target || !grid) return;
    pinchAnchor.current = null;
    const row = rows.find(row => row.kind === "items" && target.index >= row.first && target.index < row.first + row.count);
    if (row && window.scrollY > 0) {
      const delta = grid.getBoundingClientRect().top + row.top + (row.height - GAP) * target.fraction - target.clientY;
      window.scrollBy({ top: delta, behavior: "instant" });
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const transitions: { tile: HTMLElement; frames: Keyframe[]; duration: number }[] = [];
    const tiles = grid.querySelectorAll<HTMLElement>(".timeline-tile[data-id]");
    for (const tile of tiles) {
      for (const animation of tile.getAnimations()) {
        if (animation.id === "photos-pinch-tile") animation.cancel();
      }
    }
    const onScreen = (rect: DOMRect) => rect.bottom > 0 && rect.top < window.innerHeight;
    for (const tile of tiles) {
      const before = target.bounds.get(tile.dataset.id!);
      const after = tile.getBoundingClientRect();
      if (!after.width || !after.height) continue;
      if (!onScreen(after) && (!before || !onScreen(before))) continue;
      if (!before || !onScreen(before)) {
        transitions.push({ tile, duration: 180, frames: [
          { opacity: 0.65, transform: "scale(.97)" }, { opacity: 1, transform: "none" },
        ] });
        continue;
      }
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      const travel = Math.hypot(dx, dy, before.width - after.width, before.height - after.height);
      if (travel < 0.5) continue;
      const from = `translate(${dx}px, ${dy}px) scale(${before.width / after.width}, ${before.height / after.height})`;
      transitions.push({ tile, duration: Math.min(320, 190 + travel * 0.32), frames: [
        { transformOrigin: "0 0", transform: from }, { transformOrigin: "0 0", transform: "none" },
      ] });
    }
    for (const { tile, frames, duration } of transitions) {
      tile.animate(frames, { id: "photos-pinch-tile", duration, easing: "cubic-bezier(.2,.78,.24,1)" });
    }
  }, [rows, geometry.columns]);

  const cancelLongPress = longPress.cancel;
  useEffect(() => {
    const grid = ref.current;
    if (!grid || !updateColumns) return;
    let gesture: { distance: number; columns: number; index: number; fraction: number; y: number } | null = null;
    let nextColumns = 0, frame = 0;
    const distance = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const reflow = () => {
      frame = 0;
      if (!gesture || nextColumns === pinchLayout.current.columns) return;
      const bounds = new Map<string, DOMRect>();
      for (const tile of grid.querySelectorAll<HTMLElement>(".timeline-tile[data-id]")) {
        bounds.set(tile.dataset.id!, tile.getBoundingClientRect());
      }
      pinchAnchor.current = { index: gesture.index, fraction: gesture.fraction, clientY: gesture.y, bounds };
      flushSync(() => updateColumns(nextColumns));
    };
    const start = (event: TouchEvent) => {
      if (event.touches.length !== 2 || gesture) return;
      cancelLongPress();
      const [a, b] = Array.from(event.touches);
      if (!grid.contains(a.target as Node) || !grid.contains(b.target as Node)) return;
      const x = (a.clientX + b.clientX) / 2;
      const y = (a.clientY + b.clientY) / 2;
      const gridBounds = grid.getBoundingClientRect();
      const localY = y - gridBounds.top;
      const layout = pinchLayout.current;
      const row = layout.rows[rowAt(layout.rows, localY)];
      if (row?.kind !== "items") return;
      if (event.cancelable) event.preventDefault();
      const localX = x - gridBounds.left;
      const uniformWidth = (gridBounds.width - GAP * (layout.columns - 1)) / layout.columns;
      let left = 0, closest = 0, bestDistance = Infinity;
      for (let i = 0; i < row.count; i++) {
        const width = row.widths?.[i] ?? uniformWidth;
        const distanceToTile = Math.max(left - localX, localX - left - width, 0);
        if (distanceToTile < bestDistance) {
          closest = i;
          bestDistance = distanceToTile;
        }
        left += width + GAP;
      }
      const fraction = (localY - row.top) / (row.height - GAP);
      nextColumns = layout.columns;
      gesture = { distance: Math.max(1, distance(a,b)), columns: layout.columns, y,
        index: row.first + closest, fraction: Math.max(0, Math.min(1, fraction)) };
    };
    const move = (event: TouchEvent) => {
      if (!gesture || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      const [a, b] = Array.from(event.touches);
      const desired = gesture.columns * gesture.distance / Math.max(1, distance(a, b));
      // A small dead band keeps adjacent densities from flickering with finger jitter.
      if (Math.abs(desired - nextColumns) > 0.56) {
        nextColumns = Math.max(1, Math.min(MAX_PHOTOS_COLUMNS, Math.round(desired)));
        if (!frame) frame = requestAnimationFrame(reflow);
      }
    };
    const end = (event: TouchEvent) => {
      if (!gesture || (event.type !== "touchcancel" && event.touches.length >= 2)) return;
      if (event.cancelable) event.preventDefault();
      cancelAnimationFrame(frame);
      frame = 0;
      if (event.type !== "touchcancel") reflow();
      gesture = null;
    };
    grid.addEventListener("touchstart", start, { passive: false });
    grid.addEventListener("touchmove", move, { passive: false });
    grid.addEventListener("touchend", end, { passive: false });
    grid.addEventListener("touchcancel", end);
    return () => {
      cancelAnimationFrame(frame);
      grid.removeEventListener("touchstart", start);
      grid.removeEventListener("touchmove", move);
      grid.removeEventListener("touchend", end);
      grid.removeEventListener("touchcancel", end);
    };
  }, [updateColumns, cancelLongPress]);

  const open = useCallback((index: number, item: Media) => {
    if (onOpen) onOpen(index, item);
    else void viewer.open(source, index, item.id);
  }, [onOpen, viewer, source]);

  return (
    <div className={`timeline${scrubber && days ? " has-scrubber" : ""}`}>
      {days && <div ref={stickyRef} className="timeline-sticky-slot" aria-hidden="true">
        {currentSection && showSticky && (
          <div key={currentSection.key} className="timeline-sticky">{sectionLabel(currentSection)}</div>
        )}
      </div>}
      <div ref={ref} className="timeline-body" style={waitingForLayout ? undefined : { height }} {...(selection ? longPress.handlers : {})}
        role="region" aria-label={label} aria-busy={loading || layoutPending || source.refreshing || undefined}>
        {waitingForLayout ? <Loading label={t("common.loading")} />
          : loading && <span className="sr-only" role="status">{t("common.loading")}</span>}
        {measuredWidth > 0 && visible.map((v) => {
          const row = rows[v.index];
          if (!row) return null;
          const style = { position: "absolute" as const, top: 0, left: 0, right: 0, height: row.height,
            transform: `translateY(${row.top}px)` };
          if (row.kind === "header") {
            const section = sections[row.section];
            let picked = 0;
            if (selected) for (let index = section.start; index < section.start + section.count; index += 1) {
              const item = source.getItem(index);
              if (item && selected.has(item.id)) picked += 1;
            }
            const all = picked === section.count;
            return (
              <h2 key={v.key} className={`timeline-header${selecting ? " selecting" : ""}`} style={style}>
                {selection && (
                  <button type="button" role="checkbox" aria-checked={all ? true : picked ? "mixed" : false}
                    className={`day-check${all ? " checked" : picked ? " partial" : ""}`}
                    aria-label={`${all ? "Deselect" : "Select"} all from ${sectionLabel(section)}`}
                    disabled={busySection === row.section}
                    onClick={async () => {
                      setBusySection(row.section);
                      try {
                        const ids = await idsBetween(section.start, section.start + section.count - 1);
                        if (all) selection.remove(ids); else selection.addRange(ids);
                      } finally { setBusySection(null); }
                    }}>
                    <Icon name="check" size={14} />
                  </button>
                )}
                <span>{sectionLabel(section)}</span>
                <span className="muted small-text">{number(section.count)}</span>
              </h2>
            );
          }
          const sized = (i: number) => row.widths ? { width: row.widths[i], flex: "none", height: "100%" } : undefined;
          return (
            <div key={v.key} className={`timeline-row${row.widths ? " justified" : ""}`} style={{ ...style, height: row.height - GAP,
              ...(row.widths ? { display: "flex", gap: GAP } : { gridTemplateColumns: `repeat(${geometry.columns}, minmax(0, 1fr))`, gap: GAP }) }}>
              {Array.from({ length: row.count }, (_, i) => {
                const index = row.first + i;
                const item = source.getItem(index);
                if (!item) return <div key={i} className="cell-skeleton" aria-hidden="true" style={sized(i)} />;
                const picked = !!selected?.has(item.id);
                const duration = item.kind === "video" ? timeLabel(item.duration) : "";
                const warning = item.missing || item.status === "failed" || item.status === "pending"
                  ? t(item.missing ? "photos.missing" : item.status === "failed" ? "photos.failed" : "photos.indexing") : "";
                const name = [item.name, duration, warning].filter(Boolean).join(", ");
                const description = [item.captured_at ? new Date(item.captured_at).toLocaleString() : "",
                  item.favorite ? "Favorite" : "", describe?.(item)].filter(Boolean).join(", ");
                return (
                  <div key={item.id}
                    title={describe?.(item)}
                    data-id={item.id} data-index={index}
                    className={`timeline-tile${picked ? " selected" : ""}${selecting ? " selecting" : ""}`} style={sized(i)}
                    onClick={(event) => {
                      if (longPress.consumeClick()) return;   // the click that ends a long press
                      if (selection && (selecting || event.metaKey || event.ctrlKey || event.shiftKey)) toggleItem(item.id, index, event);
                      else open(index, item);
                    }}
                    >
                    <span className="tile-media" data-viewer-home={item.id} role="button" tabIndex={0}
                      aria-label={name} aria-description={description || undefined} aria-pressed={selecting ? picked : undefined}
                      onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      if (selection && (selecting || event.key === " ")) toggleItem(item.id, index, event);
                      else open(index, item);
                    }}>
                      <Thumbnail src={`/api/media/${item.id}/thumbnail?size=384${item.edit_version ? `&v=${item.edit_version}` : ""}`}
                        alt="" icon={item.kind === "video" ? "video" : "photo"}
                        eager={index < geometry.columns} placeholder={placeholders[item.id]} />
                      {item.kind === "video" && <span className="media-duration"><Icon name="play" size={11} />{duration}</span>}
                      {item.kind === "video" && <VideoScrub mediaId={item.id} duration={item.duration} />}
                      {warning && <span className="media-warning"><Icon name="alert" size={13} />{warning}</span>}
                      {item.favorite && <span className="tile-favorite" aria-label="Favorite"><Icon name="star" size={14} /></span>}
                    </span>
                    {selection && (
                      <TileCheck checked={picked} tabIndex={-1} label={`${picked ? "Deselect" : "Select"} ${item.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (longPress.consumeClick()) return;
                          toggleItem(item.id, index, event);
                        }} />
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      {scrubber && days && total > 0 && (
        <Scrubber top={Math.max(0, offset - scrollPosition)} marks={marks} height={height} position={current}
          label={currentSection ? sectionLabel(currentSection) : ""} onScrub={scrollToY} ariaLabel={t("timeline.scrubber")} />
      )}
    </div>
  );
}
