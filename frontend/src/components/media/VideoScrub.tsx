import { useEffect, useRef, useState } from "react";
import { request, timeLabel } from "../../api";

/** One still of the video at ``t`` seconds. */
interface Keyframe { id: string; t: number; url: string }

/**
 * The stills to skim through: the scene keyframes from video analysis when it has run, otherwise a
 * storyboard of evenly spaced frames the server makes once (a few seconds) and caches. One request per
 * video for the whole session; the images are cached by the browser.
 */
const frameLists = new Map<string, Promise<Keyframe[]>>();
function previewFrames(mediaId: number, storyboard: boolean): Promise<Keyframe[]> {
  const key = `${mediaId}:${storyboard}`;
  let found = frameLists.get(key);
  if (!found) {
    const list = storyboard
      ? request<{ frames: { i: number; t: number }[] }>(`/media/${mediaId}/storyboard`)
        .then(data => data.frames.map(f => ({ id: `s${f.i}`, t: f.t, url: `/api/media/${mediaId}/storyboard/${f.i}?t=${f.t}` })))
      : request<{ keyframes: { id: number; t: number }[] }>(`/media/${mediaId}/video`)
        .then(data => (data.keyframes ?? []).map(k => ({ id: `k${k.id}`, t: k.t, url: `/api/keyframes/${k.id}/image?media=${mediaId}&skim=true` })));
    found = list.catch(() => []).then(items => {
      if (!items.length) frameLists.delete(key);
      return items.sort((a, b) => a.t - b.t);
    });
    frameLists.set(key, found);
    if (frameLists.size > 128) frameLists.delete(frameLists.keys().next().value!);
  }
  return found;
}

const SWIPE_START = 8;   // px of horizontal finger travel before a touch becomes a scrub

/**
 * Skim a video from its grid tile: move the mouse across it (or slide a finger sideways) to see the
 * scene at that point, with a progress line, key-point ticks and the time. Vertical swipes still
 * scroll, a press-and-hold still selects, and a scrub never opens the video.
 *
 * Videos not analysed yet are skimmed through a storyboard the server makes on the first hover.
 * Mounted inside the tile; it listens on the tile element itself.
 */
