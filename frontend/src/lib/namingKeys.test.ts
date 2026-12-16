import { describe, expect, it } from "vitest";
import { namingKey } from "./namingKeys";
import { mergeReady, type MergePreviewData } from "../components/MergePreview";

describe("namingKey", () => {
  const base = { typing: false, hasName: false, canMerge: true };
  it("leaves typing alone except Enter and Escape", () => {
    expect(namingKey("s", { ...base, typing: true })).toBeNull();
    expect(namingKey("ArrowLeft", { ...base, typing: true })).toBeNull();
    expect(namingKey("Enter", { ...base, typing: true, hasName: true })).toBe("save");
    expect(namingKey("Enter", { ...base, typing: true, hasName: false })).toBeNull();
    expect(namingKey("Escape", { ...base, typing: true })).toBe("blur");
  });
  it("maps shortcuts outside the field", () => {
    expect(namingKey("s", base)).toBe("skip");
    expect(namingKey("M", base)).toBe("merge");
    expect(namingKey("m", { ...base, canMerge: false })).toBeNull();
    expect(namingKey("ArrowRight", base)).toBe("next");
    expect(namingKey("ArrowLeft", base)).toBe("prev");
    expect(namingKey("/", base)).toBe("focus");
  });
  it("never takes Ctrl/Cmd shortcuts (undo)", () => {
    expect(namingKey("z", { ...base, modifier: true })).toBeNull();
    expect(namingKey("s", { ...base, modifier: true })).toBeNull();
  });
});

describe("mergeReady", () => {
  const preview = (red: boolean) => ({ requires_acknowledgement: red }) as MergePreviewData;
  const key = (i: number) => `k${i}`;
  it("needs every red conflict ticked and every preview loaded", () => {
    expect(mergeReady([], new Set(), key)).toBe(false);
    expect(mergeReady([preview(false)], new Set(), key)).toBe(true);
    expect(mergeReady([preview(true)], new Set(), key)).toBe(false);
    expect(mergeReady([preview(true)], new Set(["k0"]), key)).toBe(true);
    expect(mergeReady([preview(false), undefined], new Set(), key)).toBe(false);
    expect(mergeReady([preview(true), preview(true)], new Set(["k0"]), key)).toBe(false);
  });
});
