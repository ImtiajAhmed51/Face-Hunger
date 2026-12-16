import { useEffect, useState } from "react";

const assets = import.meta.glob<string>("../assets/bangladesh-detail/*.json.gz", {
  eager: true, query: "?url&no-inline", import: "default",
});

export type DetailLabel = [lon: number, lat: number, rank: number, name: string];
type DetailTile = { roads: [rank: number, coordinates: number[]][]; labels: DetailLabel[] };

const cache = new Map<string, Promise<DetailTile | undefined>>();
const EMPTY_TILES: DetailTile[] = [];

function loadTile(url: string) {
  const existing = cache.get(url);
  if (existing) {
    cache.delete(url);
    cache.set(url, existing);
    return existing;
  }
  const pending = fetch(url).then(async response => {
    if (!response.ok || !response.body) throw Error("Could not load map detail");
    const json = response.body.pipeThrough(new DecompressionStream("gzip"));
    return await new Response(json).json() as DetailTile;
  }).catch(() => {
    if (cache.get(url) === pending) cache.delete(url);
    return undefined;
  });
  cache.set(url, pending);
  if (cache.size > 48) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return pending;
}

export function detailUrls(cx: number, cy: number, zoom: number, width: number, height: number) {
  if (zoom < 600) return [];
  const scale = 512 * zoom;
  const halfWidth = (width / 2 + 36) / scale;
  const halfHeight = (height / 2 + 36) / scale;
  const longitude = (x: number) => 360 * x - 180;
  const latitude = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
  const minX = Math.floor(longitude(cx - halfWidth) * 4);
  const maxX = Math.floor(longitude(cx + halfWidth) * 4);
  const minY = Math.floor(latitude(cy + halfHeight) * 4);
  const maxY = Math.floor(latitude(cy - halfHeight) * 4);
  const urls: string[] = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      const url = assets[`../assets/bangladesh-detail/${x}_${y}.json.gz`];
      if (url) urls.push(url);
    }
  }
  return urls;
}

export function useDetailTiles(urls: string[]) {
  const key = urls.join("\n");
  const [loaded, setLoaded] = useState(EMPTY_TILES);

  useEffect(() => {
    if (!key) return;
    let current = true;
    void Promise.all(key.split("\n").map(loadTile)).then(tiles => {
      if (current) setLoaded(tiles.filter(tile => tile !== undefined));
    });
    return () => { current = false; };
  }, [key]);

  return key ? loaded : EMPTY_TILES;
}
