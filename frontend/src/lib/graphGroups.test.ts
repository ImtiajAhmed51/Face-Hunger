import { describe, expect, it } from "vitest";
import { findGroups, groupColor, GROUP_COLORS, OTHER_COLOR, refineGroups } from "./graphGroups";

describe("findGroups", () => {
  // two tight trios joined by one weak link, and one loner
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const links = [
    { a: 1, b: 2, weight: 50 }, { a: 2, b: 3, weight: 40 }, { a: 1, b: 3, weight: 45 },
    { a: 4, b: 5, weight: 30 }, { a: 5, b: 6, weight: 35 }, { a: 4, b: 6, weight: 20 },
    { a: 3, b: 4, weight: 2 },
  ];
  const g = findGroups(ids, links);
  it("puts each tight group together and keeps groups apart", () => {
    expect(g.get(1)).toBe(g.get(2));
    expect(g.get(2)).toBe(g.get(3));
    expect(g.get(4)).toBe(g.get(5));
    expect(g.get(5)).toBe(g.get(6));
    expect(g.get(1)).not.toBe(g.get(4));
  });
  it("gives someone without connections a group of their own", () => {
    expect([g.get(1), g.get(4)]).not.toContain(g.get(7));
  });
  it("is deterministic and numbers the biggest group 0", () => {
    expect(findGroups(ids, links)).toEqual(g);
    expect(Math.min(...g.values())).toBe(0);
  });
  it("colours groups, with a neutral colour beyond the palette", () => {
    expect(groupColor(0)).toBe(GROUP_COLORS[0]);
    expect(groupColor(99)).toBe(OTHER_COLOR);
  });
});

describe("graph data stays untouched", () => {
  it("findGroups and forceLayout never change the people or connections they are given", async () => {
    const { forceLayout } = await import("./forceLayout");
    const nodes = [1, 2, 3, 4, 5, 6].map((id) => ({ id, radius: 20 + id }));
    const links = [{ a: 1, b: 2, weight: 50 }, { a: 2, b: 3, weight: 40 }, { a: 4, b: 5, weight: 30 }, { a: 5, b: 6, weight: 9 }, { a: 3, b: 4, weight: 2 }];
    const before = JSON.stringify({ nodes, links });
    const deepFreeze = <T,>(o: T): T => { Object.values(o as object).forEach((v) => typeof v === "object" && v && deepFreeze(v)); return Object.freeze(o); };
    deepFreeze(nodes); deepFreeze(links);
    findGroups(nodes.map((n) => n.id), links);
    forceLayout(nodes, links, { width: 900, height: 500 });
    expect(JSON.stringify({ nodes, links })).toBe(before);
  });
});

describe("refineGroups", () => {
  it("moves someone alone into the group they share the most pictures with", () => {
    const g = new Map([[1, 0], [2, 0], [3, 1], [4, 1], [5, 2]]);
    const links = [{ a: 1, b: 2, weight: 9 }, { a: 3, b: 4, weight: 9 }, { a: 5, b: 3, weight: 4 }, { a: 5, b: 1, weight: 1 }];
    const r = refineGroups(g, links);
    expect(r.get(5)).toBe(r.get(3));
    expect(r.get(1)).not.toBe(r.get(3));
  });
  it("keeps someone without connections on their own", () => {
    const r = refineGroups(new Map([[1, 0], [2, 0], [9, 1]]), [{ a: 1, b: 2, weight: 3 }]);
    expect(r.get(9)).not.toBe(r.get(1));
  });
  it("never makes more coloured groups than there are colours", () => {
    const g = new Map<number, number>(), links = [];
    for (let k = 0; k < 12; k++) {
      g.set(k * 10, k); g.set(k * 10 + 1, k);
      links.push({ a: k * 10, b: k * 10 + 1, weight: 10 });
      if (k) links.push({ a: k * 10, b: (k - 1) * 10, weight: k });
    }
    const r = refineGroups(g, links, 8);
    expect(new Set(r.values()).size).toBeLessThanOrEqual(8);
    expect(r.size).toBe(g.size);
    expect(refineGroups(g, links, 8)).toEqual(r);
  });
});
