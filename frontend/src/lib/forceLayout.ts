/**
 * A small, deterministic force-directed layout (no library): linked people pull together, everyone
 * pushes everyone apart, a gentle pull keeps the picture centred, and circles never overlap.
 * The same data always gives the same picture (no randomness), so the graph does not jump around.
 */
export interface LayoutNode { id: number; radius: number }
export interface LayoutLink { a: number; b: number; weight: number }
export type Positions = Map<number, { x: number; y: number }>;

export function forceLayout(nodes: LayoutNode[], links: LayoutLink[], opts: { width: number; height: number; iterations?: number; gap?: number }): Positions {
  const { width, height } = opts;
  const n = nodes.length;
  const pos: Positions = new Map();
  if (!n) return pos;
  const cx = width / 2, cy = height / 2;
  // Start on a golden-angle spiral (strongest first, in the middle): deterministic and well spread.
  const golden = Math.PI * (3 - Math.sqrt(5));
  const spread = Math.min(width, height) * 0.45;
  nodes.forEach((node, i) => {
    const r = spread * Math.sqrt((i + 0.5) / n);
    pos.set(node.id, { x: cx + r * Math.cos(i * golden), y: cy + r * Math.sin(i * golden) });
  });
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const xs = nodes.map((node) => pos.get(node.id)!.x);
  const ys = nodes.map((node) => pos.get(node.id)!.y);
  const radius = nodes.map((node) => node.radius);
  const maxW = Math.max(1, ...links.map((l) => l.weight));
  const springs = links
    .filter((l) => index.has(l.a) && index.has(l.b))
    .map((l) => ({ i: index.get(l.a)!, j: index.get(l.b)!, strength: 0.02 + 0.08 * Math.sqrt(l.weight / maxW) }));
  const area = width * height;
  const k = Math.sqrt(area / n) * 0.42;                      // ideal distance
  const iterations = opts.iterations ?? 320;
  let temperature = Math.min(width, height) * 0.08;
  for (let step = 0; step < iterations; step++) {
    const dx = new Float64Array(n), dy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let x = xs[i] - xs[j], y = ys[i] - ys[j];
        let d2 = x * x + y * y;
        if (d2 < 0.01) { x = 0.1 * (i - j); y = 0.1; d2 = x * x + y * y; }
        const d = Math.sqrt(d2);
        const push = (k * k) / d;                              // repulsion
        const minGap = radius[i] + radius[j] + 6;
        const overlap = d < minGap ? (minGap - d) * 2 : 0;    // collision
        const f = (push + overlap) / d;
        dx[i] += x * f; dy[i] += y * f; dx[j] -= x * f; dy[j] -= y * f;
      }
    }
    for (const s of springs) {
      const x = xs[s.i] - xs[s.j], y = ys[s.i] - ys[s.j];
      const d = Math.max(0.01, Math.sqrt(x * x + y * y));
      const pull = (d * d / k) * s.strength;
      const fx = (x / d) * pull, fy = (y / d) * pull;
      dx[s.i] -= fx; dy[s.i] -= fy; dx[s.j] += fx; dy[s.j] += fy;
    }
    for (let i = 0; i < n; i++) {
      dx[i] += (cx - xs[i]) * 0.06;                            // centring (keeps loose groups near)
      dy[i] += (cy - ys[i]) * 0.06 * (width / height);
      const len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 1;
      const move = Math.min(len, temperature);
      xs[i] += (dx[i] / len) * move;                           // free movement; fitted to the box below
      ys[i] += (dy[i] / len) * move;
    }
    temperature *= 0.985;
  }
  // Turn the picture so its longest side runs along the box's longest side (a wide box gets a wide
  // picture): rotate by the main direction of the points (principal axis).
  if (n > 2) {
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy) - (width >= height ? 0 : Math.PI / 2);
    const cos = Math.cos(-angle), sin = Math.sin(-angle);
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx, dy = ys[i] - my;
      xs[i] = mx + dx * cos - dy * sin;
      ys[i] = my + dx * sin + dy * cos;
    }
  }
  // Fit the whole picture into the box (same scale both ways), leaving room for the circles.
  const pad = Math.max(...radius) + 18;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, xs[i]); maxX = Math.max(maxX, xs[i]); minY = Math.min(minY, ys[i]); maxY = Math.max(maxY, ys[i]);
  }
  const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
  const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY, 1.6);
  const offX = (width - spanX * scale) / 2, offY = (height - spanY * scale) / 2;
  for (let i = 0; i < n; i++) {
    xs[i] = n === 1 ? cx : offX + (xs[i] - minX) * scale;
    ys[i] = n === 1 ? cy : offY + (ys[i] - minY) * scale;
  }
  resolveOverlaps(xs, ys, radius, width, height, opts.gap ?? 6);
  nodes.forEach((node, i) => pos.set(node.id, { x: xs[i], y: ys[i] }));
  return pos;
}

/** Push apart circles that touch (after fitting the picture to the box), keeping a ``gap`` between
 *  them and every circle inside the box. Deterministic. */
export function resolveOverlaps(xs: number[], ys: number[], radius: number[], width: number, height: number, gap = 6, rounds = 400) {
  const n = xs.length;
  const clamp = (i: number) => {
    xs[i] = Math.min(width - radius[i] - 2, Math.max(radius[i] + 2, xs[i]));
    ys[i] = Math.min(height - radius[i] - 2, Math.max(radius[i] + 2, ys[i]));
  };
  for (let round = 0; round < rounds; round++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = xs[j] - xs[i], dy = ys[j] - ys[i];
        let d = Math.sqrt(dx * dx + dy * dy);
        const want = radius[i] + radius[j] + gap;
        if (d >= want) continue;
        if (d < 0.01) { dx = Math.cos(i + j); dy = Math.sin(i + j); d = 1; }
        const push = (want - d) / 2 + 0.01;
        const ux = dx / d, uy = dy / d;
        xs[i] -= ux * push; ys[i] -= uy * push; xs[j] += ux * push; ys[j] += uy * push;
        clamp(i); clamp(j);
        moved = true;
      }
    }
    if (!moved) break;
  }
}

/** Shrink circle sizes so that all circles together cover at most ``share`` of the box. */
export function fitRadii(radii: number[], width: number, height: number, share = 0.28): number {
  const area = radii.reduce((sum, r) => sum + Math.PI * r * r, 0);
  return area > share * width * height ? Math.sqrt((share * width * height) / area) : 1;
}
