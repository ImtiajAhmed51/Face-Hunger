import { describe, expect, it } from "vitest";
import { fitRadii, forceLayout } from "./forceLayout";

const nodes = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, radius: 14 }));
const links = [
  { a: 1, b: 2, weight: 50 }, { a: 2, b: 3, weight: 30 }, { a: 1, b: 3, weight: 20 },   // a tight trio
  { a: 7, b: 8, weight: 40 },                                                            // a pair
];

describe("forceLayout", () => {
  const box = { width: 600, height: 400 };
  const pos = forceLayout(nodes, links, box);
  const dist = (a: number, b: number) => Math.hypot(pos.get(a)!.x - pos.get(b)!.x, pos.get(a)!.y - pos.get(b)!.y);

  it("places everyone inside the box", () => {
    for (const n of nodes) {
      const p = pos.get(n.id)!;
      expect(p.x).toBeGreaterThanOrEqual(n.radius);
      expect(p.x).toBeLessThanOrEqual(box.width - n.radius);
      expect(p.y).toBeGreaterThanOrEqual(n.radius);
      expect(p.y).toBeLessThanOrEqual(box.height - n.radius);
    }
  });
  it("keeps circles from overlapping", () => {
    for (const a of nodes) for (const b of nodes) if (a.id < b.id) expect(dist(a.id, b.id)).toBeGreaterThan(a.radius + b.radius - 1);
  });
  it("pulls linked people closer than unlinked ones", () => {
    expect(dist(1, 2)).toBeLessThan(dist(1, 12));
    expect(dist(7, 8)).toBeLessThan(dist(7, 11));
  });
  it("is deterministic", () => {
    const again = forceLayout(nodes, links, box);
    for (const n of nodes) expect(again.get(n.id)).toEqual(pos.get(n.id));
  });
  it("handles empty and single inputs", () => {
    expect(forceLayout([], [], box).size).toBe(0);
    expect(forceLayout([{ id: 1, radius: 10 }], [], box).size).toBe(1);
  });
});

describe("no overlaps in dense groups", () => {
  it("keeps a gap between every two circles even in a tight cluster", () => {
    // 60 people, two dense groups (everyone linked inside a group) and one bridge: the case that overlapped
    const many = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, radius: 14 + (i % 5) * 4 }));
    const links: { a: number; b: number; weight: number }[] = [];
    for (let a = 1; a <= 30; a++) for (let b = a + 1; b <= 30; b++) links.push({ a, b, weight: 50 });
    for (let a = 31; a <= 60; a++) for (let b = a + 1; b <= 60; b++) links.push({ a, b, weight: 40 });
    links.push({ a: 1, b: 31, weight: 5 });
    const box = { width: 1000, height: 680 };
    const scale = fitRadii(many.map((m) => m.radius), box.width, box.height);
    const sized = many.map((m) => ({ ...m, radius: m.radius * scale }));
    const pos = forceLayout(sized, links, box);
    for (const a of sized) for (const b of sized) {
      if (a.id >= b.id) continue;
      const d = Math.hypot(pos.get(a.id)!.x - pos.get(b.id)!.x, pos.get(a.id)!.y - pos.get(b.id)!.y);
      expect(d).toBeGreaterThanOrEqual(a.radius + b.radius + 4);
    }
    for (const a of sized) {
      expect(pos.get(a.id)!.x).toBeGreaterThanOrEqual(a.radius);
      expect(pos.get(a.id)!.y).toBeLessThanOrEqual(box.height - a.radius);
    }
  });
  it("fitRadii only ever shrinks, and only when the circles would cover too much", () => {
    expect(fitRadii([10, 10], 1000, 680)).toBe(1);
    expect(fitRadii(Array(150).fill(32), 1000, 680)).toBeLessThan(1);
  });
});
