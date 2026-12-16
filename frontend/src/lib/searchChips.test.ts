import { describe, expect, it } from "vitest";
import { chipsFor, dateLabel, describeWhy, facesLabel, withoutChip } from "./searchChips";
import type { MediaFilters } from "../types";

const names = { 4: "Lia", 57: "Anik", 77: "Moni" };
const base: MediaFilters = { people: [4, 57], mode: "ALL", exclude_people: [77], kind: "photo", date_from: "2023-01-01",
  date_to: "2023-12-31", q: "", faces_min: null, faces_max: null };

describe("chipsFor", () => {
  it("describes every part in a stable order", () => {
    expect(chipsFor(base, "beach", names).map((c) => c.label))
      .toEqual(["Lia", "Anik", "together in the picture", "not Moni", "2023", "photos", "“beach”"]);
  });
  it("labels either-mode and people counts", () => {
    expect(chipsFor({ ...base, mode: "ANY" }, "", names).find((c) => c.type === "mode")?.label).toBe("any of them");
    expect(chipsFor({ people: [57], faces_max: 1 }, "", names).map((c) => c.label)).toEqual(["Anik", "alone"]);
    expect(chipsFor({ people: [], faces_min: 3, faces_max: 3 }, "", names).map((c) => c.label)).toEqual(["3 people"]);
  });
  it("falls back to Person N for unknown names", () => {
    expect(chipsFor({ people: [9] }, "", {})[0].label).toBe("Person 9");
  });
});

describe("withoutChip", () => {
  const chips = chipsFor(base, "beach", names);
  const remove = (key: string) => withoutChip(base, "beach", chips.find((c) => c.key === key)!);
  it("removes one person and keeps the rest", () => expect(remove("person:57").filters.people).toEqual([4]));
  it("removes an exclusion", () => expect(remove("not:77").filters.exclude_people).toEqual([]));
  it("switches together/either instead of removing", () => expect(remove("mode").filters.mode).toBe("ANY"));
  it("clears the date range", () => expect([remove("date").filters.date_from, remove("date").filters.date_to]).toEqual(["", ""]));
  it("clears the picture text", () => expect(remove("text").content).toBe(""));
  it("never changes anything else", () => {
    const { filters } = remove("kind");
    expect({ ...filters, kind: "photo" }).toEqual(base);
  });
});

describe("labels", () => {
  it("dates", () => {
    expect(dateLabel("2023-03-01", "2023-03-31")).toBe("Mar 2023");
    expect(dateLabel("2023-01-01", undefined)).toBe("from 2023-01-01");
    expect(dateLabel(undefined, undefined)).toBeNull();
  });
  it("people counts", () => {
    expect(facesLabel(4, null)).toBe("4+ people");
    expect(facesLabel(null, 2)).toBe("up to 2 people");
    expect(facesLabel(null, 2, 2)).toBe("only them");
  });
  it("why line flags guessed dates", () => {
    expect(describeWhy({ faces: 1, people: [{ id: 4, name: "Lia" }], date: { value: "2024-01-01T10:00:00", source: "mtime", reliable: false } }))
      .toBe("Lia is in it · 1 clear face · date 2024-01-01 is a guess (from the file's date)");
    expect(describeWhy({ faces: 2, date: { value: "2024-02-01T10:00:00", source: "exif", reliable: true }, visual_rank: { text: 3 } }))
      .toBe("2 clear faces · taken 2024-02-01 · picture content match #3");
  });
});
