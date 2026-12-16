/** Kruskal's maximum spanning forest keeps every connected component traversable
 * while using at most one fewer line than people in each component. */
export function graphBackbone<T extends { a: number; b: number; pictures: number }>(links: readonly T[]): Set<T> {
  const parent = new Map<number, number>();
  function root(id: number): number {
    const next = parent.get(id);
    if (next === undefined) return id;
    const top = root(next);
    parent.set(id, top);
    return top;
  }
  const result = new Set<T>();
  for (const link of [...links].sort((x, y) => y.pictures - x.pictures || x.a - y.a || x.b - y.b)) {
    const a = root(link.a), b = root(link.b);
    if (a === b) continue;
    parent.set(a, b);
    result.add(link);
  }
  return result;
}
