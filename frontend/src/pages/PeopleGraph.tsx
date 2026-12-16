import { MediaFilterRail } from "../components/MediaFilterRail";
import { Button } from "@/components/primitives/button";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Link } from "react-router-dom";
import { number, queryString } from "../api";
import { Icon } from "../components/Icon";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { useViewer } from "../contexts/ViewerContext";
import { useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import { graphBackbone } from "../lib/graphBackbone";
import { clusterLayout, placeLabels } from "../lib/clusterLayout";
import { findGroups, groupColor, refineGroups } from "../lib/graphGroups";
import { canvasHeight, mediaSplit } from "../lib/graphText";

interface GraphNode { id: number; name: string; named: boolean; face_id: number | null; faces: number; together: number;
  together_photos?: number; together_videos?: number; connections: number }
interface GraphLink { a: number; b: number; pictures: number; photos?: number; videos?: number; days: number; first: string | null; last: string | null }
interface GraphData { nodes: GraphNode[]; links: GraphLink[]; totals: { pairs: number; all_pairs: number } }
interface PairData { a: number; b: number; names: Record<string, string>; pictures: number; photos?: number; videos?: number; days: number;
  first: string | null; last: string | null; media_ids: number[] }

type Selection = { type: "person"; id: number } | { type: "pair"; a: number; b: number } | null;
type Media = "all" | "photos" | "videos";
const BACKBONE = 3;            // strongest connections per person drawn in the overview
const MEDIA_LABEL: Record<Media, string> = { all: "Photos & videos", photos: "Photos", videos: "Videos" };

function readSaved<T>(key: string, fallback: T): T {
  try { const v = sessionStorage.getItem(`people-graph:${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function save(key: string, value: unknown) { try { sessionStorage.setItem(`people-graph:${key}`, JSON.stringify(value)); } catch { /* nothing kept */ } }
const years = (a: string | null, b: string | null) => !a ? "" : a.slice(0, 4) === (b ?? a).slice(0, 4) ? a.slice(0, 4) : `${a.slice(0, 4)}–${(b ?? a).slice(0, 4)}`;

/** Who appears together in your photos and videos, as a picture of connections. */
export function PeopleGraph() {
  const [minTogether, setMinTogether] = useState<number>(() => readSaved("min", 5));
  const [maxPeople, setMaxPeople] = useState<number>(() => readSaved("max", 60));
  const [namedOnly, setNamedOnly] = useState<boolean>(() => readSaved("named", false));
  const [confirmedOnly, setConfirmedOnly] = useState<boolean>(() => readSaved("confirmed", false));
  const [focus, setFocus] = useState<number | null>(() => readSaved("focus", null));
  const [selected, setSelected] = useState<Selection>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [find, setFind] = useState("");
  const [groupFocus, setGroupFocus] = useState<number | null>(null);
  const [media, setMedia] = useState<Media>(() => readSaved("media", "all"));
  useEffect(() => { save("min", minTogether); save("max", maxPeople); save("named", namedOnly); save("confirmed", confirmedOnly); save("focus", focus); save("media", media); },
    [minTogether, maxPeople, namedOnly, confirmedOnly, focus, media]);
  const graph = useResource<GraphData>(`/people-graph?${queryString({ min_together: minTogether, max_people: maxPeople,
    named_only: namedOnly, confirmed_only: confirmedOnly, focus: focus ?? undefined, media: media === "all" ? undefined : media })}`);
  const data = graph.data;
  const unit = media === "photos" ? "photos" : media === "videos" ? "videos" : "photos or videos";

  // The canvas follows its box: the layout is made for the real width (rounded, so small changes don't redo it).
  const box = useRef<HTMLDivElement>(null);
  const [boxWidth, setBoxWidth] = useState(900);
  const hasCanvas = !!data && data.nodes.length > 0;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const take = (width: number) => { const w = Math.round(width / 24) * 24; if (w > 0) setBoxWidth((cur) => (cur === w ? cur : w)); };
    take(el.getBoundingClientRect().width);            // before the first paint: no flash at the wrong size
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => take(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasCanvas]);
  const WIDTH = boxWidth;
  const HEIGHT = canvasHeight(boxWidth, data?.nodes.length ?? 0);

  const layout = useMemo(() => {
    if (!data) return null;
    const maxT = Math.max(1, ...data.nodes.map((n) => n.together));
    const baseRadius = new Map(data.nodes.map((n) => [n.id, 16 + 18 * Math.sqrt(n.together / maxT)]));
    // Groups from each person's strongest connections (the same backbone the layout uses), so a big
    // crowd of loosely linked people splits into the smaller circles that are really often together.
    const per = new Map<number, GraphLink[]>();
    for (const l of data.links) for (const id of [l.a, l.b]) { if (!per.has(id)) per.set(id, []); per.get(id)!.push(l); }
    const strong = new Set<GraphLink>();
    for (const list of per.values()) [...list].sort((x, y) => y.pictures - x.pictures).slice(0, BACKBONE + 1).forEach((l) => strong.add(l));
    // Weights relative to both people's totals, so one very photographed person doesn't pull everyone into one group.
    const tot = new Map(data.nodes.map((n) => [n.id, Math.max(1, n.together)]));
    const ids = data.nodes.map((n) => n.id);
    const relative = (l: GraphLink) => ({ a: l.a, b: l.b, weight: l.pictures / Math.sqrt(tot.get(l.a)! * tot.get(l.b)!) });
    // groups from the strongest connections, then tidied: nobody alone if they have connections, at most 8 colours
    const groups = refineGroups(findGroups(ids, [...strong].map(relative)), data.links.map(relative));
    const placed = clusterLayout(data.nodes.map((n) => ({ id: n.id, radius: baseRadius.get(n.id)!, weight: n.together })),
      data.links.map(relative), groups, { width: WIDTH, height: HEIGHT });
    const { pos, radius, bubbles } = placed;
    const bubbleOf = new Map<number, (typeof bubbles)[number]>();
    for (const b of bubbles) for (const id of b.members) bubbleOf.set(id, b);
    const maxP = Math.max(1, ...data.links.map((l) => l.pictures));
    // Group legend: members (most pictures first) of the groups shown in colour.
    const members = new Map<number, GraphNode[]>();
    for (const n of [...data.nodes].sort((a, b) => b.together - a.together)) {
      const g = groups.get(n.id)!;
      if (!members.has(g)) members.set(g, []);
      members.get(g)!.push(n);
    }
    const legend = [...members.entries()].filter(([, m]) => m.length > 1).sort((a, b) => a[0] - b[0]).slice(0, 8);
    return { pos, radius, maxP, groups, legend, bubbles, bubbleOf };
  }, [data, WIDTH, HEIGHT]);
  useEffect(() => { setGroupFocus(null); }, [data]);

  const neighbours = useMemo(() => {
    const map = new Map<number, Set<number>>();
    for (const l of data?.links ?? []) {
      if (!map.has(l.a)) map.set(l.a, new Set());
      if (!map.has(l.b)) map.set(l.b, new Set());
      map.get(l.a)!.add(l.b); map.get(l.b)!.add(l.a);
    }
    return map;
  }, [data]);
  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data]);
  const backbone = useMemo(() => graphBackbone(data?.links ?? []), [data]);
  const active = hover ?? (selected?.type === "person" ? selected.id : null);
  const inFocusGroup = (id: number) => groupFocus === null || layout?.groups.get(id) === groupFocus;
  const lit = (id: number) => (active === null ? inFocusGroup(id) : id === active || !!neighbours.get(active)?.has(id))
    || (selected?.type === "pair" && (id === selected.a || id === selected.b));
  const linkLit = (l: GraphLink) => (active === null && selected?.type !== "pair" && inFocusGroup(l.a) && inFocusGroup(l.b)) || l.a === active || l.b === active
    || (selected?.type === "pair" && ((l.a === selected.a && l.b === selected.b) || (l.a === selected.b && l.b === selected.a)));

  // pan & zoom (wheel, pinch-free buttons, drag the background)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  useEffect(() => { setView({ x: 0, y: 0, k: 1 }); }, [data]);
  const zoom = (factor: number) => setView((v) => {
    const k = Math.min(4, Math.max(0.5, v.k * factor));
    return { k, x: WIDTH / 2 - (WIDTH / 2 - v.x) * (k / v.k), y: HEIGHT / 2 - (HEIGHT / 2 - v.y) * (k / v.k) };
  });
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12); };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest(".pg-node, .pg-link-hit")) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const rect = svg.current!.getBoundingClientRect();
    const scale = WIDTH / rect.width;
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) d.moved = true;
    setView((v) => ({ ...v, x: d.vx + (e.clientX - d.x) * scale, y: d.vy + (e.clientY - d.y) * scale }));
  };
  const onUp = () => { if (drag.current && !drag.current.moved) setSelected(null); drag.current = null; };

  const matches = find.trim() ? (data?.nodes ?? []).filter((n) => n.name.toLowerCase().includes(find.trim().toLowerCase())).slice(0, 6) : [];
  // Names that fit at this zoom (most pictures first); the hovered or selected person always shows.
  const zoomStep = Math.round(view.k * 8) / 8;
  const labelled = useMemo(() => {
    if (!data || !layout) return new Set<number>();
    const forced = new Set<number>([hover ?? -1, ...(selected?.type === "person" ? [selected.id] : selected?.type === "pair" ? [selected.a, selected.b] : [])]);
    return placeLabels(data.nodes.map((n) => ({ id: n.id, ...layout.pos.get(n.id)!, r: layout.radius.get(n.id)!, text: n.name,
      priority: n.together + (n.named ? 1e9 : 0), force: forced.has(n.id) })), zoomStep, 12.5, 9, true);
  }, [data, layout, zoomStep, hover, selected]);

  return (
    <section className="photos-page photos-bento-page people-bento-page connections-bento-page">
      <div className="photos-hero-card people-hero-card connections-hero-card">
        <div className="photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Connections</h1>
            {data && (
              <div className="photos-hero-stats">
                <span className="photos-stat-pill"><strong>{number(data.nodes.length)}</strong> People</span>
                <span className="photos-stat-pill"><strong>{number(data.links.length)}</strong> Connections</span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link to="/together" className="button photos-organize">
              <Icon name="merge" size={16} />
              <span>Pairs &amp; groups</span>
            </Link>
          </div>
        </div>

        <div className="people-hero-toolbar">
          <div className="pg-find search-hero-form people-hero-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              value={find}
              onChange={(e) => setFind(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") setFind(""); }}
              placeholder="Find someone in graph…"
              aria-label="Find someone in the graph"
            />
            {find && (
              <Button
                type="button"
                className="icon-button search-hero-clear"
                aria-label="Clear search"
                onClick={() => setFind("")}
              >
                <Icon name="close" size={15} />
              </Button>
            )}
            {matches.length > 0 && (
              <div className="pg-find-list" role="listbox" aria-label="Matching people">
                {matches.map((n) => (
                  <button key={n.id} type="button" role="option" aria-selected={false} onClick={() => { setSelected({ type: "person", id: n.id }); setFind(""); }}>
                    {n.face_id ? <img src={faceThumb(n.face_id)} alt="" /> : null}{n.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <label className="bento-select-pill">
            <span>At least</span>
            <select aria-label="Seen together at least" value={minTogether} onChange={(e) => setMinTogether(Number(e.target.value))}>
              {[2, 3, 5, 10, 20, 50].map((v) => <option key={v} value={v}>{v} {unit}</option>)}
            </select>
          </label>
          <label className="bento-select-pill">
            <span>Show</span>
            <select aria-label="Maximum people" value={maxPeople} onChange={(e) => setMaxPeople(Number(e.target.value))}>
              {[20, 40, 60, 100, 150].map((v) => <option key={v} value={v}>up to {v} people</option>)}
            </select>
          </label>
        </div>

        <div className="people-hero-controls">
          <MediaFilterRail label="Count" selected={media} choices={[
            { key: "all", label: MEDIA_LABEL.all, icon: "layers" },
            { key: "photos", label: MEDIA_LABEL.photos, icon: "photo" },
            { key: "videos", label: MEDIA_LABEL.videos, icon: "video" },
          ]} onSelect={key => { setMedia(key as typeof media); setSelected(null); }} />
          <div className="bento-filter-bar">
            <label className={`bento-toggle-pill${namedOnly ? " is-on" : ""}`}>
              <input type="checkbox" checked={namedOnly} onChange={(e) => setNamedOnly(e.target.checked)} />
              <span>Named people only</span>
            </label>
            <label className={`bento-toggle-pill${confirmedOnly ? " is-on" : ""}`} title="Count only faces you confirmed yourself">
              <input type="checkbox" checked={confirmedOnly} onChange={(e) => setConfirmedOnly(e.target.checked)} />
              <span>Only faces I confirmed</span>
            </label>
          </div>
        </div>
      </div>

      <div className="photos-results photos-stage-card pg-stage-card pg-page">
        {focus !== null && (
          <div className="pg-focus-banner">
            <span>Showing <strong>{byId.get(focus)?.name ?? `Person ${focus}`}</strong> and the people they appear with.</span>
            <Button type="button" className="button small" onClick={() => { setFocus(null); setSelected(null); }}>Show everyone</Button>
          </div>
        )}
        <ErrorNotice error={graph.error} retry={graph.reload} />
        {graph.loading && !data && <GallerySkeleton label="Connecting people" />}
        {!graph.error && data && !data.nodes.length && (
          <Empty icon="people" title="No connections at this level"
            description={media === "all" ? "Lower “Seen together at least”, or turn off “Named people only”."
              : `Lower “Seen together at least”, or count ${media === "videos" ? "photos" : "videos"} too.`} />
        )}
        {data && layout && data.nodes.length > 0 && (
          <div className="pg-body">
              <div className="pg-canvas" ref={box}>
                <svg ref={svg} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="pg-svg" role="group" style={{ aspectRatio: `${WIDTH} / ${HEIGHT}` }}
                  aria-label={`${data.nodes.length} people and ${data.links.length} connections`}
                  onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => { drag.current = null; }}>
                  <defs>
                    <filter id="pg-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="22" /></filter>
                    <filter id="pg-shadow" x="-50%" y="-50%" width="200%" height="200%">
                      <feDropShadow dx="0" dy="2" stdDeviation="2.5" floodColor="#000" floodOpacity="0.35" />
                    </filter>
                    <pattern id="pg-dots" width="22" height="22" patternUnits="userSpaceOnUse">
                      <circle cx="1.5" cy="1.5" r="1.1" className="pg-dot" />
                    </pattern>
                    <radialGradient id="pg-vignette" cx="50%" cy="45%" r="70%">
                      <stop offset="0%" className="pg-vig-in" />
                      <stop offset="100%" className="pg-vig-out" />
                    </radialGradient>
                    {data.nodes.map((n) => (
                      <clipPath key={n.id} id={`pg-clip-${n.id}`}><circle r={layout.radius.get(n.id)! - 2} /></clipPath>
                    ))}
                  </defs>
                  <rect className="pg-bg" width={WIDTH} height={HEIGHT} fill="url(#pg-vignette)" />
                  <rect className="pg-bg" width={WIDTH} height={HEIGHT} fill="url(#pg-dots)" />
                  <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
                    <g className="pg-halos" filter="url(#pg-glow)" aria-hidden="true">
                      {layout.bubbles.filter((b) => b.members.length > 1).map((b) => (
                        <circle key={b.group} className={`pg-halo${b.members.some(lit) ? "" : " is-dim"}`} cx={b.x} cy={b.y} r={b.r * 0.92}
                          fill={groupColor(layout.groups.get(b.members[0]))} />
                      ))}
                    </g>
                    <g className="pg-bubbles" aria-hidden="true">
                      {layout.bubbles.filter((b) => b.members.length > 1).map((b) => {
                        const c = groupColor(layout.groups.get(b.members[0]));
                        return <circle key={b.group} className={`pg-bubble${b.members.some(lit) ? "" : " is-dim"}`} cx={b.x} cy={b.y} r={b.r}
                          style={{ fill: c, stroke: c }} />;
                      })}
                    </g>
                    <g className="pg-links">
                      {data.links.filter((l) => backbone.has(l) || l.a === active || l.b === active
                        || (selected?.type === "pair" && ((l.a === selected.a && l.b === selected.b) || (l.a === selected.b && l.b === selected.a))))
                        .map((l) => {
                        const a = layout.pos.get(l.a)!, b = layout.pos.get(l.b)!;
                        const strength = Math.sqrt(l.pictures / layout.maxP);
                        const w = 0.8 + 2.4 * strength;
                        const ga = layout.groups.get(l.a), gb = layout.groups.get(l.b);
                        const ba = layout.bubbleOf.get(l.a)!, bb = layout.bubbleOf.get(l.b)!;
                        let d: string;
                        if (ba === bb) {
                          // inside a group: a gentle curve (the same side every time), so lines don't lie on top of each other
                          const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y;
                          d = `M${a.x},${a.y} Q${mx - dy * 0.12},${my + dx * 0.12} ${b.x},${b.y}`;
                        } else {
                          // between groups: every line leaves and enters through the same point of each bubble, so they bundle
                          const dx = bb.x - ba.x, dy = bb.y - ba.y, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
                          d = `M${a.x},${a.y} C${ba.x + ux * ba.r},${ba.y + uy * ba.r} ${bb.x - ux * bb.r},${bb.y - uy * bb.r} ${b.x},${b.y}`;
                        }
                        const color = ga === gb ? groupColor(ga) : undefined;
                        return (
                          <g key={`${l.a}-${l.b}`}>
                            <path className={`pg-link${linkLit(l) ? "" : " is-dim"}${color ? "" : " is-bridge"}`} d={d} strokeWidth={w}
                              style={color ? { stroke: color, strokeOpacity: 0.35 + 0.5 * strength } : undefined} />
                            <path className="pg-link-hit" d={d} strokeWidth={Math.max(12, w + 8)}
                              onClick={() => setSelected({ type: "pair", a: l.a, b: l.b })}>
                              <title>{`${byId.get(l.a)?.name} & ${byId.get(l.b)?.name}: ${mediaSplit(l.photos, l.videos, l.pictures)} on ${l.days} ${l.days === 1 ? "day" : "days"}`}</title>
                            </path>
                          </g>
                        );
                      })}
                    </g>
                    <g className="pg-nodes">
                      {data.nodes.map((n, index) => {
                        const p = layout.pos.get(n.id)!, r = layout.radius.get(n.id)!;
                        const color = groupColor(layout.groups.get(n.id));
                        const isSel = (selected?.type === "person" && selected.id === n.id)
                          || (selected?.type === "pair" && (selected.a === n.id || selected.b === n.id));
                        return (
                          <g key={n.id} className={`pg-node${n.named ? " is-named" : ""}${lit(n.id) ? "" : " is-dim"}${isSel ? " is-selected" : ""}`}
                            transform={`translate(${p.x} ${p.y})`} tabIndex={0} role="button" aria-label={`${n.name}, ${n.connections} connections`}
                            onPointerEnter={() => setHover(n.id)} onPointerLeave={() => setHover(null)}
                            onClick={() => setSelected({ type: "person", id: n.id })}
                            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected({ type: "person", id: n.id }); } }}>
                            <g className="pg-node-body" style={{ animationDelay: `${Math.min(index, 60) * 12}ms` }}>
                            <circle className="pg-ring" r={r} style={{ stroke: color }} filter="url(#pg-shadow)" />
                            {n.face_id ? <image href={faceThumb(n.face_id)} x={-r + 2} y={-r + 2} width={(r - 2) * 2} height={(r - 2) * 2}
                              clipPath={`url(#pg-clip-${n.id})`} preserveAspectRatio="xMidYMid slice" />
                              : <circle className="pg-blank" r={r - 2} />}
                            </g>
                            <title>{`${n.name}: with ${n.connections} ${n.connections === 1 ? "person" : "people"} · ${mediaSplit(n.together_photos, n.together_videos, n.together)}`}</title>
                          </g>
                        );
                      })}
                    </g>
                    {/* names on top of everything, placed so that no two names overlap */}
                    <g className="pg-labels" aria-hidden="true">
                      {data.nodes.filter((n) => labelled.has(n.id)).map((n) => {
                        const p = layout.pos.get(n.id)!, r = layout.radius.get(n.id)!;
                        return (
                          <text key={n.id} className={`pg-label${lit(n.id) ? "" : " is-dim"}`} x={p.x} y={p.y + r + 13 / zoomStep} textAnchor="middle"
                            style={{ fontSize: 12.5 / zoomStep, strokeWidth: 4.5 / zoomStep }}>{n.name}</text>
                        );
                      })}
                    </g>
                  </g>
                </svg>
                <div className="pg-zoom" role="group" aria-label="Zoom">
                  <button type="button" className="icon-button" aria-label="Zoom in" onClick={() => zoom(1.25)}><Icon name="plus" size={16} /></button>
                  <button type="button" className="icon-button" aria-label="Zoom out" onClick={() => zoom(0.8)}><Icon name="minus" size={16} /></button>
                  <button type="button" className="icon-button" aria-label="Reset view" onClick={() => setView({ x: 0, y: 0, k: 1 })}><Icon name="expand" size={15} /></button>
                </div>
                {layout.legend.length > 1 && (
                  <div className="pg-groups" role="group" aria-label="Groups often seen together">
                    {layout.legend.map(([g, members]) => (
                      <button key={g} type="button" className={`pg-group-chip${groupFocus === g ? " is-on" : ""}`} aria-pressed={groupFocus === g}
                        style={{ ["--chip" as string]: groupColor(g) }} onClick={() => setGroupFocus(groupFocus === g ? null : g)}
                        title="Highlight this group (people often in the same pictures)">
                        <span className="pg-group-dot" />
                        {members.slice(0, 2).map((m) => m.name).join(", ")}{members.length > 2 ? ` +${members.length - 2}` : ""}
                      </button>
                    ))}
                  </div>
                )}
                <p className="pg-legend">{number(data.nodes.length)} people · {number(data.links.length)} connections in {media === "all" ? "photos and videos" : media} (strongest connecting paths shown; select a person for all their connections)
                  {data.totals.pairs > data.links.length ? ` (of ${number(data.totals.pairs)})` : ""} · drag to move, scroll to zoom, click a person or a line</p>
              </div>
              <aside className="pg-panel">
                {!selected && <Overview data={data} onPick={(id) => setSelected({ type: "person", id })} />}
                {selected?.type === "person" && byId.get(selected.id) && (
                  <PersonPanel node={byId.get(selected.id)!} links={data.links.filter((l) => l.a === selected.id || l.b === selected.id)}
                    byId={byId} focused={focus === selected.id}
                    onFocus={() => setFocus(focus === selected.id ? null : selected.id)}
                    onPair={(a, b) => setSelected({ type: "pair", a, b })} onClose={() => setSelected(null)} />
                )}
                {selected?.type === "pair" && (
                  <PairPanel a={selected.a} b={selected.b} confirmedOnly={confirmedOnly} media={media} byId={byId}
                    onPerson={(id) => setSelected({ type: "person", id })} onClose={() => setSelected(null)} />
                )}
                <details className="pg-rules">
                  <summary>How this is counted</summary>
                  <ul>
                    <li>Two people are connected when both are in the same photo, or in the same moment of a video (being somewhere in the same video does not count).</li>
                    <li>A video counts once however many moments show the two together. Photos and videos are counted separately and together; choose “Photos” or “Videos” to count only one kind.</li>
                    <li>Colours and bubbles group people often in the same pictures; they are only a way of drawing, not a statement about anyone.</li>
                    <li>Copies of the same picture count once. “Days” are different calendar days (file dates that are only guesses are left out of days).</li>
                    <li>Faces you rejected or deleted, and photos you excluded for someone, do not count.</li>
                    <li>“Only faces I confirmed” uses only your own confirmations; otherwise the app's suggestions count too.</li>
                    <li>This shows who appears in pictures together. It does not say anything about how people are related.</li>
                  </ul>
                </details>
              </aside>
            </div>
          )}
      </div>
    </section>
  );
}

