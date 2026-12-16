/** Groups of people who are often in pictures together (for colouring the connections graph).
 *  Weighted label propagation: everyone starts as their own group and repeatedly joins the group they
 *  share the most pictures with. Deterministic (fixed order, ties go to the lower id), so the same
 *  data always gives the same colours. Purely visual: it says nothing about how people are related. */
export interface GroupLink { a: number; b: number; weight: number }

export function findGroups(ids: number[], links: GroupLink[], rounds = 20): Map<number, number> {
  const label = new Map(ids.map((id) => [id, id]));
  const nbrs = new Map<number, { id: number; w: number }[]>(ids.map((id) => [id, []]));
  for (const l of links) {
    if (!nbrs.has(l.a) || !nbrs.has(l.b)) continue;
    nbrs.get(l.a)!.push({ id: l.b, w: l.weight });
    nbrs.get(l.b)!.push({ id: l.a, w: l.weight });
  }
  const strength = (id: number) => nbrs.get(id)!.reduce((s, x) => s + x.w, 0);
  const order = [...ids].sort((x, y) => strength(y) - strength(x) || x - y);
  for (let r = 0; r < rounds; r++) {
    let changed = false;
    for (const id of order) {
      const votes = new Map<number, number>();
      for (const { id: other, w } of nbrs.get(id)!) votes.set(label.get(other)!, (votes.get(label.get(other)!) ?? 0) + w);
      if (!votes.size) continue;
      let best = label.get(id)!, bestW = votes.get(best) ?? -1;
      for (const [g, w] of votes) if (w > bestW || (w === bestW && g < best)) { best = g; bestW = w; }
      if (best !== label.get(id)) { label.set(id, best); changed = true; }
    }
    if (!changed) break;
  }
  // Renumber 0..k-1, biggest group first.
  const size = new Map<number, number>();
  for (const g of label.values()) size.set(g, (size.get(g) ?? 0) + 1);
  const ranked = [...size.keys()].sort((x, y) => size.get(y)! - size.get(x)! || x - y);
  const index = new Map(ranked.map((g, i) => [g, i]));
  return new Map([...label].map(([id, g]) => [id, index.get(g)!]));
}

/** Eight distinct, colour-blind-friendly hues that read on light and dark backgrounds; groups beyond
 *  the eighth share a neutral colour. */
export const GROUP_COLORS = ["#4f8cff", "#ff7a59", "#2ec4b6", "#c77dff", "#ffb703", "#ef476f", "#06d6a0", "#8ecae6"];
export const OTHER_COLOR = "#9aa4b2";
export const groupColor = (g: number | undefined) => (g !== undefined && g < GROUP_COLORS.length ? GROUP_COLORS[g] : OTHER_COLOR);

/** Tidy groups for drawing: someone alone in a group joins the group they share the most pictures with
 *  (over all their connections), and while there are more than ``maxGroups`` groups the smallest joins
 *  the group it is most connected to. People with no connections stay on their own. Renumbered biggest
 *  first. Deterministic. */
export function refineGroups(groups: Map<number, number>, links: GroupLink[], maxGroups = GROUP_COLORS.length): Map<number, number> {
  const g = new Map(groups);
  const ties = (members: Set<number>) => {
    const votes = new Map<number, number>();
    for (const l of links) {
      const inA = members.has(l.a), inB = members.has(l.b);
      if (inA === inB || !g.has(l.a) || !g.has(l.b)) continue;
      const other = g.get(inA ? l.b : l.a)!;
      votes.set(other, (votes.get(other) ?? 0) + l.weight);
    }
    let best: number | null = null, bestW = 0;
    for (const [grp, w] of votes) if (w > bestW || (w === bestW && best !== null && grp < best)) { best = grp; bestW = w; }
    return best;
  };
  const sizes = () => { const s = new Map<number, Set<number>>(); for (const [id, grp] of g) { if (!s.has(grp)) s.set(grp, new Set()); s.get(grp)!.add(id); } return s; };
  for (const [, members] of [...sizes()].sort((a, b) => a[0] - b[0])) {
    if (members.size !== 1) continue;
    const target = ties(members);
    if (target !== null) for (const id of members) g.set(id, target);
  }
  for (;;) {
    const s = [...sizes()];
    if (s.filter(([, m]) => m.size > 1).length <= maxGroups) break;
    const candidates = s.filter(([, m]) => ties(m) !== null).sort((a, b) => a[1].size - b[1].size || b[0] - a[0]);
    if (!candidates.length) break;
    const smallest = candidates[0][1];
    const target = ties(smallest)!;
    for (const id of smallest) g.set(id, target);
  }
  const s = sizes();
  const ranked = [...s.keys()].sort((x, y) => s.get(y)!.size - s.get(x)!.size || x - y);
  const index = new Map(ranked.map((grp, i) => [grp, i]));
  return new Map([...g].map(([id, grp]) => [id, index.get(grp)!]));
}
