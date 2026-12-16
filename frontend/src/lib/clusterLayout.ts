/** Group-aware ("bubble") layout for the people connections graph. Deterministic: the same data and
 *  canvas size always give the same picture.
 *
 *  1. Each group is packed on its own: members start on a sunflower spiral (most pictures in the
 *     middle), connections pull them together, and circles are pushed apart until none touch.
 *  2. The groups, as bubbles, are placed the same way: groups with more pictures in common sit closer;
 *     the canvas shape (wide or tall) stretches the arrangement to match.
 *  3. Everything is scaled to fill the canvas (faces as large as fit, up to a maximum size).
 *  Purely visual: the numbers drawn come from the data, never from this layout. */
export interface LNode { id: number; radius: number; weight: number }
export interface LLink { a: number; b: number; weight: number }
export interface Bubble { group: number; x: number; y: number; r: number; members: number[] }
export interface ClusterLayout { pos: Map<number, { x: number; y: number }>; radius: Map<number, number>; bubbles: Bubble[]; scale: number }
export interface ClusterOptions { width: number; height: number; gap?: number; groupGap?: number; maxRadius?: number; padding?: number; labelSpace?: number }

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** Push apart circles closer than r1 + r2 + gap (no box: used before scaling). */
export function collide(xs: number[], ys: number[], rs: number[], gap: number, rounds = 300) {
  const n = xs.length;
  for (let round = 0; round < rounds; round++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = xs[j] - xs[i], dy = ys[j] - ys[i];
        let d = Math.sqrt(dx * dx + dy * dy);
        const want = rs[i] + rs[j] + gap;
        if (d >= want) continue;
        if (d < 1e-6) { dx = Math.cos(i * 7 + j); dy = Math.sin(i * 7 + j); d = 1; }
        // the smaller circle moves more, so big faces stay where the layout put them
        const share = rs[j] / (rs[i] + rs[j]);
        const push = want - d + 0.01, ux = dx / d, uy = dy / d;
        xs[i] -= ux * push * share; ys[i] -= uy * push * share;
        xs[j] += ux * push * (1 - share); ys[j] += uy * push * (1 - share);
        moved = true;
      }
    }
    if (!moved) return;
  }
}

/** Sunflower seeds: i-th point of a spiral that fills a disc evenly. */
function spiral(i: number, spacing: number) {
  const d = spacing * Math.sqrt(i), a = i * GOLDEN;
  return { x: d * Math.cos(a), y: d * Math.sin(a) };
}

/** Lay out circles linked by weighted springs, centred on 0,0. ``stretch`` > 1 spreads sideways. */
function relax(rs: number[], weights: number[], links: { i: number; j: number; w: number }[], gap: number,
  stretch = 1, iterations = 220) {
  const n = rs.length;
  const order = rs.map((_, i) => i).sort((a, b) => weights[b] - weights[a] || a - b);
  const mean = rs.reduce((s, r) => s + r, 0) / Math.max(1, n);
  const xs = new Array(n).fill(0), ys = new Array(n).fill(0);
  order.forEach((idx, rank) => { const p = spiral(rank, (mean * 2 + gap) * 0.62); xs[idx] = p.x * stretch; ys[idx] = p.y; });
  const maxW = Math.max(1e-9, ...links.map((l) => l.w));
  for (let it = 0; it < iterations; it++) {
    const cool = 1 - it / iterations;
    for (const { i, j, w } of links) {
      const dx = xs[j] - xs[i], dy = ys[j] - ys[i], d = Math.sqrt(dx * dx + dy * dy) || 1;
      const want = rs[i] + rs[j] + gap;
      if (d <= want) continue;
      const f = ((d - want) / d) * 0.08 * (0.25 + 0.75 * (w / maxW)) * cool;
      xs[i] += dx * f; ys[i] += dy * f; xs[j] -= dx * f; ys[j] -= dy * f;
    }
    for (let i = 0; i < n; i++) { xs[i] *= 1 - 0.02 * cool / stretch; ys[i] *= 1 - 0.02 * cool * stretch; }
    collide(xs, ys, rs, gap, 2);
  }
  collide(xs, ys, rs, gap, 400);
  return { xs, ys };
}

