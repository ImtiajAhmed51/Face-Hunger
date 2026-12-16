import { describe, expect, it } from "vitest";
import { groupDaysByWidth, layoutJustified, type DayCount, type Row } from "./timeline/sections";

const W = 1000, H = 200, GAP = 3, HEADER = 52;
const items = (rows: Row[]) => rows.flatMap(r => r.kind === "items" ? Array.from({ length: r.count }, (_, i) => r.first + i) : []);

describe("sparse day grouping", () => {
  it("merges sparse days of the same month into one section", () => {
    // Three days with one landscape photo each (300px at 200px high): all fit one 1000px row.
    const days: DayCount[] = [["2026-10-15", 1], ["2026-10-13", 1], ["2026-10-12", 1]];
    const sections = groupDaysByWidth(days, [1.5, 1.5, 1.5], W, H, GAP, 1, 0);
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ from: "2026-10-15", to: "2026-10-12", count: 3, start: 0 });
  });

  it("never merges across a month boundary", () => {
    const days: DayCount[] = [["2026-11-01", 1], ["2026-10-31", 1]];
    expect(groupDaysByWidth(days, [1, 1], W, H, GAP)).toHaveLength(2);
    expect(groupDaysByWidth(days, [1, 1], W, H, GAP, 3, 100)).toHaveLength(2);
  });

  it("keeps a day that fills a row on its own separate", () => {
    const days: DayCount[] = [["2026-10-15", 1], ["2026-10-14", 6], ["2026-10-13", 1]];
    const sections = groupDaysByWidth(days, [1, 1, 1, 1, 1, 1, 1, 1], W, H, GAP, 1, 0);
    expect(sections.map(s => s.count)).toEqual([1, 6, 1]);
  });

  it("lets the day that fills the row join, overflow flows to the next row", () => {
    // 2 + 2 + 2 square photos: 400px + 400px + 400px > 1000px, so the third day still joins.
    const days: DayCount[] = [["2026-10-15", 2], ["2026-10-14", 2], ["2026-10-13", 2], ["2026-10-12", 2]];
    const sections = groupDaysByWidth(days, new Array(8).fill(1), W, H, GAP, 1, 0);
    expect(sections.map(s => s.count)).toEqual([6, 2]);
    const { rows } = layoutJustified(sections, new Array(8).fill(1), W, H, GAP, HEADER);
    const firstSectionRows = rows.filter(r => r.kind === "items" && r.section === 0);
    expect(firstSectionRows.length).toBe(2);   // one full row + the overflow
  });

  it("by default fills up to two rows, and still merges a few-photo days by count", () => {
    // Days of two square photos are 403px wide. Five of them reach 2027px, past two 1000px rows, so the
    // sixth day starts a new section: the width rule is spent and the 10-photo section is past the count rule.
    const days: DayCount[] = [["2026-10-15", 2], ["2026-10-14", 2], ["2026-10-13", 2], ["2026-10-12", 2], ["2026-10-11", 2], ["2026-10-10", 2]];
    const sections = groupDaysByWidth(days, new Array(12).fill(1), W, H, GAP);
    expect(sections.map(s => s.count)).toEqual([10, 2]);
    const { rows } = layoutJustified(sections, new Array(12).fill(1), W, H, GAP, HEADER);
    // The 10 photos flow across the five days as two full rows of five.
    const sectionRows = rows.filter((r): r is Extract<Row, { kind: "items" }> => r.kind === "items" && r.section === 0);
    expect(sectionRows.map(r => r.count)).toEqual([5, 5]);
  });

  it("covers every item once, caps row height and sums heights exactly", () => {
    const aspects = [0.75, 1.33, 3, 0.5, 1, 1, 0.66, 1.5, 4, 0, 1.2, 0.8, 1.77, 1, 1];
    const days: DayCount[] = [["2026-10-20", 1], ["2026-10-19", 2], ["2026-10-02", 5], ["2026-09-30", 3], ["2026-09-01", 2], ["", 2]];
    const sections = groupDaysByWidth(days, aspects, W, H, GAP);
    const { rows, height } = layoutJustified(sections, aspects, W, H, GAP, HEADER);
    expect(items(rows)).toEqual(aspects.map((_, i) => i));
    expect(rows.reduce((sum, r) => sum + r.height, 0)).toBe(height);
    let top = 0;
    for (const row of rows) { expect(row.top).toBe(top); top += row.height; }
    for (const row of rows) if (row.kind === "items") expect(row.height - GAP).toBeLessThanOrEqual(Math.round(H * 1.6));
    expect(sections.at(-1)?.from).toBe("");   // the undated bucket stays on its own
  });
});
