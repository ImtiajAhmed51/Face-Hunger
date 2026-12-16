import { number } from "../api";

/** "120 photos · 8 videos" (a part that is 0 is left out; nothing at all reads "0 pictures"). */
export function mediaSplit(photos: number | undefined, videos: number | undefined, total: number) {
  const p = photos ?? total, v = videos ?? 0;
  const parts = [p ? `${number(p)} ${p === 1 ? "photo" : "photos"}` : "", v ? `${number(v)} ${v === 1 ? "video" : "videos"}` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "0 pictures";
}
/** Canvas height for a width: taller for more people, within sensible limits. */
export function canvasHeight(width: number, people: number) {
  const ratio = (people > 100 ? 0.9 : people > 60 ? 0.78 : people > 25 ? 0.68 : 0.6) * (width < 520 ? 1.35 : 1);  // phones: taller
  return Math.round(Math.max(340, Math.min(860, width * ratio)));
}
