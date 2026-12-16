import { describe, expect, it } from "vitest";
import { clusterLayout, placeLabels } from "./clusterLayout";

/** k groups of `size` people, everyone linked inside their group, one weak link between neighbouring groups. */
function world(k: number, size: number) {
  const nodes = [], links = [], groups = new Map<number, number>();
  for (let g = 0; g < k; g++) {
    for (let i = 0; i < size; i++) {
      const id = g * 1000 + i;
      nodes.push({ id, radius: 16 + ((i * 7) % 18), weight: 100 - i });
      groups.set(id, g);
      for (let j = 0; j < i; j++) links.push({ a: g * 1000 + j, b: id, weight: 1 + ((i + j) % 9) });
    }
    if (g > 0) links.push({ a: (g - 1) * 1000, b: g * 1000, weight: 1 });
  }
  return { nodes, links, groups };
}

function check(k: number, size: number, width: number, height: number) {
  const { nodes, links, groups } = world(k, size);
  const out = clusterLayout(nodes, links, groups, { width, height });
  const ids = nodes.map((n) => n.id);
  let minGap = Infinity, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < ids.length; i++) {
    const p = out.pos.get(ids[i])!, r = out.radius.get(ids[i])!;
    minX = Math.min(minX, p.x - r); maxX = Math.max(maxX, p.x + r); minY = Math.min(minY, p.y - r); maxY = Math.max(maxY, p.y + r);
    for (let j = i + 1; j < ids.length; j++) {
      const q = out.pos.get(ids[j])!, s = out.radius.get(ids[j])!;
      minGap = Math.min(minGap, Math.hypot(p.x - q.x, p.y - q.y) - r - s);
    }
  }
  return { out, minGap, minX, maxX, minY, maxY };
}

describe("clusterLayout", () => {
  it("never lets faces overlap, even with 150 people", () => {
    for (const [k, size] of [[1, 2], [3, 20], [6, 25], [10, 15]]) expect(check(k, size, 900, 700).minGap).toBeGreaterThan(0);
  });
  it("stays inside the canvas and fills it", () => {
    for (const [w, h] of [[1000, 640], [360, 380], [700, 820]]) {
      const { minX, maxX, minY, maxY } = check(5, 18, w, h);
      expect(minX).toBeGreaterThanOrEqual(0); expect(minY).toBeGreaterThanOrEqual(0);
      expect(maxX).toBeLessThanOrEqual(w); expect(maxY).toBeLessThanOrEqual(h);
      // one side is (nearly) filled
      expect(Math.max((maxX - minX) / w, (maxY - minY) / h)).toBeGreaterThan(0.85);
    }
  });
  it("keeps groups apart: bubbles do not overlap and members sit in their own bubble", () => {
    const { out } = check(6, 12, 1000, 700);
    for (let i = 0; i < out.bubbles.length; i++) {
      for (let j = i + 1; j < out.bubbles.length; j++) {
        const a = out.bubbles[i], b = out.bubbles[j];
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(a.r + b.r - 0.5);
      }
      const bub = out.bubbles[i];
      for (const id of bub.members) {
        const p = out.pos.get(id)!;
        expect(Math.hypot(p.x - bub.x, p.y - bub.y) + out.radius.get(id)!).toBeLessThanOrEqual(bub.r + 0.5);
      }
    }
  });
  it("is deterministic and caps the face size", () => {
    const { nodes, links, groups } = world(2, 3);
    const a = clusterLayout(nodes, links, groups, { width: 1200, height: 900, maxRadius: 40 });
    const b = clusterLayout(nodes, links, groups, { width: 1200, height: 900, maxRadius: 40 });
    expect([...a.pos]).toEqual([...b.pos]);
    expect(Math.max(...a.radius.values())).toBeLessThanOrEqual(40.0001);
  });
  it("puts the most photographed person of a group nearest its centre", () => {
    const { out } = check(1, 20, 900, 700);
    const bub = out.bubbles[0];
    const dist = (id: number) => Math.hypot(out.pos.get(id)!.x - bub.x, out.pos.get(id)!.y - bub.y);
    const others = bub.members.filter((id) => id !== 0).map(dist);
    expect(dist(0)).toBeLessThan(others.sort((x, y) => x - y)[Math.floor(others.length / 2)]);
  });
  it("handles nobody and one person", () => {
    expect(clusterLayout([], [], new Map(), { width: 500, height: 400 }).pos.size).toBe(0);
    const one = clusterLayout([{ id: 1, radius: 20, weight: 1 }], [], new Map(), { width: 500, height: 400 });
    expect(one.pos.get(1)!.x).toBeCloseTo(250);
  });
});

describe("placeLabels", () => {
  const items = [
    { id: 1, x: 100, y: 100, r: 20, text: "Somebody long", priority: 10 },
    { id: 2, x: 110, y: 100, r: 20, text: "Overlapping", priority: 5 },
    { id: 3, x: 400, y: 100, r: 20, text: "Far away", priority: 1 },
    { id: 4, x: 600, y: 100, r: 3, text: "Tiny", priority: 99 },
  ];
  it("skips labels that would collide or are too small, most important first", () => {
    expect([...placeLabels(items, 1)].sort()).toEqual([1, 3]);
  });
  it("always shows forced labels (hovered or selected)", () => {
    expect(placeLabels(items.map((i) => (i.id === 2 ? { ...i, force: true } : i)), 1).has(2)).toBe(true);
  });
  it("shows more names when zoomed in", () => {
    expect(placeLabels(items, 4).size).toBeGreaterThanOrEqual(placeLabels(items, 1).size);
    expect(placeLabels(items, 4).has(4)).toBe(true);
  });
});