/** The smallest-ish circle around a set of circles (centre: middle of their extent). */
function enclose(xs: number[], ys: number[], rs: number[]) {
  const minX = Math.min(...xs.map((x, i) => x - rs[i])), maxX = Math.max(...xs.map((x, i) => x + rs[i]));
  const minY = Math.min(...ys.map((y, i) => y - rs[i])), maxY = Math.max(...ys.map((y, i) => y + rs[i]));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const r = Math.max(...xs.map((x, i) => Math.hypot(x - cx, ys[i] - cy) + rs[i]));
  return { cx, cy, r };
}

export function clusterLayout(nodes: LNode[], links: LLink[], groups: Map<number, number>, opts: ClusterOptions): ClusterLayout {
  const { width, height } = opts;
  const gap = opts.gap ?? 6, groupGap = opts.groupGap ?? 30, maxRadius = opts.maxRadius ?? 44;
  const padding = opts.padding ?? 14, labelSpace = opts.labelSpace ?? 16;
  const pos = new Map<number, { x: number; y: number }>(), radius = new Map<number, number>();
  if (!nodes.length) return { pos, radius, bubbles: [], scale: 1 };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const groupOf = (id: number) => groups.get(id) ?? -1 - id;          // no group: a group of one
  const members = new Map<number, LNode[]>();
  for (const n of nodes) { const g = groupOf(n.id); if (!members.has(g)) members.set(g, []); members.get(g)!.push(n); }

  // 1. pack each group
  const packed = new Map<number, { rel: Map<number, { x: number; y: number }>; r: number }>();
  for (const [g, list] of members) {
    const index = new Map(list.map((n, i) => [n.id, i]));
    const inner = links.filter((l) => index.has(l.a) && index.has(l.b) && l.a !== l.b)
      .map((l) => ({ i: index.get(l.a)!, j: index.get(l.b)!, w: l.weight }));
    const rs = list.map((n) => n.radius);
    const { xs, ys } = list.length === 1 ? { xs: [0], ys: [0] } : relax(rs, list.map((n) => n.weight), inner, gap);
    const c = enclose(xs, ys, rs);
    packed.set(g, { rel: new Map(list.map((n, i) => [n.id, { x: xs[i] - c.cx, y: ys[i] - c.cy }])), r: c.r + gap });
  }

  // 2. place the groups
  const gids = [...members.keys()];
  const gIndex = new Map(gids.map((g, i) => [g, i]));
  const between = new Map<string, { i: number; j: number; w: number }>();
  for (const l of links) {
    if (!byId.has(l.a) || !byId.has(l.b)) continue;
    const i = gIndex.get(groupOf(l.a))!, j = gIndex.get(groupOf(l.b))!;
    if (i === j) continue;
    const key = i < j ? `${i}-${j}` : `${j}-${i}`;
    const e = between.get(key) ?? { i: Math.min(i, j), j: Math.max(i, j), w: 0 };
    e.w += l.weight; between.set(key, e);
  }
  const gr = gids.map((g) => packed.get(g)!.r);
  const gw = gids.map((g) => members.get(g)!.reduce((s, n) => s + n.weight, 0));
  const stretch = Math.max(0.6, Math.min(1.8, Math.sqrt(width / Math.max(1, height))));
  const placed = gids.length === 1 ? { xs: [0], ys: [0] } : relax(gr, gw, [...between.values()], groupGap, stretch, 300);

  // turn the arrangement so its long side runs along the canvas's long side
  if (gids.length > 1) {
    let mx = 0, my = 0, total = 0;
    gids.forEach((_, i) => { const w = gr[i] * gr[i]; mx += placed.xs[i] * w; my += placed.ys[i] * w; total += w; });
    mx /= total; my /= total;
    let sxx = 0, syy = 0, sxy = 0;
    gids.forEach((_, i) => {
      const w = gr[i] * gr[i], dx = placed.xs[i] - mx, dy = placed.ys[i] - my;
      sxx += w * dx * dx; syy += w * dy * dy; sxy += w * dx * dy;
    });
    const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy) - (width >= height ? 0 : Math.PI / 2);
    const cos = Math.cos(-angle), sin = Math.sin(-angle);
    gids.forEach((_, i) => {
      const dx = placed.xs[i] - mx, dy = placed.ys[i] - my;
      placed.xs[i] = dx * cos - dy * sin; placed.ys[i] = dx * sin + dy * cos;
    });
  }

  // 3. absolute positions, then scale to fill the canvas
  const raw = new Map<number, { x: number; y: number }>();
  gids.forEach((g, i) => {
    for (const [id, p] of packed.get(g)!.rel) raw.set(id, { x: placed.xs[i] + p.x, y: placed.ys[i] + p.y });
  });
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, biggest = 0;
  for (const n of nodes) {
    const p = raw.get(n.id)!;
    minX = Math.min(minX, p.x - n.radius); maxX = Math.max(maxX, p.x + n.radius);
    minY = Math.min(minY, p.y - n.radius); maxY = Math.max(maxY, p.y + n.radius);
    biggest = Math.max(biggest, n.radius);
  }
  const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const scale = Math.min((width - 2 * padding) / bw, (height - 2 * padding - labelSpace) / bh, maxRadius / biggest);
  const ox = width / 2 - ((minX + maxX) / 2) * scale, oy = (height - labelSpace) / 2 - ((minY + maxY) / 2) * scale;
  for (const n of nodes) {
    const p = raw.get(n.id)!;
    pos.set(n.id, { x: ox + p.x * scale, y: oy + p.y * scale });
    radius.set(n.id, n.radius * scale);
  }
  const bubbles: Bubble[] = gids.map((g, i) => ({
    group: g, x: ox + placed.xs[i] * scale, y: oy + placed.ys[i] * scale, r: gr[i] * scale,
    members: members.get(g)!.map((n) => n.id),
  }));
  return { pos, radius, bubbles, scale };
}