export function VideoScrub({ mediaId, duration }: { mediaId: number; duration: number | null }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [source, setSource] = useState<{ frames: Keyframe[]; storyboard: boolean } | null>(null);
  const [active, setActive] = useState(false);
  const [fraction, setFraction] = useState(0);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [displayed, setDisplayed] = useState<Keyframe>();

  useEffect(() => {
    const tile = anchor.current?.closest<HTMLElement>(".timeline-tile");
    if (!tile) return;
    let hoverTimer = 0;
    let holdTimer = 0;
    let clickTimer = 0;
    let requestId = 0;
    let touch: { x: number; y: number; scrubbing: boolean } | null = null;
    let suppressClick = false;
    const load = () => {
      const current = ++requestId;
      setSource(null);
      setFailed(new Set());
      setDisplayed(undefined);
      void previewFrames(mediaId, false).then(frames => {
        if (current === requestId) setSource({ frames, storyboard: false });
      });
    };
    const at = (clientX: number) => {
      const box = tile.getBoundingClientRect();
      return Math.min(1, Math.max(0, (clientX - box.left) / Math.max(1, box.width)));
    };

    const onEnter = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      hoverTimer = window.setTimeout(() => {
        load();
        setActive(true);
      }, 120);
      setFraction(at(event.clientX));
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === "mouse") { setFraction(at(event.clientX)); return; }
      if (!touch) return;
      const dx = event.clientX - touch.x, dy = event.clientY - touch.y;
      if (!touch.scrubbing && Math.abs(dx) > SWIPE_START && Math.abs(dx) > Math.abs(dy) * 1.2) {
        touch.scrubbing = true;
        setActive(true);
        load();
      }
      if (touch.scrubbing) setFraction(at(event.clientX));
    };
    const onLeave = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      window.clearTimeout(hoverTimer);
      requestId += 1;
      setActive(false);
    };
    const onDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" || !event.isPrimary) return;
      window.clearTimeout(holdTimer);
      setActive(false);
      touch = { x: event.clientX, y: event.clientY, scrubbing: false };
    };
    const onUp = (event: PointerEvent) => {
      if (event.pointerType === "mouse" || !touch) return;
      if (touch.scrubbing) {
        suppressClick = true;              // the tap that ends a scrub must not open the video
        window.clearTimeout(clickTimer);
        clickTimer = window.setTimeout(() => { suppressClick = false; }, 400);
        holdTimer = window.setTimeout(() => setActive(false), 700);
      }
      touch = null;
    };
    const onCancel = () => { if (touch?.scrubbing) setActive(false); touch = null; };
    const onClick = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
      event.preventDefault();
    };

    tile.addEventListener("pointerenter", onEnter);
    tile.addEventListener("pointermove", onMove);
    tile.addEventListener("pointerleave", onLeave);
    tile.addEventListener("pointerdown", onDown);
    tile.addEventListener("pointerup", onUp);
    tile.addEventListener("pointercancel", onCancel);
    tile.addEventListener("click", onClick, true);
    tile.classList.add("has-scrub");
    return () => {
      requestId += 1;
      window.clearTimeout(hoverTimer);
      window.clearTimeout(holdTimer);
      window.clearTimeout(clickTimer);
      tile.removeEventListener("pointerenter", onEnter);
      tile.removeEventListener("pointermove", onMove);
      tile.removeEventListener("pointerleave", onLeave);
      tile.removeEventListener("pointerdown", onDown);
      tile.removeEventListener("pointerup", onUp);
      tile.removeEventListener("pointercancel", onCancel);
      tile.removeEventListener("click", onClick, true);
      tile.classList.remove("has-scrub");
    };
  }, [mediaId]);

  const list = source?.frames ?? [];
  const available = list.filter(item => !failed.has(item.url));
  const length = duration && duration > 0 ? duration : (list.at(-1)?.t ?? 0);
  const target = fraction * length;
  const frame = available.reduce<Keyframe | undefined>((nearest, item) =>
    !nearest || Math.abs(item.t - target) < Math.abs(nearest.t - target) ? item : nearest, undefined);
  const needsStoryboard = active && source !== null && !source.storyboard && !frame;

  useEffect(() => {
    if (!needsStoryboard) return;
    let cancelled = false;
    void previewFrames(mediaId, true).then(frames => {
      if (!cancelled) setSource({ frames, storyboard: true });
    });
    return () => { cancelled = true; };
  }, [mediaId, needsStoryboard]);

  useEffect(() => {
    if (!active || !frame || frame === displayed) return;
    let cancelled = false;
    const image = new Image();
    image.src = frame.url;
    void image.decode().then(() => {
      if (!cancelled) setDisplayed(frame);
    }, () => {
      if (!cancelled) setFailed(previous => new Set(previous).add(frame.url));
    });
    return () => { cancelled = true; };
  }, [active, frame, displayed]);

  const shown = active ? displayed : undefined;

  return (
    <span ref={anchor} className={`vs${shown ? " vs-on" : ""}`} aria-hidden="true">
      {shown && <img className="vs-frame" src={shown.url} alt="" draggable={false}
        onError={() => { setFailed(previous => new Set(previous).add(shown.url)); setDisplayed(undefined); }} />}
      {active && !shown && (!source || needsStoryboard || frame) && <span className="vs-loading" />}
      {shown && length > 0 && <>
        <span className="vs-bar">
          {available.map(item => <i key={item.id} style={{ left: `${Math.min(100, item.t / length * 100)}%` }} />)}
          <b style={{ width: `${fraction * 100}%` }} />
        </span>
        <span className="vs-time">{timeLabel(shown.t)}{duration ? <small> / {timeLabel(duration)}</small> : null}</span>
      </>}
    </span>
  );
}