function Avatar({ faceId, size = 40 }: { faceId: number | null; size?: number }) {
  return <span className="pg-avatar" style={{ width: size, height: size }}>{faceId ? <img src={faceThumb(faceId)} alt="" /> : <Icon name="people" size={size / 2.2} />}</span>;
}

function Overview({ data, onPick }: { data: GraphData; onPick: (id: number) => void }) {
  const top = [...data.nodes].sort((a, b) => b.connections - a.connections || b.together - a.together).slice(0, 8);
  return (
    <div className="pg-section">
      <h2>Most connected</h2>
      <div className="pg-list">
        {top.map((n) => (
          <button key={n.id} type="button" className="pg-row" onClick={() => onPick(n.id)}>
            <Avatar faceId={n.face_id} size={34} />
            <span><strong>{n.name}</strong><small>with {n.connections} {n.connections === 1 ? "person" : "people"} · {mediaSplit(n.together_photos, n.together_videos, n.together)}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}

function PersonPanel({ node, links, byId, focused, onFocus, onPair, onClose }: {
  node: GraphNode; links: GraphLink[]; byId: Map<number, GraphNode>; focused: boolean;
  onFocus: () => void; onPair: (a: number, b: number) => void; onClose: () => void;
}) {
  const sorted = [...links].sort((a, b) => b.pictures - a.pictures);
  return (
    <div className="pg-section">
      <div className="pg-panel-head">
        <Avatar faceId={node.face_id} size={52} />
        <span><strong>{node.name}</strong><small>Appears with {node.connections} {node.connections === 1 ? "person" : "people"} shown here</small></span>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <div className="pg-actions">
        <Link className="button small" to={`/people/${node.id}`}>Open {node.name}</Link>
        <Button type="button" className="button small" onClick={onFocus}>{focused ? "Show everyone" : "Only their connections"}</Button>
      </div>
      <div className="pg-list">
        {sorted.map((l) => {
          const other = byId.get(l.a === node.id ? l.b : l.a);
          if (!other) return null;
          return (
            <button key={other.id} type="button" className="pg-row" onClick={() => onPair(l.a, l.b)}>
              <Avatar faceId={other.face_id} size={34} />
              <span><strong>{other.name}</strong>
                <small>{mediaSplit(l.photos, l.videos, l.pictures)} · {l.days} {l.days === 1 ? "day" : "days"}{years(l.first, l.last) ? ` · ${years(l.first, l.last)}` : ""}</small></span>
              <Icon name="chevronRight" size={16} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PairPanel({ a, b, confirmedOnly, media, byId, onPerson, onClose }: {
  a: number; b: number; confirmedOnly: boolean; media: Media; byId: Map<number, GraphNode>; onPerson: (id: number) => void; onClose: () => void;
}) {
  const viewer = useViewer();
  const pair = useResource<PairData>(`/people-graph/pair?${queryString({ a, b, confirmed_only: confirmedOnly, limit: 24,
    media: media === "all" ? undefined : media })}`);
  const na = byId.get(a), nb = byId.get(b);
  return (
    <div className="pg-section">
      <div className="pg-panel-head pg-pair-head">
        <button type="button" className="pg-pair-person" onClick={() => onPerson(a)}><Avatar faceId={na?.face_id ?? null} size={44} /><small>{na?.name}</small></button>
        <span className="pg-amp">&</span>
        <button type="button" className="pg-pair-person" onClick={() => onPerson(b)}><Avatar faceId={nb?.face_id ?? null} size={44} /><small>{nb?.name}</small></button>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <ErrorNotice error={pair.error} retry={pair.reload} />
      {pair.loading && !pair.data && <GallerySkeleton label="Loading shared pictures" />}
      {pair.data && <>
        <p className="pg-pair-facts">Together in <strong>{mediaSplit(pair.data.photos, pair.data.videos, pair.data.pictures)}</strong>, on {number(pair.data.days)} different {pair.data.days === 1 ? "day" : "days"}
          {pair.data.first ? <>, from {pair.data.first.slice(0, 7)} to {(pair.data.last ?? pair.data.first).slice(0, 7)}</> : null}.</p>
        <div className="pg-thumbs">
          {pair.data.media_ids.map((id) => (
            <button key={id} type="button" className="pg-thumb" onClick={() => viewer.openIds(pair.data!.media_ids, id)} aria-label="View this picture">
              <Thumbnail src={`/api/media/${id}/thumbnail`} alt="" />
            </button>
          ))}
        </div>
        {pair.data.pictures > pair.data.media_ids.length && <p className="muted small-text">Showing {pair.data.media_ids.length} of {number(pair.data.pictures)}, clearest photos first.</p>}
      </>}
    </div>
  );
}
