/**
 * Timeline layout, pure and exact: every row's height is known from the day
 * counts alone, so the virtualizer never measures and scrolling never shifts.
 */

export type DayCount = [day: string, count: number];

export interface Section {
  key: string;
  /** Newest and oldest day in this section (ISO yyyy-mm-dd). */
  from: string;
  to: string;
  count: number;
  /** Index of the section's first item in the global newest-first media order. */
  start: number;
}

export type Row =
  | { kind: 'header'; section: number; top: number; height: number }
  | { kind: 'items'; section: number; first: number; count: number; top: number; height: number;
      /** Justified rows only: each item's width in pixels (row height is ``height`` minus the gap). */
      widths?: number[] };

/**
 * "Intelligent" day grouping: busy days get their own section; runs of sparse
 * days within the same month are merged until a section has at least
 * `minItems` items, so a month of one-photo days is not 30 headers.
 */
export function groupDays(days: DayCount[], minItems = 8): Section[] {
  const sections: Section[] = [];
  let start = 0;
  let open: Section | null = null;
  for (const [day, count] of days) {
    const sameMonth = open !== null && open.to.slice(0, 7) === day.slice(0, 7);
    if (open && sameMonth && (open.count < minItems) && count < minItems) {
      open.to = day;
      open.count += count;
    } else {
      if (open) sections.push(open);
      open = { key: day, from: day, to: day, count, start };
    }
    start += count;
  }
  if (open) sections.push(open);
  return sections;
}

/** An item's width/height for layout: unknown (0/missing) counts as square; extremes are clamped. */
export function aspectAt(aspects: ArrayLike<number>, index: number): number {
  const value = aspects[index];
  return value && value > 0 ? Math.min(3, Math.max(0.5, value)) : 1;
}

/**
 * Width-aware day grouping for the justified layout ("sparse days share a row").
 *
 * A day is sparse when all its photos, at the target row height, are narrower than the page. Sparse
 * days of the same month are merged into one section while the section has not yet filled
 * ``fillRows`` rows; the day that fills them still joins, and whatever overflows starts the next row.
 * Days with fewer than ``minItems`` photos also merge as before, which packs better on narrow phones.
 * A merged section is laid out as one continuous list, so photos flow across day boundaries inside a
 * row. Never merges across months and never merges the undated bucket.
 *
 * Measured on a 4,838-item library: fillRows 2 gave 4-7% less scroll height and 9-22% fewer headers
 * than count-only grouping at 568-1400px, and the same as before on a 343px phone.
 */
export function groupDaysByWidth(days: DayCount[], aspects: ArrayLike<number>, width: number,
  targetHeight: number, gap: number, fillRows = 2, minItems = 8): Section[] {
  const sections: Section[] = [];
  let start = 0;
  let open: Section | null = null;
  let openWidth = 0;
  for (const [day, count] of days) {
    let dayWidth = 0;
    for (let i = start; i < start + count; i += 1) dayWidth += aspectAt(aspects, i) * targetHeight;
    dayWidth += gap * Math.max(0, count - 1);
    const sparse = dayWidth < width;
    // Join by width (both narrower than the rows they would fill) or, as before, by count (a few photos
    // each): whichever packs more. On narrow phones the count rule merges more; on wide screens, width.
    const byWidth = sparse && openWidth < width * fillRows;
    const byCount = open !== null && open.count < minItems && count < minItems;
    const canJoin = open !== null && day !== '' && open.from !== ''
      && open.to.slice(0, 7) === day.slice(0, 7)   // same month
      && (byWidth || byCount);
    if (open && canJoin) {
      open.to = day;
      open.count += count;
      openWidth += gap + dayWidth;
    } else {
      if (open) sections.push(open);
      open = { key: day, from: day, to: day, count, start };
      openWidth = dayWidth;
    }
    start += count;
  }
  if (open) sections.push(open);
  return sections;
}

