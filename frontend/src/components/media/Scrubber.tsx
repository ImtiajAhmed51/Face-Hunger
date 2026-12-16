import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { scrubMarks } from "../../timeline/sections";

/** Vertical year/month rail beside a date-grouped grid: drag, click or use arrow/page keys to jump. */
export function Scrubber({ top, marks, height, position, label, onScrub, ariaLabel }: {
  top: number;
  marks: ReturnType<typeof scrubMarks>; height: number; position: number; label: string;
  onScrub: (y: number) => void; ariaLabel: string;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const [railHeight, setRailHeight] = useState(0);
  useEffect(() => {
    if (!rail.current) return;
    const observer = new ResizeObserver(([entry]) => setRailHeight(entry.contentRect.height));
    observer.observe(rail.current);
    return () => observer.disconnect();
  }, []);
  const years = marks.filter((m) => m.month === undefined);
  const months = marks.filter((m) => m.month !== undefined);
  // Uneven library dates can put many years in a few pixels. Keep navigation
  // anchors intact, but show only labels with enough room on the visible rail.
  const visibleYears = railHeight && height && years.length
    ? (years.length > 1 ? [years[0], years[years.length - 1]] : [years[0]]) : [];
  if (railHeight && height && years.length > 2) {
    let previous = years[0].top;
    const last = years[years.length - 1].top;
    for (const mark of years.slice(1, -1)) {
      if ((mark.top - previous) / height * railHeight >= 22 && (last - mark.top) / height * railHeight >= 22) {
        visibleYears.splice(visibleYears.length - 1, 0, mark);
        previous = mark.top;
      }
    }
  }
  const ratio = height ? Math.min(1, position / height) : 0;
  const fromPointer = (event: PointerEvent) => {
    const box = rail.current?.getBoundingClientRect();
    if (!box?.height) return;
    const fraction = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height));
    onScrub(fraction * height);
  };
  const step = (list: typeof marks, direction: 1 | -1) => {
    const next = direction > 0 ? list.find(m => m.top > position + 1) : [...list].reverse().find(m => m.top < position - 1);
    if (next) onScrub(next.top);
  };
  const onKey = (event: KeyboardEvent) => {
    const map: Record<string, () => void> = {
      ArrowDown: () => step(months, 1), ArrowUp: () => step(months, -1),
      PageDown: () => step(years, 1), PageUp: () => step(years, -1),
      Home: () => onScrub(0), End: () => onScrub(height),
    };
    if (map[event.key]) { event.preventDefault(); map[event.key](); }
  };
  return (
    <div className="timeline-scrubber" style={{ top: `max(calc(var(--topbar-height) + 20px), ${top}px)` }}>
      <div ref={rail} className="scrubber-rail" role="slider" tabIndex={0} aria-label={ariaLabel}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)} aria-valuetext={label}
        aria-orientation="vertical" onKeyDown={onKey}
        onPointerDown={(e) => {
          if (pointer.current !== null || e.button !== 0) return;
          pointer.current = e.pointerId;
          e.currentTarget.setPointerCapture(e.pointerId);
          fromPointer(e);
        }}
        onPointerMove={(e) => { if (pointer.current === e.pointerId) fromPointer(e); }}
        onLostPointerCapture={(e) => { if (pointer.current === e.pointerId) pointer.current = null; }}>
        {visibleYears.filter(mark => Math.abs((mark.top / height - ratio) * railHeight) >= 12).map((mark) => (
          <span key={mark.year} className="scrubber-year" style={{ top: `${(mark.top / height) * 100}%` }}>{mark.label}</span>
        ))}
        <span className="scrubber-thumb" style={{ top: `${ratio * 100}%` }}>
          <span className="scrubber-label">{label}</span>
        </span>
      </div>
    </div>
  );
}