/** Labels that fit: most important first, each placed under its face unless it would cover another
 *  label (or, with ``avoidFaces``, a face). ``k`` is the zoom; labels keep the same size on screen. */
export function placeLabels(items: { id: number; x: number; y: number; r: number; text: string; priority: number; force?: boolean }[],
  k: number, fontPx = 12, minScreenRadius = 9, avoidFaces = true): Set<number> {
  const font = fontPx / k, shown = new Set<number>();
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const hitsCircle = (b: { x0: number; y0: number; x1: number; y1: number }, self: number) => avoidFaces && items.some((c) => {
    if (c.id === self) return false;
    const nx = Math.max(b.x0, Math.min(c.x, b.x1)), ny = Math.max(b.y0, Math.min(c.y, b.y1));
    return (nx - c.x) ** 2 + (ny - c.y) ** 2 < c.r * c.r;
  });
  for (const it of [...items].sort((a, b) => Number(!!b.force) - Number(!!a.force) || b.priority - a.priority || a.id - b.id)) {
    if (!it.force && it.r * k < minScreenRadius) continue;
    const w = it.text.length * font * 0.58 + 6 / k, top = it.y + it.r + 3 / k;
    const box = { x0: it.x - w / 2, y0: top, x1: it.x + w / 2, y1: top + font * 1.3 };
    const clash = boxes.some((o) => box.x0 < o.x1 && box.x1 > o.x0 && box.y0 < o.y1 && box.y1 > o.y0) || hitsCircle(box, it.id);
    if (clash && !it.force) continue;
    boxes.push(box); shown.add(it.id);
  }
  return shown;
}
