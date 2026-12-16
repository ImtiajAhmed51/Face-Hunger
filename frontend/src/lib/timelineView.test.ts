import { describe, expect, it } from "vitest";
import { monthRange, yearBars, type TimelineYear } from "./timelineView";

const y = (year: number, reliable: number, guessed: number): TimelineYear =>
  ({ year, reliable, guessed, photos: reliable + guessed, videos: 0, gap: reliable === 0, months: [], face: null });

describe("yearBars", () => {
  it("scales to the busiest year and stacks reliable over guessed", () => {
    const [a, b, c] = yearBars([y(2020, 30, 10), y(2021, 0, 0), y(2022, 1, 0)]);
    expect(a.reliable + a.guessed).toBeCloseTo(100);
    expect(a.reliable).toBeCloseTo(75);
    expect(b.reliable + b.guessed).toBe(0);
    expect(c.reliable).toBeGreaterThanOrEqual(6);            // a small year stays visible
  });
  it("keeps guessed-only years visible but separate", () => {
    const [only] = yearBars([y(2023, 0, 4)]);
    expect(only.reliable).toBe(0);
    expect(only.guessed).toBeCloseTo(100);
  });
});

describe("monthRange", () => {
  it("knows month lengths and leap years", () => {
    expect(monthRange(2024, 2)).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(monthRange(2023, 2)).toEqual({ from: "2023-02-01", to: "2023-02-28" });
    expect(monthRange(2023, 12)).toEqual({ from: "2023-12-01", to: "2023-12-31" });
  });
});
