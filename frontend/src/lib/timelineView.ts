/** Pure helpers for the person timeline (tested in timelineView.test.ts). */
export interface TimelineMonth { month: number; photos: number; videos: number; reliable: number; guessed: number }
export interface TimelineYear {
  year: number; photos: number; videos: number; reliable: number; guessed: number; gap: boolean;
  months: TimelineMonth[];
  face: { face_id: number; confirmed_by_you: boolean; reliable_date: boolean } | null;
}

/** Bar heights (percent of the busiest year), reliable and guessed stacked; a non-empty year is never 0. */
export function yearBars(years: TimelineYear[]): { year: TimelineYear; reliable: number; guessed: number }[] {
  const max = Math.max(1, ...years.map((y) => y.reliable + y.guessed));
  return years.map((y) => {
    const total = y.reliable + y.guessed;
    const height = total ? Math.max(6, (total / max) * 100) : 0;
    return { year: y, reliable: total ? (height * y.reliable) / total : 0, guessed: total ? (height * y.guessed) / total : 0 };
  });
}

/** First and last day of a month, as the media list's date filter expects. */
export function monthRange(year: number, month: number): { from: string; to: string } {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, "0");
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-${String(last).padStart(2, "0")}` };
}
