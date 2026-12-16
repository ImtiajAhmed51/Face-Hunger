import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import { dateLabel, mutate, timeLabel } from "../api";
import { undoAudit, type Audited } from "../audit";
import { useAction, useApp } from "../context";
import { hasGeometry, type Aspect, type Crop } from "../editGeometry";
import { refreshData, useResource } from "../hooks";
import { lockBodyScroll } from "../lib/scrollLock";
import {
  atomicMove,
  exitPipOnElement,
  getParkedPip,
  isVideoInPip,
  parkPipVideo,
  reclaimParkedPip,
  stopParkedPip,
  type WebkitVideo,
} from "../lib/pipSession";
import { apiKey, fetchApi, queryClient } from "../queryClient";
import type { Face, MediaDetail } from "../types";
import { Icon } from "./Icon";
import { InfoPanel } from "./InfoPanel";
import { EditCanvas, type EditDetail } from "./PhotoEdits";
import { ConfirmDialog, Thumbnail } from "./ui";
import { SubjectLift } from "./viewer/SubjectLift";
import { VideoControls, type VideoControlsHandle } from "./viewer/VideoControls";
import { useVideoPlayback } from "./viewer/useVideoPlayback";

const FADE_MS = 180;
const IDLE_MS = 2500;
const RAW_EXT = /\.(cr2|cr3|nef|nrw|arw|dng|raf|orf|rw2|pef|srw)$/i;

function resolutionBadge(width: number | null, height: number | null) {
  if (!width || !height) return null;
  const shortSide = Math.min(width, height);
  if (shortSide >= 2160) return "4K";
  if (shortSide >= 1080) return "1080p";
  if (shortSide >= 720) return "720p";
  return null;
}

function previewUrl(id: number, version?: number, full = false) {
  const query = [version ? `v=${version}` : "", full ? "full=1" : ""].filter(Boolean).join("&");
  return `/api/media/${id}/preview${query ? `?${query}` : ""}`;
}

/**
 * The app's only media viewer: full screen, black, the photo fitted (never cropped) or the video
 * player, controls that hide when the mouse rests, and an Info panel in its own column.
 *
 * Everything the media needs lives here: zoom, face boxes (click one to inspect and correct it),
 * RAW full quality, video conversion for the browser, crop/rotate editing, favorites, find similar,
 * reveal in Finder, download, delete and restore. The parent owns which item is shown (``id`` /
 * ``index``) and how to move (``onStep``), so it works with virtualised, partly loaded lists.
 */
