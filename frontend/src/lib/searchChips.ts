/** "Understood as" chips for a search, and how removing one changes the filters (pure; tested). */
import type { MediaFilters, SearchWhy } from "../types";

export interface SearchChip {
  key: string;
  type: "person" | "not_person" | "mode" | "faces" | "date" | "kind" | "text" | "name";
  label: string;
  id?: number;
  /** The mode chip is switched, not removed. */
  toggle?: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dateLabel(from?: string, to?: string): string | null {
  if (!from && !to) return null;
  if (from && to) {
    if (from.slice(5) === "01-01" && to.slice(5) === "12-31" && from.slice(0, 4) === to.slice(0, 4)) return from.slice(0, 4);
    if (from.slice(0, 7) === to.slice(0, 7) && from.slice(8) === "01") return `${MONTHS[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`;
    return `${from} – ${to}`;
  }
  return from ? `from ${from}` : `until ${to}`;
}

export function facesLabel(min?: number | null, max?: number | null, people = 0): string | null {
  if (min == null && max == null) return null;
  if (min == null && max != null && people > 0 && max === people) return people === 1 ? "alone" : "only them";
  if (min != null && max != null && min === max) return min === 1 ? "1 person" : `${min} people`;
  if (max == null) return `${min}+ people`;
  if (min == null) return `up to ${max} people`;
  return `${min}–${max} people`;
}

/** Chips describing the filters in force (names from ``names``, else "Person N"). */
export function chipsFor(f: MediaFilters, content: string, names: Record<number, string>): SearchChip[] {
  const name = (id: number) => names[id] ?? `Person ${id}`;
  const people = f.people ?? [];
  const chips: SearchChip[] = people.map((id) => ({ key: `person:${id}`, type: "person", id, label: name(id) }));
  if (people.length > 1) {
    chips.push({ key: "mode", type: "mode", toggle: true, label: f.mode === "ANY" ? "any of them" : "together in the picture" });
  }
  for (const id of f.exclude_people ?? []) chips.push({ key: `not:${id}`, type: "not_person", id, label: `not ${name(id)}` });
  const faces = facesLabel(f.faces_min, f.faces_max, people.length);
  if (faces) chips.push({ key: "faces", type: "faces", label: faces });
  const date = dateLabel(f.date_from || undefined, f.date_to || undefined);
  if (date) chips.push({ key: "date", type: "date", label: date });
  if (f.kind) chips.push({ key: "kind", type: "kind", label: f.kind === "photo" ? "photos" : "videos" });
  if (content.trim()) chips.push({ key: "text", type: "text", label: `“${content.trim()}”` });
  if (f.q) chips.push({ key: "name", type: "name", label: `file name “${f.q}”` });
  return chips;
}

/** The filters (and picture text) after removing ``chip`` (or switching it, for the mode chip). */
export function withoutChip(f: MediaFilters, content: string, chip: SearchChip): { filters: MediaFilters; content: string } {
  const next: MediaFilters = { ...f };
  switch (chip.type) {
    case "person": next.people = (f.people ?? []).filter((id) => id !== chip.id); break;
    case "not_person": next.exclude_people = (f.exclude_people ?? []).filter((id) => id !== chip.id); break;
    case "mode": next.mode = f.mode === "ANY" ? "ALL" : "ANY"; break;
    case "faces": next.faces_min = null; next.faces_max = null; break;
    case "date": next.date_from = ""; next.date_to = ""; break;
    case "kind": next.kind = ""; break;
    case "name": next.q = ""; break;
    case "text": return { filters: next, content: "" };
  }
  return { filters: next, content };
}

/** One line saying why a result matched (shown as the tile's tooltip). */
export function describeWhy(why: SearchWhy | undefined): string | undefined {
  if (!why) return undefined;
  const parts: string[] = [];
  if (why.people?.length) parts.push(why.people.map((p) => p.name).join(" & ") + (why.people.length > 1 ? " are in it" : " is in it"));
  parts.push(why.faces === 1 ? "1 clear face" : `${why.faces} clear faces`);
  if (why.date?.value) {
    const day = why.date.value.slice(0, 10);
    parts.push(why.date.reliable ? `taken ${day}` : `date ${day} is a guess (from the ${why.date.source === "filename" ? "file name" : "file's date"})`);
  } else {
    parts.push("no date");
  }
  if (why.visual_rank?.text) parts.push(`picture content match #${why.visual_rank.text}`);
  if (why.visual_rank?.similar_media) parts.push(`looks similar #${why.visual_rank.similar_media}`);
  if (why.visual_rank?.similar_face) parts.push(`same face #${why.visual_rank.similar_face}`);
  return parts.join(" · ");
}
