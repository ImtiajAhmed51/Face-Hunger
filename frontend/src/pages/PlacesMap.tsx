import { PlacesBasemap, project, type PlacesCamera } from "./PlacesBasemap";
import { VirtualGrid } from "../virtual/VirtualGrid";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { number } from "../api";
import { useResource } from "../hooks";
import { useViewer } from "../contexts/ViewerContext";
import { Button } from "@/components/primitives/button";
import { Icon } from "../components/Icon";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { faceThumb } from "../lib/faceThumb";

interface GeoMedia {
  id: number;
  kind: "photo" | "video";
  name: string;
  captured_at: string | null;
  lat: number;
  lon: number;
}

interface GeoPerson {
  id: number;
  display_name: string;
  representative_face_id: number | null;
  geo_count: number;
}

interface MapData {
  items: GeoMedia[];
  total: number;
  people: GeoPerson[];
}

interface Cluster {
  key: string;
  x: number;
  y: number;
  lat: number;
  lon: number;
  items: GeoMedia[];
}

const MAX_ZOOM = 32768;
const clusterLevelFor = (zoom: number) => Math.round(Math.log(zoom) / Math.log(1.5));
type MapPoint = { x: number; y: number };
type CameraMove = { factor: number; x: number; y: number; dx: number; dy: number };
type TrackpadGesture = MouseEvent & { scale: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function PlacesMap() {
  const [searchParams, setSearchParams] = useSearchParams();
  const personParam = searchParams.get("person");
  const focusParam = searchParams.get("focus");
  const selectedPerson = personParam ? Number(personParam) : null;

  const query = selectedPerson ? `/map?person_id=${selectedPerson}` : "/map";
  const data = useResource<MapData>(query);
  const viewer = useViewer();

  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 920, h: 540 });
  const [camera, setCamera] = useState<PlacesCamera>({ cx: 0.5, cy: 0.42, zoom: 1.8 });
  const [clusterLevel, setClusterLevel] = useState(() => clusterLevelFor(camera.zoom));
  const [pointerActive, setPointerActive] = useState(false);
  const [selectedCluster, setSelectedCluster] = useState<Cluster | null>(null);
  const fitted = useRef("");
  const drawer = useRef<HTMLElement>(null);
  const pin = useRef<HTMLButtonElement | null>(null);
  const pointers = useRef(new Map<number, MapPoint>());
  const pointerStart = useRef<{ point: MapPoint; onPin: boolean } | null>(null);
  const dragged = useRef(false);
  const pendingMoves = useRef<CameraMove[]>([]);
  const moveFrame = useRef(0);

  const items = data.data?.items ?? [];
  const people = data.data?.people ?? [];

  const cancelMoves = useCallback(() => {
    cancelAnimationFrame(moveFrame.current);
    moveFrame.current = 0;
    pendingMoves.current = [];
  }, []);
  useEffect(() => cancelMoves, [cancelMoves]);

  const moveCamera = useCallback((factor: number, x: number, y: number, dx = 0, dy = 0) => {
    pendingMoves.current.push({ factor, x, y, dx, dy });
    if (moveFrame.current) return;
    moveFrame.current = requestAnimationFrame(() => {
      const moves = pendingMoves.current;
      pendingMoves.current = [];
      moveFrame.current = 0;
      setCamera(previous => moves.reduce((current, move) => {
        const zoom = clamp(current.zoom * move.factor, 1.1, MAX_ZOOM);
        return {
          zoom,
          cx: clamp(current.cx + move.x / (512 * current.zoom) - (move.x + move.dx) / (512 * zoom), 0, 1),
          cy: clamp(current.cy + move.y / (512 * current.zoom) - (move.y + move.dy) / (512 * zoom), 0, 1),
        };
      }, previous));
    });
  }, []);

  const zoomBy = (factor: number) => moveCamera(factor, 0, 0);

  useEffect(() => {
    if (!canvas) return;
    let nativeScale: number | null = null;
    const zoomAt = (factor: number, event: MouseEvent) => {
      const bounds = canvas.getBoundingClientRect();
      const x = event.clientX - bounds.left - canvas.clientLeft - canvas.clientWidth / 2;
      const y = event.clientY - bounds.top - canvas.clientTop - canvas.clientHeight / 2;
      moveCamera(factor, Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0);
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (!event.deltaY || pointers.current.size || nativeScale !== null) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      const rate = event.ctrlKey ? 0.004 : 0.0015;
      zoomAt(Math.exp(clamp(-event.deltaY * unit * rate, -0.18, 0.18)), event);
    };
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      nativeScale = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as TrackpadGesture;
      if (nativeScale === null || !Number.isFinite(gesture.scale) || gesture.scale <= 0) return;
      if (!pointers.current.size) zoomAt((gesture.scale / nativeScale) ** 0.65, gesture);
      nativeScale = gesture.scale;
    };
    const onGestureEnd = () => { nativeScale = null; };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("gesturestart", onGestureStart, { passive: false });
    canvas.addEventListener("gesturechange", onGestureChange, { passive: false });
    canvas.addEventListener("gestureend", onGestureEnd);
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("gesturestart", onGestureStart);
      canvas.removeEventListener("gesturechange", onGestureChange);
      canvas.removeEventListener("gestureend", onGestureEnd);
    };
  }, [canvas, moveCamera]);

  const movePointer = (event: PointerEvent<HTMLDivElement>) => {
    const active = pointers.current;
    const previous = active.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    const other = [...active].find(([id]) => id !== event.pointerId)?.[1];
    active.set(event.pointerId, next);
    const dx = next.x - previous.x;
    const dy = next.y - previous.y;
    if (!other) {
      const start = pointerStart.current?.point;
      const origin = !dragged.current && start ? start : previous;
      if (!dragged.current && Math.hypot(next.x - origin.x, next.y - origin.y) <= 4) return;
      dragged.current = true;
      moveCamera(1, 0, 0, next.x - origin.x, next.y - origin.y);
      return;
    }
    const node = event.currentTarget;
    const bounds = node.getBoundingClientRect();
    const oldDistance = Math.max(24, Math.hypot(previous.x - other.x, previous.y - other.y));
    const distance = Math.max(24, Math.hypot(next.x - other.x, next.y - other.y));
    moveCamera((distance / oldDistance) ** 0.65,
      (previous.x + other.x) / 2 - bounds.left - node.clientLeft - node.clientWidth / 2,
      (previous.y + other.y) / 2 - bounds.top - node.clientTop - node.clientHeight / 2, dx / 2, dy / 2);
  };

  useEffect(() => {
    const el = canvas;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 80 && rect.height > 80) {
        setSize({ w: rect.width, h: rect.height });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [canvas]);

  const fitToItems = useCallback((list: GeoMedia[], focusId?: number | null) => {
    cancelMoves();
    if (!list.length) {
      setClusterLevel(clusterLevelFor(1.8));
      setCamera({ cx: 0.5, cy: 0.42, zoom: 1.8 });
      return;
    }
    if (focusId) {
      const target = list.find((i) => i.id === focusId);
      if (target) {
        const [px, py] = project(target.lat, target.lon);
        setClusterLevel(clusterLevelFor(180));
        setCamera({ cx: px, cy: py, zoom: 180 });
        return;
      }
    }
    let minX = 1, maxX = 0, minY = 1, maxY = 0;
    for (const item of list) {
      const [px, py] = project(item.lat, item.lon);
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const spanX = Math.max(0.0006, maxX - minX);
    const spanY = Math.max(0.0006, maxY - minY);
    const worldSide = Math.min(size.w, size.h) * 0.72;
    const z = Math.max(1.4, Math.min(640, worldSide / (Math.max(spanX, spanY) * 512)));
    setClusterLevel(clusterLevelFor(z));
    setCamera({ cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, zoom: z });
  }, [cancelMoves, size.w, size.h]);

  useEffect(() => {
    if (!data.data || !canvas || Math.abs(size.w - canvas.clientWidth) > 1 || Math.abs(size.h - canvas.clientHeight) > 1) return;
    const key = JSON.stringify([query, focusParam, data.data.items.length > 0]);
    if (fitted.current === key) return;
    fitted.current = key;
    fitToItems(data.data.items, focusParam ? Number(focusParam) : null);
    setSelectedCluster(null);
  }, [data.data, focusParam, fitToItems, query, canvas, size]);

  // Keep the same groups through continuous zoom. Recluster once the gesture settles.
  useEffect(() => {
    const level = clusterLevelFor(camera.zoom);
    if (pointerActive || level === clusterLevel) return;
    const timer = window.setTimeout(() => setClusterLevel(level), 160);
    return () => window.clearTimeout(timer);
  }, [camera.zoom, clusterLevel, pointerActive]);

  const clusters = useMemo<Cluster[]>(() => {
    // Anchor buckets to world coordinates so panning can never swap a cluster's cover or members.
    const cell = 62 / (512 * 1.5 ** clusterLevel);
    const buckets = new Map<string, { sumX: number; sumY: number; items: GeoMedia[] }>();
    for (const item of items) {
      const [x, y] = project(item.lat, item.lon);
      const key = `${Math.floor(x / cell)}:${Math.floor(y / cell)}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.sumX += x;
        existing.sumY += y;
        existing.items.push(item);
      } else {
        buckets.set(key, { sumX: x, sumY: y, items: [item] });
      }
    }
    return [...buckets.entries()].map(([key, b]) => ({
      key: `${clusterLevel}:${key}`,
      x: b.sumX / b.items.length,
      y: b.sumY / b.items.length,
      lat: b.items[0].lat,
      lon: b.items[0].lon,
      items: b.items,
    }));
  }, [items, clusterLevel]);

  const scale = 512 * camera.zoom;
  const visibleClusters = clusters.flatMap(cluster => {
    const x = size.w / 2 + (cluster.x - camera.cx) * scale;
    const y = size.h / 2 + (cluster.y - camera.cy) * scale;
    return x < -80 || x > size.w + 80 || y < -80 || y > size.h + 80 ? [] : [{ cluster, x, y }];
  });

  useEffect(() => {
    if (selectedCluster) drawer.current?.focus({ preventScroll: false });
  }, [selectedCluster]);
  const selectedIds = useMemo(() => selectedCluster?.items.map(item => item.id) ?? [], [selectedCluster]);
  const clearPerson = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("person");
    setSearchParams(next);
  };

  return (
    <section className="photos-page photos-bento-page places-bento-page">
      <div className="photos-hero-card places-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Places</h1>
            {data.data && (
              <div className="photos-hero-stats" aria-label="Map summary">
                <span className="photos-stat-pill">
                  <strong>{number(items.length)}</strong>
                  <span>geotagged</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(visibleClusters.length)}</strong>
                  <span>{visibleClusters.length === 1 ? "spot" : "spots"} in view</span>
                </span>
                {people.length > 0 && (
                  <span className="photos-stat-pill">
                    <strong>{number(people.length)}</strong>
                    <span>people</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            {selectedPerson !== null && (
              <Button className="button small" onClick={clearPerson}>
                <Icon name="close" size={14} />
                Show everyone
              </Button>
            )}
            {items.length > 0 && (
              <Button className="button small photos-organize" onClick={() => fitToItems(items)}>
                <Icon name="expand" size={15} />
                Fit all
              </Button>
            )}
            <Link className="button small" to="/photos">
              <Icon name="photo" size={15} />
              Photos
            </Link>
          </div>
        </header>
      </div>

      <div className="photos-results photos-stage-card places-stage-card">
        <ErrorNotice error={data.error} retry={data.reload} />
        {data.loading && !data.data && <GallerySkeleton label="Loading geotagged collection" />}

        {!data.error && data.data && data.data.total === 0 && !selectedPerson ? (
          <Empty
            icon="photo"
            title="No geotagged photos yet"
            description="Photos and videos containing EXIF or QuickTime GPS coordinates automatically appear on this map."
          />
        ) : data.data && (
          <div className="places-wrap">
            {people.length > 0 && (
              <div className="places-people-bar" role="group" aria-label="Filter map by person">
                <button
                  type="button"
                  aria-pressed={selectedPerson === null}
                  className={`places-person-chip${selectedPerson === null ? " is-active" : ""}`}
                  onClick={clearPerson}
                >
                  <Icon name="people" size={15} />
                  <span>Everyone</span>
                  <small>{number(data.data.total)}</small>
                </button>
                {people.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={selectedPerson === p.id}
                    className={`places-person-chip${selectedPerson === p.id ? " is-active" : ""}`}
                    onClick={() => setSearchParams({ person: String(p.id) })}
                  >
                    {p.representative_face_id && (
                      <span className="places-chip-face">
                        <img src={faceThumb(p.representative_face_id)} alt="" loading="lazy" />
                      </span>
                    )}
                    <span>{p.display_name}</span>
                    <small>{number(p.geo_count)}</small>
                  </button>
                ))}
              </div>
            )}

            <div
              ref={setCanvas}
              className="places-canvas"
              role="region"
              aria-label="Interactive photo map"
              onPointerDown={event => {
                const target = event.target as Element;
                const onPin = !!target.closest(".places-pin");
                const active = pointers.current;
                if (event.button !== 0 || (!onPin && target.closest("button, a")) || active.size >= 2) return;
                const point = { x: event.clientX, y: event.clientY };
                if (!active.size) {
                  pointerStart.current = { point, onPin };
                  dragged.current = false;
                  setPointerActive(true);
                } else {
                  dragged.current = true;
                }
                // Capture on the pin for normal taps so the browser still delivers its click there.
                (target.closest(".places-pin") ?? event.currentTarget).setPointerCapture(event.pointerId);
                active.set(event.pointerId, point);
              }}
              onPointerMove={movePointer}
              onLostPointerCapture={event => {
                if (!pointers.current.delete(event.pointerId) || pointers.current.size) return;
                pointerStart.current = null;
                setPointerActive(false);
              }}
              onPointerUp={event => {
                if (!pointers.current.delete(event.pointerId) || pointers.current.size) return;
                if (!dragged.current && pointerStart.current && !pointerStart.current.onPin) setSelectedCluster(null);
                pointerStart.current = null;
                setPointerActive(false);
              }}
              onClickCapture={event => {
                if (dragged.current && event.detail && (event.target as Element).closest(".places-pin")) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
            >
              <PlacesBasemap camera={camera} size={size} />

              {visibleClusters.map(({ cluster, x, y }) => {
                const cover = cluster.items[0];
                const active = !!selectedCluster && cluster.items.some(item => item.id === selectedCluster.items[0].id);
                return (
                  <button
                    key={cluster.key}
                    type="button"
                    className={`places-pin${active ? " is-active" : ""}`}
                    style={{ left: x, top: y }}
                    aria-label={`${cluster.items.length} geotagged item${cluster.items.length === 1 ? "" : "s"}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      pin.current = e.currentTarget;
                      setSelectedCluster(cluster);
                    }}
                  >
                    <img src={`/api/media/${cover.id}/thumbnail`} alt="" loading="lazy" draggable={false} />
                    {cluster.items.length > 1 && <span className="places-pin-count">{cluster.items.length}</span>}
                  </button>
                );
              })}

              <div className="places-controls" role="group" aria-label="Map zoom controls">
                <button type="button" className="places-ctrl-btn" aria-label="Zoom in" onClick={() => zoomBy(1.6)}>
                  <Icon name="plus" size={17} />
                </button>
                <button type="button" className="places-ctrl-btn" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.6)}>
                  <Icon name="minus" size={17} />
                </button>
                <button type="button" className="places-ctrl-btn" aria-label="Fit all pins" title="Fit all pins" onClick={() => fitToItems(items)}>
                  <Icon name="expand" size={15} />
                </button>
              </div>

              <div className="places-badge">
                <Icon name="share" size={13} />
                <span>{number(items.length)} geotagged · {number(visibleClusters.length)} {visibleClusters.length === 1 ? "spot" : "spots"} in view</span>
              </div>
            </div>

            {selectedCluster && (
              <section ref={drawer} className="places-location-section" tabIndex={-1} aria-label="Photos at selected location">
                <div className="places-location-head">
                  <div>
                    <h2>At this location</h2>
                    <p>{number(selectedIds.length)} {selectedIds.length === 1 ? "item" : "items"} · {selectedCluster.lat.toFixed(4)}, {selectedCluster.lon.toFixed(4)}</p>
                  </div>
                  <div className="inline-actions">
                    <Button type="button" className="button primary small" onClick={() => viewer.openIds(selectedIds, selectedIds[0])}>Open all</Button>
                    <Button type="button" className="icon-button" aria-label="Close location" onClick={() => {
                      setSelectedCluster(null);
                      pin.current?.focus();
                    }}><Icon name="close" size={16} /></Button>
                  </div>
                </div>
                <VirtualGrid<GeoMedia> compact gap={6} count={selectedIds.length} label="Location media"
                  getItem={index => selectedCluster.items[index]} onOpen={(_, item) => viewer.openIds(selectedIds, item.id)}
                  renderCell={item => item && (
                    <button type="button" className="timeline-tile" tabIndex={-1} aria-label={item.name}
                      onClick={() => viewer.openIds(selectedIds, item.id)}>
                      <span className="tile-media" data-viewer-home={item.id}><Thumbnail src={`/api/media/${item.id}/thumbnail?size=384`} alt="" /></span>
                      {item.kind === "video" && <span className="media-duration"><Icon name="play" size={12} />Video</span>}
                    </button>
                  )} />
              </section>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
export default PlacesMap;
