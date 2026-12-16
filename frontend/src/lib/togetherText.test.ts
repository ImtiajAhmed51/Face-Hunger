import { describe, expect, it } from "vitest";
import { togetherLine, togetherSearchPath } from "./togetherText";

describe("togetherLine", () => {
  it("states photos, videos, days and the reliable span neutrally", () => {
    const line = togetherLine({ photos: 719, videos: 58, days: 98, guessed_pictures: 0, first: "2015-01-01", last: "2025-07-11" });
    expect(line.startsWith("appear together in 719 photos and 58 videos · 98 different days · ")).toBe(true);
    expect(line).not.toMatch(/friend|family|related|partner|couple/i);
  });
  it("handles singular forms, no reliable dates and guessed pictures", () => {
    expect(togetherLine({ photos: 1, videos: 0, days: 0, guessed_pictures: 1, first: null, last: null }))
      .toBe("appear together in 1 photo · 1 with a guessed date");
    expect(togetherLine({ photos: 0, videos: 1, days: 1, guessed_pictures: 0, first: "2024-03-01", last: "2024-03-01" }))
      .toMatch(/^appear together in 1 video · 1 day · /);
  });
});

describe("togetherSearchPath", () => {
  it("searches the people together by id", () => expect(togetherSearchPath([4, 57])).toBe("/search?people=4,57&mode=ALL"));
});
