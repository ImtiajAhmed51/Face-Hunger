/** Wording for "frequently together" (pure; tested). Neutral: who appears in pictures together, nothing more. */
export interface TogetherCounts { photos: number; videos: number; days: number; guessed_pictures: number; first: string | null; last: string | null }

const n = (v: number) => new Intl.NumberFormat().format(v);
const plural = (v: number, one: string, many: string) => `${n(v)} ${v === 1 ? one : many}`;
const month = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { month: "short", year: "numeric" });

export function togetherLine(c: TogetherCounts, { omitSubject = false } = {}): string {
  const parts: string[] = [];
  const what = [c.photos ? plural(c.photos, "photo", "photos") : "", c.videos ? plural(c.videos, "video", "videos") : ""].filter(Boolean).join(" and ");
  parts.push(`${omitSubject ? "" : "appear together in "}${what || "no pictures"}`);
  if (c.days) parts.push(plural(c.days, "day", "different days"));
  if (c.first && c.last) parts.push(c.first.slice(0, 7) === c.last.slice(0, 7) ? month(c.first) : `${month(c.first)} – ${month(c.last)}`);
  if (c.guessed_pictures) parts.push(`${n(c.guessed_pictures)} with a guessed date`);
  return parts.join(" · ");
}

export function togetherSearchPath(ids: number[]): string {
  return `/search?people=${ids.join(",")}&mode=ALL`;
}
