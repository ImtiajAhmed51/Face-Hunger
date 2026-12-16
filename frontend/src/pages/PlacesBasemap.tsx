import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import atlasUrl from "../assets/natural-earth.json?url";
import bangladeshRoadsUrl from "../assets/bangladesh-roads.json?url";
import { detailUrls, useDetailTiles } from "./placesDetail";

type Point = [number, number];
type City = [number, number, string, number, number];
type Atlas = { land: Point[][][]; borders: Point[][]; rivers: Point[][]; roads: Point[][]; cities: City[] };

export type PlacesCamera = { cx: number; cy: number; zoom: number };
type MapSize = { w: number; h: number };

/** Web Mercator, in normalized world coordinates shared by the map and the photo pins. */
export function project(lat: number, lon: number): Point {
  const rad = Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180;
  return [(lon + 180) / 360, (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2];
}

function shape(lines: Point[][], closed = false) {
  const path = new Path2D();
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const line of lines) {
    line.forEach(([lon, lat], index) => {
      const [x, y] = project(lat, lon);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      if (index === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    });
    if (closed) path.closePath();
  }
  return { path, left, top, right, bottom };
}

function prepare(data: Atlas, bangladeshRoads: Point[][]) {
  return {
    land: data.land.map(polygon => shape(polygon, true)),
    borders: data.borders.map(line => shape([line])),
    rivers: data.rivers.map(line => shape([line])),
    roads: data.roads.map(line => shape([line])),
    bangladeshRoads: bangladeshRoads.map(line => shape([line])),
    cities: data.cities.map(([lon, lat, name, population, rank]) => ({
      point: project(lat, lon), name, population, rank,
    })),
  };
}

let pendingAtlas: Promise<ReturnType<typeof prepare>> | undefined;
function loadAtlas() {
  pendingAtlas ??= Promise.all([
    fetch(atlasUrl).then(response => {
      if (!response.ok) throw Error("Could not load the offline map.");
      return response.json() as Promise<Atlas>;
    }),
    fetch(bangladeshRoadsUrl)
      .then(async response => response.ok ? (await response.json() as { roads: Point[][] }).roads : [])
      .catch(() => [] as Point[][]),
  ]).then(([atlas, roads]) => {
    return prepare(atlas, roads);
  }).catch(error => {
    pendingAtlas = undefined;
    throw error;
  });
  return pendingAtlas;
}

type LoadedTile = ReturnType<typeof useDetailTiles>[number];
const preparedTiles = new WeakMap<LoadedTile, ReturnType<typeof prepareTile>>();

function prepareTile(tile: LoadedTile) {
  const roads: Point[][][] = [[], [], []];
  for (const [rank, coordinates] of tile.roads) {
    const line: Point[] = [];
    for (let index = 0; index < coordinates.length; index += 2) {
      line.push([coordinates[index], coordinates[index + 1]]);
    }
    roads[rank].push(line);
  }
  const labels = tile.labels
    .map(([lon, lat, rank, name]) => ({ point: project(lat, lon), rank, name }));
  return { roads: roads.map(lines => shape(lines)), labels };
}

function prepareDetail(tiles: LoadedTile[]) {
  const prepared = tiles.map(tile => {
    const existing = preparedTiles.get(tile);
    if (existing) return existing;
    const next = prepareTile(tile);
    preparedTiles.set(tile, next);
    return next;
  });
  return {
    roads: [0, 1, 2].map(rank => prepared.map(tile => tile.roads[rank])),
    labels: prepared.flatMap(tile => tile.labels).sort((left, right) => left.rank - right.rank),
  };
}

function draw(canvas: HTMLCanvasElement, atlas: ReturnType<typeof prepare>, detail: ReturnType<typeof prepareDetail>,
  size: MapSize, camera: PlacesCamera) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(size.w * ratio);
  const h = Math.round(size.h * ratio);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const palette = getComputedStyle(canvas);
  const color = (name: string) => palette.getPropertyValue(`--places-${name}`).trim();
  const scale = 512 * camera.zoom;
  const dx = size.w / 2 - camera.cx * scale;
  const dy = size.h / 2 - camera.cy * scale;
  const visible = ({ left, top, right, bottom }: ReturnType<typeof shape>) =>
    right * scale + dx >= -2 && left * scale + dx <= size.w + 2
    && bottom * scale + dy >= -2 && top * scale + dy <= size.h + 2;

  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.fillStyle = color("water");
  ctx.fillRect(0, 0, size.w, size.h);
  ctx.transform(scale, 0, 0, scale, dx, dy);
  ctx.fillStyle = color("land");
  for (const area of atlas.land) if (visible(area)) ctx.fill(area.path, "evenodd");

  const stroke = (shapes: ReturnType<typeof shape>[], tone: string, width: number) => {
    ctx.strokeStyle = color(tone);
    ctx.lineWidth = width / scale;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const item of shapes) if (visible(item)) ctx.stroke(item.path);
  };
  stroke(atlas.borders, "border", 0.9);
  if (camera.zoom >= 7) stroke(atlas.rivers, "river", camera.zoom >= 64 ? 1.4 : 0.8);
  if (camera.zoom >= 4500) stroke(detail.roads[2], "service-road", 1);
  if (camera.zoom >= 1450) {
    stroke(detail.roads[1], "road-edge", camera.zoom >= 4500 ? 3.4 : 2.3);
    stroke(detail.roads[1], "local-road", camera.zoom >= 4500 ? 2.2 : 1.25);
  }
  if (camera.zoom >= 600) {
    stroke(detail.roads[0], "road-edge", camera.zoom >= 1450 ? 4 : 2.1);
    stroke(detail.roads[0], "local-road", camera.zoom >= 1450 ? 2.8 : 1.2);
  }
  if (camera.zoom >= 18) stroke(atlas.roads, "road", camera.zoom >= 96 ? 1.6 : 0.9);
  if (camera.zoom >= 32) stroke(atlas.bangladeshRoads, "road", camera.zoom >= 1450 ? 3 : camera.zoom >= 140 ? 1.5 : 0.8);

  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.font = "600 12px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 3;
  ctx.strokeStyle = color("land");
  ctx.fillStyle = color("label");
  const labelBoxes: [number, number, number][] = [];
  const shown = new Set<string>();
  const drawLabel = ({ point, name }: { point: Point; name: string }, road = false) => {
    const x = point[0] * scale + dx;
    const y = point[1] * scale + dy;
    if (x < 5 || x >= size.w - 14 || y < 12 || y >= size.h - 12 || shown.has(name)) return;
    const width = ctx.measureText(name).width + 14;
    const left = x + width <= size.w ? x : x - width;
    if (left < 0 || labelBoxes.some(([a, b, c]) => Math.abs(b - y) < 19 && left < c && left + width > a)) return;
    labelBoxes.push([left, y, left + width]);
    shown.add(name);
    if (!road) {
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeText(name, left + 6, y);
    ctx.fillText(name, left + 6, y);
  };
  for (const city of atlas.cities) {
    if (camera.zoom < 12 && city.rank > 3 && city.population < 1_000_000) continue;
    if (camera.zoom < 80 && city.rank > 6 && city.population < 100_000) continue;
    drawLabel(city);
  }
  const labelZoom = [600, 1000, 2200, 8000];
  for (const label of detail.labels) {
    if (camera.zoom < labelZoom[label.rank]) continue;
    ctx.font = label.rank === 3 ? "500 11px system-ui, sans-serif" : "600 12px system-ui, sans-serif";
    drawLabel(label, label.rank === 3);
  }
}

