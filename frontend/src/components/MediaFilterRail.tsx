import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { Icon, type IconName } from "./Icon";

type Choice = { key: string; label: string; icon: IconName; to?: string; accessibleLabel?: string };

export function MediaFilterRail({ label, choices, selected, onSelect }: {
  label: string; choices: Choice[]; selected: string; onSelect?: (key: string) => void;
}) {
  const rail = useRef<HTMLElement>(null);
  const plate = useRef<HTMLSpanElement>(null);
  const previousSelection = useRef<string | null>(null);
  useLayoutEffect(() => {
    const container = rail.current;
    const active = container?.querySelector<HTMLElement>(".is-active");
    const indicator = plate.current;
    const previous = previousSelection.current;
    previousSelection.current = active ? selected : null;
    if (!container || !active || !indicator) return;

    const place = (animate: boolean) => {
      const width = active.offsetWidth + "px";
      const height = active.offsetHeight + "px";
      const transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
      if (indicator.style.width !== width || indicator.style.height !== height
        || indicator.style.transform !== transform) {
        indicator.toggleAttribute("data-animate", animate);
        indicator.style.width = width;
        indicator.style.height = height;
        indicator.style.transform = transform;
      }
      if (container.scrollWidth > container.clientWidth) {
        const pad = 10;
        const left = active.offsetLeft;
        const right = left + active.offsetWidth;
        if (left < container.scrollLeft + pad) {
          container.scrollLeft = Math.max(0, left - pad);
        } else if (right > container.scrollLeft + container.clientWidth - pad) {
          container.scrollLeft = right - container.clientWidth + pad;
        }
      }
    };
    place(previous !== null && previous !== selected);
    const observer = new ResizeObserver(() => place(false));
    observer.observe(container);
    for (const pill of container.querySelectorAll(".photos-filter-pill")) observer.observe(pill);
    return () => observer.disconnect();
  }, [selected]);
  const Tag = onSelect ? "div" : "nav";
  return <Tag ref={node => { rail.current = node; }} role={onSelect ? "group" : undefined}
    aria-label={label} className="gallery-filters photos-filters"
    style={{ "--media-filter-count": choices.length } as CSSProperties}>
    <span className="photos-active-plate" ref={plate} hidden={!choices.some(choice => choice.key === selected)} aria-hidden="true" />
    {choices.map(choice => {
      const active = selected === choice.key;
      const className = `photos-filter-pill${active ? " is-active" : ""}`;
      const content = <><Icon name={choice.icon} size={16} aria-hidden="true" />{choice.label}</>;
      return choice.to
        ? <Link key={choice.key} to={choice.to} className={className} aria-current={active ? "page" : undefined}>{content}</Link>
        : <button key={choice.key} type="button" className={className} aria-label={choice.accessibleLabel} aria-pressed={active} onClick={() => onSelect?.(choice.key)}>{content}</button>;
    })}
  </Tag>;
}
