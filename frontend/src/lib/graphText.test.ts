import { describe, expect, it } from "vitest";
import { canvasHeight, mediaSplit } from "./graphText";

describe("mediaSplit", () => {
  it("names photos and videos, leaving out a kind with none", () => {
    expect(mediaSplit(120, 8, 128)).toBe("120 photos · 8 videos");
    expect(mediaSplit(1, 0, 1)).toBe("1 photo");
    expect(mediaSplit(0, 1, 1)).toBe("1 video");
    expect(mediaSplit(0, 0, 0)).toBe("0 pictures");
  });
  it("falls back to the total when the split is unknown", () => {
    expect(mediaSplit(undefined, undefined, 5)).toBe("5 photos");
  });
});

describe("canvasHeight", () => {
  it("grows with the number of people and stays within limits", () => {
    expect(canvasHeight(1000, 150)).toBeGreaterThan(canvasHeight(1000, 20));
    expect(canvasHeight(300, 10)).toBe(340);
    expect(canvasHeight(3000, 150)).toBe(860);
    expect(canvasHeight(360, 150)).toBeGreaterThan(canvasHeight(1000, 150) * 0.36 * 1.2);  // phones get a taller canvas
  });
});