export function PhotoViewer({ id, index, total, neighbors = [], timestamp = null, paused = false, initialFaceId = null, initialInfo = false, readOnly = false, previewHint, onProfile, onStep, onClose }: {
  id: number;
  index: number;
  total: number;
  /** Nearby items whose previews can be cached before stepping. */
  neighbors?: { id: number; kind?: "photo" | "video" }[];
  /** Videos: start playing here (seconds). */
  timestamp?: number | null;
  /** Videos: open still on that frame instead of playing (reviewing a face). */
  paused?: boolean;
  initialInfo?: boolean;
  onProfile: (faceId: number | null, timestamp: number | null, paused: boolean) => void;
  initialFaceId?: number | null;
  readOnly?: boolean;
  previewHint?: { width?: number | null; height?: number | null; kind?: "photo" | "video" };
  onStep: (delta: -1 | 1) => Promise<boolean>;
  onClose: () => void;
}) {
  const detail = useResource<MediaDetail>(`/media/${id}`);
  const media = detail.data && detail.data.id === id ? detail.data : null;
  const isVideo = media?.kind === "video";
  const videoView = (media?.kind ?? previewHint?.kind) === "video";
  const edits = useResource<EditDetail>(media?.kind === "photo" ? `/media/${media.id}/edits` : null);
  const playback = useVideoPlayback(media);
  const action = useAction();
  const { notify, pushUndo } = useApp();
  const navigate = useNavigate();

  const [phase, setPhase] = useState<"enter" | "open" | "closing">("enter");
  const [info, setInfo] = useState(initialInfo);
  const [menu, setMenu] = useState(false);
  const [controls, setControls] = useState(true);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoPip, setVideoPip] = useState(false);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [videoMountKey, setVideoMountKey] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(
    document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement,
  ));
  const controlsVisible = controls || speedMenuOpen || videoPip || (videoView && !videoPlaying);
  const [loaded, setLoaded] = useState<{ id: number; ratio: number } | null>(null);
  const [videoSize, setVideoSize] = useState<{ id: number; version: number; ratio: number } | null>(null);
  const [videoFrameLoaded, setVideoFrameLoaded] = useState<{ id: number; version: number } | null>(null);
  const [previewError, setPreviewError] = useState<number | null>(null);
  const [fullQuality, setFullQuality] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [boxes, setBoxes] = useState(!readOnly);
  const [selectedFace, setSelectedFace] = useState<number | null>(initialFaceId);
  const [time, setTime] = useState(0);
  const [cropping, setCropping] = useState(false);
  const [draft, setDraft] = useState<Crop | null>(null);
  const [aspect, setAspect] = useState<Aspect>("free");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const touchGesture = useRef<{ x0: number; y0: number; t0: number; axis: "x" | "down" | "up" | null; dx: number; dy: number; raf: number } | null>(null);
  const swipePending = useRef(false);
  const swipeTimer = useRef<number>(0);
  const enterDir = useRef<0 | 1 | -1>(0);
  const flyHomeRef = useRef<() => boolean>(() => false);
  const idle = useRef<number>(0);
  const hovering = useRef(false);
  const lastTouchTime = useRef(0);
  const wokeAt = useRef(0);
  const root = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const videoSlotRef = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const videoControlsRef = useRef<VideoControlsHandle>(null);
  const desktopClickTimer = useRef(0);
  const lastVideoTap = useRef<{ time: number; zone: "left" | "center" | "right" } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<number>(0);
  const pendingSeek = useRef<number | null>(timestamp);

  // Per-item state starts fresh on every item; Info, face boxes and the window itself carry over.
  useEffect(() => { pendingSeek.current = timestamp; }, [id, timestamp]);
  useEffect(() => {
    window.clearTimeout(swipeTimer.current);
    window.clearTimeout(desktopClickTimer.current);
    swipePending.current = false;
    lastVideoTap.current = null;
    setZoom(1); setSelectedFace(initialFaceId); setTime(0);
    setVideoFrameLoaded(null);
    setVideoPlaying(false);
    setVideoPip(false);
    setSpeedMenuOpen(false);
    setCropping(false); setDraft(null); setMenu(false);
  }, [id, initialFaceId]);

  // Reset the swipe transform before the next item paints (layout effects run in order).
  useLayoutEffect(() => {
    const el = surfaceRef.current;
    if (el) {
      el.classList.remove("pv-swiping");
      el.style.transition = "none";
      el.style.transform = "";
      el.style.opacity = "";
      void el.offsetWidth;
      el.style.transition = "";
    }
    root.current?.style.removeProperty("--pv-backdrop-opacity");
  }, [id]);

  // Keep the native video surface out of the viewer’s slide and fade animations.
  useLayoutEffect(() => {
    const dir = enterDir.current;
    const el = surfaceRef.current;
    if (!dir || !el || !media) return;
    enterDir.current = 0;
    if (media.kind === "video") return;
    el.style.transition = "none";
    el.style.transform = `translate3d(${dir > 0 ? 34 : -34}%, 0, 0)`;
    el.style.opacity = "0";
    void el.offsetWidth;
    el.style.transition = "transform .3s cubic-bezier(.22, 1, .36, 1), opacity .2s ease";
    el.style.transform = "";
    el.style.opacity = "";
  }, [media?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Close by shrinking the photo back into the grid tile it was opened from (Photos-style).
  flyHomeRef.current = () => {
    const el = surfaceRef.current;
    const bg = root.current;
    if (!el || !bg || zoom > 1 || el.classList.contains("pv-video-surface")) return false;
    const tile = [...document.querySelectorAll<HTMLElement>(`[data-viewer-home="${id}"]`)]
      .find(node => !bg.contains(node));
    if (!tile) return false;
    let target = tile.getBoundingClientRect();
    const visible = (r: DOMRect) => r.width > 4 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
    if (!visible(target)) {
      tile.scrollIntoView({ block: "center", inline: "nearest" });
      target = tile.getBoundingClientRect();
      if (!visible(target)) return false;
    }
    const current = el.style.transform;
    el.classList.remove("pv-swiping");
    el.style.transition = "none";
    el.style.transform = "none";
    const base = el.getBoundingClientRect();
    if (base.width < 4 || base.height < 4) { el.style.transform = current; return false; }
    el.style.transformOrigin = "50% 50%";
    el.style.transform = current;
    el.style.clipPath = "inset(0px 0px 0px 0px round 0px)";
    void el.offsetWidth;
    const scale = Math.max(target.width / base.width, target.height / base.height);
    const dx = target.left + target.width / 2 - (base.left + base.width / 2);
    const dy = target.top + target.height / 2 - (base.top + base.height / 2);
    const insetX = Math.max(0, (base.width - target.width / scale) / 2);
    const insetY = Math.max(0, (base.height - target.height / scale) / 2);
    const radius = (parseFloat(getComputedStyle(tile).borderRadius) || 0) / scale;
    const ease = "cubic-bezier(.2, .82, .22, 1)";
    bg.classList.add("pv-flying");
    tile.style.opacity = "0";
    el.style.opacity = "1";
    el.style.transition = `transform .34s ${ease}, clip-path .34s ${ease}`;
    el.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
    el.style.clipPath = `inset(${insetY.toFixed(1)}px ${insetX.toFixed(1)}px ${insetY.toFixed(1)}px ${insetX.toFixed(1)}px round ${radius.toFixed(1)}px)`;
    window.clearTimeout(swipeTimer.current);
    swipeTimer.current = window.setTimeout(() => {
      tile.style.opacity = "";
      onClose();
    }, 340);
    return true;
  };

  const exitActiveFullscreen = useCallback(async () => {
    const webkitDoc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    else if (webkitDoc.webkitFullscreenElement) await webkitDoc.webkitExitFullscreen?.();
  }, []);

  const close = useCallback(() => {
    if (closeTimer.current) return;
    void exitActiveFullscreen();
    if (flyHomeRef.current()) return;
    setPhase("closing");
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = 0;
      onClose();
    }, FADE_MS);
  }, [onClose, exitActiveFullscreen]);
  useEffect(() => () => {
    window.clearTimeout(closeTimer.current);
    window.clearTimeout(desktopClickTimer.current);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
    const onMenuKey = (event: KeyboardEvent) => {
      const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(idx + 1) % items.length]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(idx - 1 + items.length) % items.length]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenu(false);
        menuButtonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onMenuKey, true);
    return () => document.removeEventListener("keydown", onMenuKey, true);
  }, [menu]);

  // Fade in; lock page scroll; sync mobile chrome; return focus to where it was on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => setPhase("open"));
    const unlockScroll = lockBodyScroll();
    document.documentElement.dataset.viewerOpen = "true";
    const dialog = root.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      cancelAnimationFrame(frame);
      unlockScroll();
      delete document.documentElement.dataset.viewerOpen;
      const fallback = document.querySelector<HTMLElement>("dialog[open]") ?? document.getElementById("main-content");
      const keyboardClose = !document.documentElement.hasAttribute("data-pointer-focus");
      const target = keyboardClose && previous?.isConnected && previous !== document.body ? previous : fallback;
      target?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const syncFs = () => {
      const webkitDoc = document as Document & { webkitFullscreenElement?: Element | null };
      const player = video.current as (WebkitVideo & { webkitDisplayingFullscreen?: boolean }) | null;
      setIsFullscreen(Boolean(document.fullscreenElement || webkitDoc.webkitFullscreenElement || player?.webkitDisplayingFullscreen));
    };
    const onWebkitBegin = () => setIsFullscreen(true);
    const onWebkitEnd = () => syncFs();
    const player = video.current;
    document.addEventListener("fullscreenchange", syncFs);
    document.addEventListener("webkitfullscreenchange", syncFs);
    player?.addEventListener("webkitbeginfullscreen", onWebkitBegin);
    player?.addEventListener("webkitendfullscreen", onWebkitEnd);
    return () => {
      document.removeEventListener("fullscreenchange", syncFs);
      document.removeEventListener("webkitfullscreenchange", syncFs);
      player?.removeEventListener("webkitbeginfullscreen", onWebkitBegin);
      player?.removeEventListener("webkitendfullscreen", onWebkitEnd);
    };
  }, [id, isVideo, playback.ready, videoMountKey]);

  // If another video is opened while PiP is running in the background, stop the PiP video immediately.
  useEffect(() => {
    if (!videoView) return;
    const parked = getParkedPip();
    if (parked && parked.mediaId !== id) {
      void stopParkedPip();
    }
  }, [id, videoView]);
  // Controls show on interaction and hide after IDLE_MS of rest (never while a menu is open or a control is hovered).
  const wake = useCallback(() => {
    setControls(prev => {
      if (!prev) wokeAt.current = performance.now();
      return true;
    });
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => {
      if (!hovering.current && !speedMenuOpen && !videoPip && !root.current?.querySelector(":focus-visible")) setControls(false);
    }, IDLE_MS);
  }, [speedMenuOpen, videoPip]);
  const toggleControls = useCallback(() => {
    window.clearTimeout(idle.current);
    setControls(prev => {
      const next = !prev;
      if (next) {
        idle.current = window.setTimeout(() => {
          if (!hovering.current && !speedMenuOpen && !videoPip && !root.current?.querySelector(":focus-visible")) setControls(false);
        }, IDLE_MS);
      }
      return next;
    });
  }, [speedMenuOpen, videoPip]);
  const onMouseMoveRoot = useCallback(() => {
    if (performance.now() - lastTouchTime.current < 600) return;
    wake();
  }, [wake]);
  useEffect(() => { wake(); return () => window.clearTimeout(idle.current); }, [wake]);
  useEffect(() => {
    if (menu || speedMenuOpen || videoPip) {
      window.clearTimeout(idle.current);
      setControls(true);
    } else {
      wake();
    }
  }, [menu, speedMenuOpen, videoPip, wake]);
  const holdControls = useCallback((over: boolean) => {
    hovering.current = over;
    if (!over && root.current) wake();
  }, [wake]);
  const hover = { onMouseEnter: () => holdControls(true), onMouseLeave: () => holdControls(false) };

  const hasPrev = index > 0;
  const hasNext = index < total - 1;
  const step = useCallback(async (delta: -1 | 1) => {
    if ((delta < 0 && !hasPrev) || (delta > 0 && !hasNext)) return false;
    if (isVideoInPip(video.current)) await exitPipOnElement(video.current);
    await stopParkedPip();
    setMenu(false);
    try {
      return await onStep(delta);
    } catch (error) {
      notify(error instanceof Error ? error.message : "Unable to open media", true);
      return false;
    }
  }, [hasPrev, hasNext, onStep, notify]);

  /** Jump the video to ``seconds`` and play (waits for the metadata if it is still loading). */
  const seek = useCallback((seconds: number) => {
    const player = video.current;
    if (player && player.readyState >= 1) {
      player.currentTime = Math.max(0, Math.min(seconds, Number.isFinite(player.duration) ? player.duration : seconds));
      void player.play().catch(() => {});
    } else pendingSeek.current = seconds;
    setTime(seconds);
  }, []);
  const pickFace = useCallback((face: Face) => {
    setSelectedFace(face.id);
    setInfo(true);
    if (face.timestamp !== null) seek(face.timestamp);
  }, [seek]);

  const fullscreen = useCallback(async () => {
    try {
      const webkitDoc = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      const webkitEl = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };
      const webkitPlayer = video.current as (WebkitVideo & { webkitDisplayingFullscreen?: boolean }) | null;
      if (document.fullscreenElement || webkitDoc.webkitFullscreenElement) {
        await exitActiveFullscreen();
      } else if (typeof document.documentElement.requestFullscreen === "function") {
        await document.documentElement.requestFullscreen();
      } else if (typeof webkitEl.webkitRequestFullscreen === "function") {
        await webkitEl.webkitRequestFullscreen();
      } else if (webkitPlayer?.webkitEnterFullscreen) {
        webkitPlayer.webkitEnterFullscreen();
      } else {
        notify("Fullscreen is not available in this browser.", true);
      }
    } catch {
      const webkitPlayer = video.current as WebkitVideo | null;
      if (webkitPlayer?.webkitEnterFullscreen) {
        try {
          webkitPlayer.webkitEnterFullscreen();
          return;
        } catch {
          // Fall through to toast notification.
        }
      }
      notify("Fullscreen is not available in this browser.", true);
    }
  }, [notify, exitActiveFullscreen]);

  const photoGeometry = !!edits.data && hasGeometry(edits.data.edit);
  const waitingForVideoFrame = isVideo && (videoFrameLoaded?.id !== id || videoFrameLoaded.version !== playback.version);
  const markVideoFrame = useCallback((player: HTMLVideoElement) => {
    if (player.readyState >= 2) {
      setVideoFrameLoaded(current => current?.id === id && current.version === playback.version
        ? current : { id, version: playback.version });
    }
  }, [id, playback.version]);
  const videoHostState = useRef({
    id,
    version: playback.version,
    paused,
    facesEnabled: false,
    info: false,
    selectedFace: null as number | null,
    onError: playback.onVideoError,
    onLoaded: playback.onVideoLoaded,
    markFrame: markVideoFrame,
    wake,
  });
  videoHostState.current = {
    id,
    version: playback.version,
    paused,
    facesEnabled: isVideo ? !readOnly : boxes,
    info,
    selectedFace,
    onError: playback.onVideoError,
    onLoaded: playback.onVideoLoaded,
    markFrame: markVideoFrame,
    wake,
  };

  const unavailable = Boolean(media && (media.missing || playback.error
    || (media.kind === "photo" && previewError === media.id)
    || (isVideo && playback.failed && !playback.converting && playback.ready && !playback.needsConvert)));

  // Mount or reclaim the live <video> element inside .pv-video-slot so active PiP survives Back/close cleanly.
  const canRenderVideoElement = Boolean(
    media && isVideo && playback.ready && !unavailable && !media.offline && !playback.converting,
  );
  useLayoutEffect(() => {
    const slot = videoSlotRef.current;
    if (!canRenderVideoElement || !media || !slot) return;

    const itemId = media.id;
    const itemName = media.name;
    const version = playback.version;

    const reclaimed = reclaimParkedPip(itemId, version);
    let el: HTMLVideoElement;
    if (reclaimed) {
      el = reclaimed;
      atomicMove(slot, el);
      el.className = "pv-image pv-loaded";
      el.setAttribute("aria-label", itemName);
    } else {
      void stopParkedPip();
      el = document.createElement("video");
      el.className = "pv-image pv-loaded";
      el.playsInline = true;
      el.preload = "metadata";
      el.poster = `/api/media/${itemId}/thumbnail`;
      el.src = `/api/media/${itemId}/file?v=${version}`;
      el.setAttribute("aria-label", itemName);
      el.autoplay = !videoHostState.current.paused;
      slot.appendChild(el);
    }

    video.current = el;
    setVideoMountKey(k => k + 1);

    if (reclaimed) {
      videoHostState.current.markFrame(el);
      setVideoPlaying(!el.paused && !el.ended);
      if (el.videoHeight) {
        setVideoSize({ id: itemId, version, ratio: el.videoWidth / el.videoHeight });
      }
    }

    const onError = () => videoHostState.current.onError();
    const onPlaying = () => {
      videoHostState.current.markFrame(el);
      setVideoPlaying(true);
      videoHostState.current.wake();
    };
    const onPause = () => {
      setVideoPlaying(false);
      videoHostState.current.wake();
    };
    const onEnded = () => {
      setVideoPlaying(false);
      videoHostState.current.wake();
    };
    const onFrame = () => videoHostState.current.markFrame(el);
    const onTimeUpdate = () => {
      const s = videoHostState.current;
      if (s.facesEnabled && s.info && s.selectedFace !== null) {
        setTime(Math.round(el.currentTime * 5) / 5);
      }
    };
    const onLoadedMetadata = () => {
      const s = videoHostState.current;
      s.onLoaded();
      if (el.videoHeight) setVideoSize({ id: s.id, version: s.version, ratio: el.videoWidth / el.videoHeight });
      if (pendingSeek.current === null) return;
      const duration = el.duration;
      el.currentTime = Math.max(0, Math.min(pendingSeek.current, Number.isFinite(duration) ? duration : pendingSeek.current));
      pendingSeek.current = null;
    };

    el.addEventListener("error", onError);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);
    el.addEventListener("seeked", onFrame);
    el.addEventListener("loadeddata", onFrame);
    el.addEventListener("canplay", onFrame);
    el.addEventListener("timeupdate", onTimeUpdate);
    el.addEventListener("loadedmetadata", onLoadedMetadata);

    return () => {
      el.removeEventListener("error", onError);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("seeked", onFrame);
      el.removeEventListener("loadeddata", onFrame);
      el.removeEventListener("canplay", onFrame);
      el.removeEventListener("timeupdate", onTimeUpdate);
      el.removeEventListener("loadedmetadata", onLoadedMetadata);
      if (video.current === el) video.current = null;

      if (isVideoInPip(el)) {
        parkPipVideo(el, { mediaId: itemId, mediaName: itemName, version });
      } else {
        el.pause();
        el.removeAttribute("src");
        el.load();
        el.remove();
      }
    };
  }, [canRenderVideoElement, media?.id, media?.name, playback.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const togglePlayVideo = useCallback(() => {
    if (videoControlsRef.current) {
      videoControlsRef.current.togglePlay();
      return;
    }
    const player = video.current;
    if (!player) return;
    wake();
    if (player.ended) {
      player.currentTime = 0;
      void player.play().catch(() => {});
      return;
    }
    if (player.paused) void player.play().catch(() => {});
    else player.pause();
  }, [wake]);
  const seekBy = useCallback((delta: number) => {
    if (videoControlsRef.current) {
      videoControlsRef.current.skipBy(delta);
      return;
    }
    const player = video.current;
    if (!player) return;
    const max = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : Number.MAX_SAFE_INTEGER;
    const next = Math.min(max, Math.max(0, (player.currentTime || 0) + delta));
    player.currentTime = next;
    setTime(next);
  }, []);
  const toggleMuteVideo = useCallback(() => {
    if (videoControlsRef.current) {
      videoControlsRef.current.toggleMute();
      return;
    }
    const player = video.current;
    if (!player) return;
    player.muted = !player.muted;
    if (!player.muted && player.volume === 0) player.volume = 0.7;
  }, []);
  const facesEnabled = isVideo ? !readOnly : boxes;
  const canZoom = media?.kind === "photo" && !cropping && !photoGeometry;

  // Keyboard: arrows step; Esc closes the menu, then a crop, the face inspector, the Info panel, then the
  // viewer; "i" Info, "f" fullscreen, "b" face boxes, +/- zoom; Space/k/m/j/l control video playback.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]:not(.pv-root)")) return;   // a dialog above us has the keys
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key;
      if (key === "ArrowLeft" && !(target instanceof HTMLVideoElement) && !target?.closest(".pv-scrubber")) { event.preventDefault(); step(-1); }
      else if (key === "ArrowRight" && !(target instanceof HTMLVideoElement) && !target?.closest(".pv-scrubber")) { event.preventDefault(); step(1); }
      else if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (isFullscreen) void exitActiveFullscreen();
        else if (videoControlsRef.current?.closeSpeedMenu()) return;
        else if (menu) setMenu(false);
        else if (cropping) setCropping(false);
        else if (selectedFace !== null) setSelectedFace(null);
        else if (info) setInfo(false);
        else close();
      }
      else if (isVideo && key === " " && !target?.closest("button, a, [role='slider'], [role='menuitem'], [role='menuitemradio']")) {
        event.preventDefault();
        togglePlayVideo();
      }
      else if (isVideo && (key === "k" || key === "K")) { event.preventDefault(); togglePlayVideo(); }
      else if (isVideo && (key === "m" || key === "M")) { event.preventDefault(); toggleMuteVideo(); }
      else if (isVideo && (key === "j" || key === "J")) { event.preventDefault(); seekBy(-10); }
      else if (isVideo && (key === "l" || key === "L")) { event.preventDefault(); seekBy(10); }
      else if (isVideo && key === "ArrowUp" && !menu && !speedMenuOpen && !info && !target?.closest(".pv-scrubber, input, button, a, [role='menuitemradio']")) {
        event.preventDefault();
        videoControlsRef.current?.adjustVolume(0.1);
      }
      else if (isVideo && key === "ArrowDown" && !menu && !speedMenuOpen && !info && !target?.closest(".pv-scrubber, input, button, a, [role='menuitemradio']")) {
        event.preventDefault();
        videoControlsRef.current?.adjustVolume(-0.1);
      }
      else if (key === "i") setInfo(open => !open);
      else if (key === "f") void fullscreen();
      else if (key === "b" && media?.kind === "photo" && !readOnly) setBoxes(on => !on);
      else if ((key === "+" || key === "=") && canZoom) setZoom(z => Math.min(4, z + 0.5));
      else if (key === "-" && canZoom) setZoom(z => Math.max(1, z - 0.5));
      else return;
      wake();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [step, menu, speedMenuOpen, isFullscreen, exitActiveFullscreen, cropping, selectedFace, info, close, wake, fullscreen, canZoom, readOnly, media?.kind, isVideo, togglePlayVideo, toggleMuteVideo, seekBy]);

  // Preload the neighbours' previews (or thumbnails for videos) and warm-cache Subject Lift masks for instant swiping.
  useEffect(() => {
    if (!media) return;
    neighbors.forEach(({ id: other, kind }) => {
      const image = new Image();
      image.src = (kind === "video" || (!kind && isVideo)) ? `/api/media/${other}/thumbnail` : previewUrl(other);
    });
    const immediate = neighbors.slice(0, 2).filter(item => item.kind === "photo");
    if (!boxes || !immediate.length) return;
    const timer = window.setTimeout(() => {
      immediate.forEach(({ id: other }) => {
        const key = `/media/${other}/subject-masks`;
        void queryClient.prefetchQuery({
          queryKey: apiKey(key),
          queryFn: ({ signal }) => fetchApi(key, signal),
          staleTime: 120_000,
        }).catch(() => {});
      });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [media, neighbors, boxes, isVideo]);

  const resetSwipeDom = (animate: boolean) => {
    const el = surfaceRef.current;
    const bg = root.current;
    if (el) {
      el.classList.remove("pv-swiping");
      el.style.transition = animate ? "transform .24s cubic-bezier(.22, 1, .36, 1), opacity .2s ease" : "none";
      el.style.transform = "";
      el.style.opacity = "";
    }
    if (bg) {
      bg.classList.remove("pv-gesture");
      bg.style.removeProperty("--pv-backdrop-opacity");
    }
  };

  const cancelTouchStage = () => {
    const gesture = touchGesture.current;
    touchGesture.current = null;
    if (!gesture) return;
    cancelAnimationFrame(gesture.raf);
    if (gesture.axis) resetSwipeDom(true);
  };

  const onTouchStartStage = (event: React.TouchEvent<HTMLDivElement>) => {
    lastTouchTime.current = performance.now();
    if (swipePending.current || zoom > 1 || cropping || menu || event.touches.length !== 1) {
      cancelTouchStage();
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest(".pv-subject-dock, .pv-video-dock, .pv-speed-menu, .pv-pip-overlay, .pv-center-play, .pv-top, .pv-nav, .pv-info, button, a, input, select, textarea")) {
      touchGesture.current = null;
      return;
    }
    const touch = event.touches[0];
    touchGesture.current = { x0: touch.clientX, y0: touch.clientY, t0: performance.now(), axis: null, dx: 0, dy: 0, raf: 0 };
  };

  const onTouchMoveStage = (event: React.TouchEvent<HTMLDivElement>) => {
    const g = touchGesture.current;
    if (!g || event.touches.length !== 1 || zoom > 1 || cropping) {
      cancelTouchStage();
      return;
    }
    const touch = event.touches[0];
    const dx = touch.clientX - g.x0;
    const dy = touch.clientY - g.y0;
    if (!g.axis) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.1) g.axis = "x";
      else if (dy > 0 && dy > Math.abs(dx) * 1.15) g.axis = "down";
      else if (dy < 0 && -dy > Math.abs(dx) * 1.15 && !info) g.axis = "up";
      else { touchGesture.current = null; return; }
      const surface = surfaceRef.current;
      if (surface && !surface.classList.contains("pv-video-surface")) {
        surface.classList.add("pv-swiping");
        surface.style.transition = "none";
      }
      root.current?.classList.add("pv-gesture");
    }
    g.dx = dx;
    g.dy = dy;
    if (g.raf) return;
    g.raf = requestAnimationFrame(() => {
      g.raf = 0;
      const el = surfaceRef.current;
      if (!el || el.classList.contains("pv-video-surface")) return;
      if (g.axis === "x") {
        const blocked = (g.dx > 0 && !hasPrev) || (g.dx < 0 && !hasNext);
        const tx = blocked ? g.dx * 0.24 : g.dx;
        el.style.transform = `translate3d(${tx.toFixed(1)}px, 0, 0)`;
      } else if (g.axis === "up") {
        const ty = Math.max(-72, g.dy * 0.36);
        el.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0)`;
      } else if (g.axis === "down") {
        if (info) {
          const ty = Math.min(72, Math.max(0, g.dy * 0.36));
          el.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0)`;
          return;
        }
        const ty = Math.max(0, g.dy);
        const tx = g.dx * 0.22;
        const scale = Math.max(0.78, 1 - ty / 820);
        el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
        const alpha = Math.max(0.15, 1 - ty / 420);
        root.current?.style.setProperty("--pv-backdrop-opacity", alpha.toFixed(3));
      }
    });
  };

  const onTouchEndStage = (event: React.TouchEvent<HTMLDivElement>) => {
    lastTouchTime.current = performance.now();
    const g = touchGesture.current;
    touchGesture.current = null;
    if (!g) return;
    cancelAnimationFrame(g.raf);
    const touch = event.changedTouches[0];
    const dx = touch ? touch.clientX - g.x0 : g.dx;
    const dy = touch ? touch.clientY - g.y0 : g.dy;
    if (!g.axis) {
      if (Math.hypot(dx, dy) < 10) {
        const target = event.target as HTMLElement | null;
        const videoSurface = target?.closest(".pv-video-surface");
        const player = video.current;
        if (videoSurface && isVideo && playback.ready && !unavailable && !media?.offline) {
          const rect = videoSurface.getBoundingClientRect();
          const relX = rect.width > 0 ? ((touch ? touch.clientX : g.x0) - rect.left) / rect.width : 0.5;
          const zone: "left" | "center" | "right" = relX < 0.35 ? "left" : relX > 0.65 ? "right" : "center";
          const now = performance.now();
          const prevTap = lastVideoTap.current;
          if (zone !== "center" && prevTap && prevTap.zone === zone && now - prevTap.time < 280) {
            lastVideoTap.current = null;
            videoControlsRef.current?.skipBy(zone === "left" ? -10 : 10);
            return;
          }
          lastVideoTap.current = { time: now, zone };
          if (player && (player.paused || player.ended)) togglePlayVideo();
          else toggleControls();
        } else {
          toggleControls();
        }
      }
      return;
    }
    const dt = Math.max(16, performance.now() - g.t0);
    const vx = dx / dt;
    const vy = dy / dt;
    const el = surfaceRef.current;

    if (g.axis === "x") {
      const goNext = (dx < -54 || (dx < -22 && vx < -0.35)) && hasNext;
      const goPrev = (dx > 54 || (dx > 22 && vx > 0.35)) && hasPrev;
      if (goNext || goPrev) {
        const dir: -1 | 1 = goNext ? 1 : -1;
        const animate = !!el && !el.classList.contains("pv-video-surface")
          && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        swipePending.current = true;
        enterDir.current = animate ? dir : 0;
        root.current?.classList.remove("pv-gesture");
        const finish = async () => {
          const moved = await step(dir);
          swipePending.current = false;
          if (!moved) {
            enterDir.current = 0;
            resetSwipeDom(animate);
          }
        };
        if (animate) {
          el.classList.remove("pv-swiping");
          el.style.transition = "transform .18s cubic-bezier(.22, 1, .36, 1), opacity .15s ease";
          el.style.transform = `translate3d(${dir > 0 ? "-105%" : "105%"}, 0, 0)`;
          el.style.opacity = "0";
          swipeTimer.current = window.setTimeout(() => void finish(), 155);
        } else {
          resetSwipeDom(false);
          void finish();
        }
        return;
      }
      resetSwipeDom(true);
    } else if (g.axis === "up") {
      if (dy < -55 || (dy < -24 && vy < -0.35)) {
        setInfo(true);
        wake();
      }
      resetSwipeDom(true);
    } else if (g.axis === "down") {
      if (info) {
        if (dy > 55 || (dy > 24 && vy > 0.35)) setInfo(false);
        resetSwipeDom(true);
        return;
      }
      if (dy > 90 || (dy > 40 && vy > 0.42)) {
        root.current?.classList.remove("pv-gesture");
        if (flyHomeRef.current()) return;
        if (el) {
          el.classList.remove("pv-swiping");
          el.style.transition = "transform .2s cubic-bezier(.22, 1, .36, 1), opacity .18s ease";
          el.style.transform = `translate3d(${(dx * 0.25).toFixed(1)}px, 100vh, 0) scale(0.76)`;
          el.style.opacity = "0";
        }
        root.current?.style.setProperty("--pv-backdrop-opacity", "0");
        swipeTimer.current = window.setTimeout(onClose, 190);
        return;
      }
      resetSwipeDom(true);
    }
  };

  const favorite = !!media?.favorite;
  const toggleFavorite = () => media && void action.run(async () => {
    const result = await mutate<Audited>("/favorites", { media_ids: [media.id], favorite: !favorite });
    pushUndo(favorite ? "Removed from favorites" : "Added to favorites", undoAudit(result.audit_id));
    detail.reload();
  });
  const restore = () => media && void action.run(async () => {
    await mutate(`/media/${media.id}/restore`);
    detail.reload();
  }, "Media restored to the index.");

  const dimensions = media ?? previewHint;
  const ratio = (isVideo
    ? videoSize?.id === id && videoSize.version === playback.version ? videoSize.ratio : null
    : loaded?.id === id ? loaded.ratio : null)
    ?? (dimensions?.width && dimensions?.height ? dimensions.width / dimensions.height : null);
  const faces = (media?.faces ?? []).filter(face => face.id === selectedFace && !face.deleted_at
    && (media?.kind === "photo" || (face.timestamp !== null && Math.abs(face.timestamp - time) < 0.6)));
  const isRaw = !!media && RAW_EXT.test(media.name);
  const openPersonFromDock = useCallback((personId: number, faceId: number) => {
    void exitActiveFullscreen();
    onProfile(faceId, video.current?.currentTime ?? pendingSeek.current, video.current?.paused ?? paused);
    navigate(`/people/${personId}`);
  }, [navigate, onProfile, paused, exitActiveFullscreen]);

  const subjectLift = media && facesEnabled && !media.deleted_at && !cropping && (
    <SubjectLift key={media.id} media={media} stage={stageRef}
      visible={controlsVisible && !info} edit={photoGeometry ? edits.data?.edit : undefined}
      onShowPeople={() => { setInfo(true); wake(); }}
      onWake={wake} onDockHover={holdControls} onOpenPerson={openPersonFromDock} />
  );

  const pendingPreview = (
    <div className="pv-scroll" role="status" aria-label="Loading preview">
      <div className="pv-surface pv-loading-surface" style={ratio ? { "--pv-ratio": ratio } as CSSProperties : undefined}>
        <Thumbnail src={`/api/media/${id}/thumbnail?size=384`} alt="" eager icon={dimensions?.kind === "video" ? "video" : "photo"} />
      </div>
    </div>
  );
  let stage: ReactNode;
  if (!media) {
    stage = detail.error
      ? <div className="pv-message"><p>{detail.error}</p><button type="button" className="pv-pill" onClick={detail.reload}>Try again</button></div>
      : pendingPreview;
  } else if (media.offline && !media.missing) {
    stage = (
      <div className="pv-message">
        <img className="pv-message-thumb" src={`/api/media/${media.id}/thumbnail`} alt="" />
        <h3>This original is offline</h3>
        <p>It lives on a library that cannot be reached right now. Nothing is lost: it opens again as soon as the library is back.</p>
      </div>
    );
  } else if (unavailable) {
    stage = (
      <div className="pv-message">
        <Icon name="alert" size={40} />
        <h3>{media.missing ? "Original file is missing" : playback.error ? "Video conversion failed" : "Preview unavailable"}</h3>
        <p>{media.missing
          ? "Reconnect the library drive or restore the file to its original location, then run a cleanup check."
          : readOnly ? "The browser could not display this file. Ask the library admin to check it."
          : playback.error ?? "The browser could not display this file. Try downloading the original or checking the library."}</p>
        {!readOnly && <div className="pv-message-actions">
          {playback.error && !media.missing && <button type="button" className="pv-pill pv-pill-primary" onClick={() => setConvertOpen(true)}>Retry conversion</button>}
          {!media.missing && <a className="pv-pill" href={`/api/media/${media.id}/file`} download>Download original</a>}
        </div>}
      </div>
    );
  } else if (isVideo && playback.converting && !playback.ready) {
    stage = (
      <div className="pv-message pv-convert">
        <img className="pv-message-thumb" src={`/api/media/${media.id}/thumbnail`} alt="" />
        <p className="pv-eyebrow">Processing video</p>
        <h3>{media.name}</h3>
        <p>{playback.stage}</p>
        <div className="pv-progress"><div className={`pv-progress-fill${playback.indeterminate ? " indeterminate" : ""}`}
          style={playback.indeterminate ? undefined : { width: `${Math.max(4, playback.progress)}%` }} /></div>
        <p className="pv-muted">{!playback.indeterminate && playback.progress > 0 ? `${Math.round(playback.progress)}% · ` : "Working… · "}
          your original video stays unchanged.</p>
      </div>
    );
  } else if (isVideo && playback.needsConvert && playback.failed && !playback.converting) {
    stage = (
      <div className="pv-message pv-convert">
        <img className="pv-message-thumb" src={`/api/media/${media.id}/thumbnail`} alt="" />
        <p className="pv-eyebrow">Conversion available</p>
        <h3>{media.name}</h3>
        <p>{readOnly ? "Ask the library admin to prepare this video for browser playback." : "This format may not play in the browser. Convert only when you choose — the original file stays unchanged."}</p>
        {!readOnly && <div className="pv-message-actions">
          <button type="button" className="pv-pill pv-pill-primary" onClick={() => setConvertOpen(true)}><Icon name="spark" size={16} />Convert for browser</button>
          <a className="pv-pill" href={`/api/media/${media.id}/file`} download>Download original</a>
        </div>}
      </div>
    );
  } else if (isVideo && !playback.ready) {
    stage = pendingPreview;
  } else if (media.kind === "photo" && edits.data && (cropping || photoGeometry)) {
    stage = (
      <div className="pv-edit-canvas">
        <EditCanvas src={previewUrl(media.id)} alt={media.name} edit={edits.data.edit}
          cropping={cropping} draft={draft} aspect={aspect} onDraft={setDraft} overlay={subjectLift} />
      </div>
    );
  } else {
    // The surface is exactly the fitted media box, so face boxes line up with the picture.
    stage = (
      <div className={`pv-scroll${zoom > 1 ? " pv-zoomed" : ""}`}>
        <div ref={surfaceRef} className={`pv-surface${isVideo ? " pv-video-surface" : ""}`} style={{
          ...(ratio ? { "--pv-ratio": ratio } as CSSProperties : {}),
          "--pv-zoom": zoom,
        } as CSSProperties}>
          {!isVideo && <img className="pv-image pv-placeholder" src={`/api/media/${media.id}/thumbnail?size=384`} alt="" aria-hidden="true" />}
          {!isVideo && (
            <img key={`${media.id}-${fullQuality === media.id}`} className={`pv-image${loaded?.id === media.id ? " pv-loaded" : ""}`}
              src={previewUrl(media.id, media.edit_version, fullQuality === media.id)} alt={media.name} draggable={false}
              onLoad={({ currentTarget: img }) => setLoaded({ id: media.id, ratio: img.naturalWidth / img.naturalHeight })}
              onError={() => setPreviewError(media.id)} />
          )}
          {isVideo && <div ref={videoSlotRef} className="pv-video-slot" />}
          {waitingForVideoFrame && (
            <Thumbnail className="pv-video-poster" src={`/api/media/${media.id}/thumbnail?size=384`} alt="" icon="video" eager />
          )}
          {isVideo && <div className="pv-video-swipe" aria-hidden="true" />}
          {(isVideo || loaded?.id === media.id) && subjectLift}
          {facesEnabled && info && faces.length > 0 && media.width && media.height && (
            <div className="pv-faces" aria-label="Faces">
              {faces.map(face => (
                <button key={face.id} type="button" className="pv-face-box active"
                  style={{
                    left: `${(face.bbox[0] / media.width!) * 100}%`, top: `${(face.bbox[1] / media.height!) * 100}%`,
                    width: `${(face.bbox[2] / media.width!) * 100}%`, height: `${(face.bbox[3] / media.height!) * 100}%`,
                  }}
                  onClick={(event) => { event.stopPropagation(); pickFace(face); }}
                  aria-label={`Inspect ${face.display_name || "face"} ${face.id}`} aria-pressed={face.id === selectedFace}
                  title={face.display_name || "Unassigned"}>
                  <span>{face.display_name || "Unassigned"}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return createPortal(
    <dialog ref={root} className={`pv-root pv-${phase}${videoView ? " pv-video-view" : ""}${controlsVisible ? "" : " pv-idle"}${info ? " pv-with-info" : ""}`}
      aria-label={media?.name ?? "Viewer"} onCancel={(event) => event.preventDefault()}
      onMouseMove={onMouseMoveRoot} onFocus={wake} onKeyDown={wake}
      onClick={(event) => {
        if (menu && !(event.target instanceof HTMLElement && event.target.closest(".pv-menu-anchor"))) setMenu(false);
      }}>
      <div ref={stageRef} className={`pv-stage${zoom > 1 || cropping ? " pv-stage-zoomed" : ""}`}
        onTouchStart={onTouchStartStage} onTouchMove={onTouchMoveStage} onTouchEnd={onTouchEndStage} onTouchCancel={cancelTouchStage}
        onClick={(event) => {
          const target = event.target as HTMLElement | null;
          if (menu) {
            if (!target?.closest(".pv-menu-anchor")) setMenu(false);
            return;
          }
          if (performance.now() - lastTouchTime.current < 450) return;
          if (zoom > 1 || cropping) return;
          if (target?.closest(".pv-subject-dock, .pv-video-dock, .pv-speed-menu, .pv-pip-overlay, .pv-center-play, .pv-top, .pv-nav, .pv-info, .pv-face-box, button, a, input, select, textarea")) return;
          if (isVideo && playback.ready && !unavailable && !media?.offline && target?.closest(".pv-video-surface")) {
            window.clearTimeout(desktopClickTimer.current);
            desktopClickTimer.current = window.setTimeout(() => {
              desktopClickTimer.current = 0;
              togglePlayVideo();
            }, 210);
            return;
          }
          if (performance.now() - wokeAt.current < 350) return;
          toggleControls();
        }}
        onDoubleClick={(event) => {
          const target = event.target as HTMLElement | null;
          if (zoom > 1 || cropping || menu) return;
          if (target?.closest(".pv-subject-dock, .pv-video-dock, .pv-speed-menu, .pv-pip-overlay, .pv-center-play, .pv-top, .pv-nav, .pv-info, .pv-face-box, button, a, input, select, textarea")) return;
          if (isVideo && playback.ready && !unavailable && !media?.offline && target?.closest(".pv-video-surface")) {
            window.clearTimeout(desktopClickTimer.current);
            desktopClickTimer.current = 0;
            event.preventDefault();
            void fullscreen();
          }
        }}>
        {stage}
        {media && isVideo && playback.ready && !unavailable && !media.offline && !playback.converting && (
          <VideoControls
            ref={videoControlsRef}
            videoRef={video}
            videoKey={videoMountKey}
            mediaId={media.id}
            mediaName={media.name}
            durationHint={media.duration}
            visible={controlsVisible && !info}
            waitingForFrame={waitingForVideoFrame}
            isFullscreen={isFullscreen}
            hasPrev={hasPrev}
            hasNext={hasNext}
            onStep={delta => { void step(delta); }}
            onWake={wake}
            onHoverChange={holdControls}
            onToggleFullscreen={() => void fullscreen()}
            onPipChange={setVideoPip}
            onPipEntered={close}
            onSpeedMenuChange={setSpeedMenuOpen}
          />
        )}
        <div className="pv-top" {...hover}>
          <div className="pv-top-start">
            <button type="button" className="pv-icon" onClick={close} aria-label="Back" title="Back (Esc)">
              <Icon name="back" size={22} />
            </button>
            {total > 1 && <span className="pv-position">{index + 1} of {total}</span>}
          </div>
          {media && (
            <div className="pv-top-notch" aria-label="Media details">
              <span>{dateLabel(media.captured_at)}</span>
              {isVideo && media.duration != null && <>
                <span className="pv-notch-dot" aria-hidden="true" />
                <span className="pv-notch-meta">{timeLabel(media.duration)}</span>
              </>}
              {isVideo && resolutionBadge(media.width, media.height) && (
                <span className="pv-notch-tag">{resolutionBadge(media.width, media.height)}</span>
              )}
            </div>
          )}
          <div className="pv-top-actions">
            {canZoom && (
              <div className="pv-zoom" role="group" aria-label="Zoom">
                <button type="button" className="pv-icon pv-icon-small" disabled={zoom <= 1} onClick={() => setZoom(z => Math.max(1, z - 0.5))} aria-label="Zoom out" title="Zoom out (−)"><Icon name="minus" size={18} /></button>
                <button type="button" className="pv-zoom-value" onClick={() => setZoom(1)} aria-label="Fit to screen" title="Fit to screen">{Math.round(zoom * 100)}%</button>
                <button type="button" className="pv-icon pv-icon-small" disabled={zoom >= 4} onClick={() => setZoom(z => Math.min(4, z + 0.5))} aria-label="Zoom in" title="Zoom in (+)"><Icon name="plus" size={18} /></button>
              </div>
            )}
            {!readOnly && media?.kind === "photo" && !media.deleted_at && !cropping && !unavailable && !media.offline && (
              <button type="button" className={`pv-icon${boxes ? " pv-active" : ""}`} onClick={() => setBoxes(on => !on)}
                aria-label="Subject Lift" aria-pressed={boxes} title="Subject Lift (B)">
                <Icon name="people" size={22} />
              </button>
            )}
            {isRaw && media && fullQuality !== media.id && (
              <button type="button" className="pv-icon" onClick={() => setFullQuality(media.id)}
                aria-label="Full quality" title="Load the full-quality RAW (slower)">
                <Icon name="expand" size={22} />
              </button>
            )}
            <button type="button" className={`pv-icon${info ? " pv-active" : ""}`} onClick={() => setInfo(open => !open)}
              aria-label="Info" aria-pressed={info} title="Info (i)">
              <Icon name="info" size={22} />
            </button>
            {!readOnly && <button type="button" className={`pv-icon${favorite ? " pv-favorite" : ""}`} onClick={toggleFavorite}
              disabled={!media || action.busy} aria-label={favorite ? "Remove from favorites" : "Add to favorites"} aria-pressed={favorite}
              title={favorite ? "Unfavorite" : "Favorite"}>
              <Icon name="star" size={22} />
            </button>}
            {!readOnly && <div className="pv-menu-anchor">
              <button ref={menuButtonRef} type="button" className={`pv-icon${menu ? " pv-active" : ""}`} onClick={() => setMenu(open => !open)}
                aria-label="More options" aria-haspopup="menu" aria-expanded={menu} title="More options">
                <Icon name="more" size={22} />
              </button>
              {menu && media && (
                <div ref={menuRef} className="pv-menu" role="menu" aria-label="More options">
                  <Link role="menuitem" to={`/search?similar=${media.id}`} onClick={close}><Icon name="spark" size={18} />Find similar</Link>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); void fullscreen(); }}>
                    <Icon name={isFullscreen ? "compress" : "expand"} size={18} />{isFullscreen ? "Exit full screen" : "Full screen"}</button>
                  <button type="button" role="menuitem" disabled={action.busy} onClick={() => {
                    setMenu(false);
                    void action.run(() => mutate(`/media/${media.id}/reveal`), "Shown in Finder.");
                  }}><Icon name="folder" size={18} />Show in Finder</button>
                  <a role="menuitem" href={`/api/media/${media.id}/file`} download onClick={() => setMenu(false)}>
                    <Icon name="download" size={18} />Download</a>
                  {media.has_original && <a role="menuitem" href={`/api/media/${media.id}/original`} download onClick={() => setMenu(false)}>
                    <Icon name="download" size={18} />Download pre-conversion original</a>}
                  {isVideo && playback.needsConvert && !playback.converting && !media.missing && (
                    <button type="button" role="menuitem" onClick={() => { setMenu(false); setConvertOpen(true); }}>
                      <Icon name="spark" size={18} />Convert for browser</button>
                  )}
                  {isVideo && playback.hasCopy && !playback.converting && (
                    <button type="button" role="menuitem" onClick={() => { setMenu(false); setCopyOpen(true); }}>
                      <Icon name="close" size={18} />Remove converted copy</button>
                  )}
                  {media.deleted_at
                    ? <button type="button" role="menuitem" disabled={action.busy} onClick={() => { setMenu(false); restore(); }}>
                        <Icon name="restore" size={18} />Restore</button>
                    : <button type="button" role="menuitem" className="pv-menu-danger" onClick={() => { setMenu(false); setDeleteOpen(true); }}>
                        <Icon name="trash" size={18} />Delete</button>}
                </div>
              )}
            </div>}
          </div>
        </div>

        {hasPrev && (
          <button type="button" className="pv-nav pv-prev" onClick={() => step(-1)} aria-label="Previous" title="Previous (←)" {...hover}>
            <Icon name="chevronLeft" size={28} />
          </button>
        )}
        {hasNext && (
          <button type="button" className="pv-nav pv-next" onClick={() => step(1)} aria-label="Next" title="Next (→)" {...hover}>
            <Icon name="chevronRight" size={28} />
          </button>
        )}
      </div>
      {/* Its own column: opening it narrows the stage, so the photo re-fits beside the panel. */}
      <div className="pv-info-slot" inert={!info}>
        {readOnly ? <section className="pv-info" aria-label="Info">
          <header className="pv-info-header">
            <button type="button" className="pv-icon" aria-label="Close info" onClick={() => setInfo(false)}><Icon name="close" size={20} /></button>
            <h2>Info</h2>
          </header>
          {media && <div className="pv-info-body viewer-media-info">
            <h3>{media.name}</h3>
            <p>{dateLabel(media.captured_at)}</p>
            {media.width && media.height ? <p>{media.width} × {media.height}</p> : null}
            {media.duration != null && <p>{timeLabel(media.duration)}</p>}
          </div>}
        </section> : <InfoPanel media={media} onOpenProfile={() => {
          void exitActiveFullscreen();
          onProfile(selectedFace, video.current?.currentTime ?? pendingSeek.current, video.current?.paused ?? paused);
        }} onClose={() => setInfo(false)} video={video} onSeek={seek}
          selectedFace={selectedFace} onSelectFace={pickFace} onClearFace={() => setSelectedFace(null)}
          edits={edits.data ?? null} cropping={cropping} draft={draft} aspect={aspect}
          onCropping={setCropping} onDraft={setDraft} onAspect={setAspect}
          playback={playback} onConvert={() => setConvertOpen(true)} onDelete={() => setDeleteOpen(true)} onRestore={restore} />}
      </div>

      <ConfirmDialog open={deleteOpen} onClose={() => setDeleteOpen(false)} title="Move this item to Deleted?"
        description="The original file stays on disk. Restore it anytime from the Deleted tab, or permanently remove it there."
        label="Delete" success="Moved to Deleted. Original file unchanged."
        onConfirm={async () => {
          await mutate(`/media/${id}`, undefined, "DELETE");
          close();
        }} />
      <ConfirmDialog open={convertOpen} onClose={() => setConvertOpen(false)} title="Convert this video for browser playback?"
        description="This creates a compatible MP4 playback copy in the local app cache. Your original video and indexed path remain unchanged."
        label="Convert video" danger={false} refresh={false} onConfirm={playback.convert} />
      <ConfirmDialog open={copyOpen} onClose={() => setCopyOpen(false)} title="Remove converted playback copy?"
        description="Permanently removes the generated MP4 from disk. Your original video stays untouched. To play it here again, convert it manually."
        label="Remove copy" refresh={false}
        onConfirm={async () => {
          if (isVideoInPip(video.current)) await exitPipOnElement(video.current);
          video.current?.pause();
          await playback.removeCopy();
          refreshData();
        }} />
    </dialog>,
    document.body,
  );
}