export function PlacesBasemap({ camera, size }: { camera: PlacesCamera; size: MapSize }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [atlas, setAtlas] = useState<ReturnType<typeof prepare>>();
  const [failed, setFailed] = useState(false);
  const tiles = useDetailTiles(detailUrls(camera.cx, camera.cy, camera.zoom, size.w, size.h));
  const detail = useMemo(() => prepareDetail(tiles), [tiles]);

  useEffect(() => {
    let active = true;
    void loadAtlas().then(data => { if (active) setAtlas(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, []);

  const repaint = useCallback(() => {
    if (canvas.current && atlas) draw(canvas.current, atlas, detail, size, camera);
  }, [atlas, detail, size, camera]);
  const latestRepaint = useRef(repaint);
  useLayoutEffect(() => {
    latestRepaint.current = repaint;
    repaint();
  }, [repaint]);

  useEffect(() => {
    const observer = new MutationObserver(() => latestRepaint.current());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <canvas ref={canvas} className="places-basemap" aria-hidden="true" data-ready={!!atlas} />
      {failed ? <span className="places-map-credit" role="status">Offline map unavailable</span>
        : atlas && <span className="places-map-credit">
          <a href="https://www.naturalearthdata.com/" target="_blank" rel="noreferrer">Natural Earth</a>
          {atlas.bangladeshRoads.length > 0 && <>
            {" · "}
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a>
          </>}
        </span>}
    </>
  );
}