export function layoutRows(sections: Section[], columns: number, rowHeight: number, headerHeight: number): { rows: Row[]; height: number } {
  const rows: Row[] = [];
  let top = 0;
  sections.forEach((section, index) => {
    if (headerHeight > 0) {   // 0 = a flat list without date headers
      rows.push({ kind: 'header', section: index, top, height: headerHeight });
      top += headerHeight;
    }
    for (let offset = 0; offset < section.count; offset += columns) {
      rows.push({ kind: 'items', section: index, first: section.start + offset, count: Math.min(columns, section.count - offset), top, height: rowHeight });
      top += rowHeight;
    }
  });
  return { rows, height: top };
}

/**
 * Justified rows: items keep their shape and every row is filled edge to edge at about
 * ``targetHeight``. Each section's last row stays at the target height instead of being stretched.
 * ``aspects`` holds width/height per item in the global order (0 or missing = unknown, shown square).
 */
export function layoutJustified(sections: Section[], aspects: ArrayLike<number>, width: number,
  targetHeight: number, gap: number, headerHeight: number, fixedColumns?: number): { rows: Row[]; height: number } {
  const rows: Row[] = [];
  let top = 0;
  const ratio = (index: number) => aspectAt(aspects, index);
  sections.forEach((section, index) => {
    if (headerHeight > 0) {   // 0 = a flat list without date headers
      rows.push({ kind: 'header', section: index, top, height: headerHeight });
      top += headerHeight;
    }
    let first = section.start;
    const end = section.start + section.count;
    while (first < end) {
      let sum = 0;
      let count = 0;
      // Photos uses a fixed number of items at each layout size. Adaptive rows fill at the target height.
      while (first + count < end) {
        sum += ratio(first + count);
        count += 1;
        if (fixedColumns ? count === fixedColumns : sum * targetHeight + gap * (count - 1) >= width) break;
      }
      const full = fixedColumns ? count === fixedColumns : sum * targetHeight + gap * (count - 1) >= width;
      // A full row is scaled to fit exactly; never let one panorama make a giant row.
      const fitHeight = (width - gap * (count - 1)) / sum;
      const rowHeight = fixedColumns
        ? (full ? fitHeight : Math.min(targetHeight, fitHeight))
        : (full ? Math.min(targetHeight * 1.6, fitHeight) : targetHeight);
      const widths = Array.from({ length: count }, (_, i) => ratio(first + i) * rowHeight);
      if (full) {  // absorb rounding so the row ends exactly at the right edge
        const used = widths.reduce((a, b) => a + b, 0) + gap * (count - 1);
        widths[count - 1] += width - used;
      }
      const height = Math.round(rowHeight) + gap;
      rows.push({ kind: 'items', section: index, first, count, top, height, widths });
      top += height;
      first += count;
    }
  });
  return { rows, height: top };
}

/** Index of the last row whose top is <= y (binary search). */
export function rowAt(rows: Row[], y: number): number {
  let lo = 0, hi = rows.length - 1, found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].top <= y) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function sectionLabel(section: Pick<Section, 'from' | 'to'>, locale?: string): string {
  if (!section.from) return 'No date';
  const fmt = (iso: string, opts: Intl.DateTimeFormatOptions) =>
    new Date(`${iso}T12:00:00`).toLocaleDateString(locale, opts);
  if (section.from === section.to) return fmt(section.from, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  // Newest-first: `to` is the earlier day.
  const [a, b] = [section.to, section.from];
  if (a.slice(0, 7) === b.slice(0, 7)) {
    return `${fmt(a, { month: 'long', day: 'numeric' })} – ${Number(b.slice(8, 10))}, ${a.slice(0, 4)}`;
  }
  return `${fmt(a, { month: 'short', day: 'numeric', year: 'numeric' })} – ${fmt(b, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

export interface ScrubMark { label: string; year: string; month?: number; top: number }

/** Year and month anchors for the scrubber (first row of each). */
export function scrubMarks(sections: Section[], rows: Row[]): ScrubMark[] {
  const marks: ScrubMark[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'header') continue;
    const day = sections[row.section].from;
    if (!day) continue;
    const year = day.slice(0, 4);
    const month = Number(day.slice(5, 7));
    if (!seen.has(year)) { seen.add(year); marks.push({ label: year, year, top: row.top }); }
    const ym = `${year}-${month}`;
    if (!seen.has(ym)) { seen.add(ym); marks.push({ label: MONTHS[month - 1], year, month, top: row.top }); }
  }
  return marks;
}
