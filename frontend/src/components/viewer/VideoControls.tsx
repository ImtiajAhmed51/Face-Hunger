import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  exitPipOnElement,
  getParkedPip,
  isVideoInPip,
  type WebkitVideo,
} from "../../lib/pipSession";
import { timeLabel } from "../../api";
import { Icon } from "../Icon";

export type { WebkitVideo };

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const VOLUME_STORAGE_KEY = "fh_video_volume";
const MUTED_STORAGE_KEY = "fh_video_muted";

export interface VideoControlsHandle {
  togglePlay: () => void;
  skipBy: (delta: number) => void;
  toggleMute: () => void;
  adjustVolume: (delta: number) => void;
  closeSpeedMenu: () => boolean;
  exitPipIfActive: () => void;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function readSavedVolume(): number {
  try {
    const raw = sessionStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clamp(parsed, 0, 1);
    }
  } catch {
    // Ignore storage access errors in private browsing.
  }
  return 1;
}

function readSavedMuted(): boolean {
  try {
    return sessionStorage.getItem(MUTED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveVolumePref(volume: number, muted: boolean) {
  try {
    sessionStorage.setItem(VOLUME_STORAGE_KEY, clamp(volume, 0, 1).toFixed(2));
    sessionStorage.setItem(MUTED_STORAGE_KEY, muted ? "1" : "0");
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function bufferedEndFor(player: HTMLVideoElement, currentTime: number): number {
  const { buffered } = player;
  for (let i = 0; i < buffered.length; i += 1) {
    if (buffered.start(i) <= currentTime + 0.5 && buffered.end(i) >= currentTime) {
      return buffered.end(i);
    }
  }
  return buffered.length > 0 ? buffered.end(buffered.length - 1) : 0;
}

export const VideoControls = forwardRef<VideoControlsHandle, {
  videoRef: RefObject<HTMLVideoElement | null>;
  videoKey?: number;
  mediaId: number;
  mediaName: string;
  durationHint: number | null;
  visible: boolean;
  waitingForFrame: boolean;
  isFullscreen: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  onStep: (delta: -1 | 1) => void;
  onWake: () => void;
  onHoverChange: (over: boolean) => void;
  onToggleFullscreen: () => void;
  onPipChange?: (active: boolean) => void;
  onPipEntered?: () => void;
  onSpeedMenuChange?: (open: boolean) => void;
}>(function VideoControls(
  {
    videoRef,
    videoKey = 0,
    mediaId,
    mediaName,
    durationHint,
    visible,
    waitingForFrame,
    isFullscreen,
    hasPrev,
    hasNext,
    onStep,
    onWake,
    onHoverChange,
    onToggleFullscreen,
    onPipChange,
    onPipEntered,
    onSpeedMenuChange,
  },
  ref,
) {
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number>(durationHint && Number.isFinite(durationHint) ? durationHint : 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(() => readSavedMuted());
  const [volume, setVolume] = useState(() => readSavedVolume());
  const [speed, setSpeed] = useState(1);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);

  const scrubberRef = useRef<HTMLDivElement>(null);
  const speedAnchorRef = useRef<HTMLDivElement>(null);
  const speedTriggerRef = useRef<HTMLButtonElement>(null);
  const toastTimer = useRef(0);
  const activePointerId = useRef<number | null>(null);
  const wasInPipRef = useRef(false);
  const onPipEnteredRef = useRef(onPipEntered);
  onPipEnteredRef.current = onPipEntered;

  const webkitPlayer = videoRef.current as WebkitVideo | null;
  const standardPipSupported = typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled);
  const webkitPipSupported = Boolean(webkitPlayer?.webkitSupportsPresentationMode?.("picture-in-picture"));
  const pipSupported = standardPipSupported || webkitPipSupported;

  const flashToast = useCallback((label: string) => {
    setToastText(label);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(null), 950);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  useEffect(() => {
    onSpeedMenuChange?.(speedOpen);
  }, [speedOpen, onSpeedMenuChange]);

  useEffect(() => {
    onPipChange?.(isPip);
  }, [isPip, onPipChange]);

  const exitPipIfActive = useCallback(() => {
    void exitPipOnElement(videoRef.current);
    setIsPip(false);
  }, [videoRef]);

  // Reset per-item playback telemetry unless reclaiming a live PiP <video> for the same item.
  useEffect(() => {
    setBuffering(false);
    setScrubFraction(null);
    setHoverFraction(null);
    setToastText(null);
    setSpeedOpen(false);

    const player = videoRef.current;
    const isReclaimedLive = Boolean(player && player.readyState >= 1 && (player.currentTime > 0 || !player.paused));
    if (isReclaimedLive && player) {
      const dur = Number.isFinite(player.duration) && player.duration > 0
        ? player.duration
        : (durationHint && Number.isFinite(durationHint) ? durationHint : 0);
      setDuration(dur);
      setCurrentTime(player.currentTime || 0);
      setPlaying(!player.paused && !player.ended);
      setEnded(Boolean(player.ended));
      setSpeed(player.playbackRate || 1);
      setVolume(player.volume);
      setMuted(player.muted);
      setIsPip(isVideoInPip(player));
      return;
    }

    setPlaying(false);
    setEnded(false);
    setCurrentTime(0);
    setDuration(durationHint && Number.isFinite(durationHint) ? durationHint : 0);
    setBufferedEnd(0);
    setSpeed(1);
    setIsPip(false);

    const savedVol = readSavedVolume();
    const savedMuted = readSavedMuted();
    setVolume(savedVol);
    setMuted(savedMuted);
    if (player) {
      player.playbackRate = 1;
      player.volume = savedVol;
      player.muted = savedMuted;
    }
  }, [mediaId, durationHint, videoRef]);

  // Close speed menu on outside pointerdown or Escape.
  useEffect(() => {
    if (!speedOpen) return;
    const onPointerDown = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target && !speedAnchorRef.current?.contains(target)) {
        setSpeedOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [speedOpen]);

  useEffect(() => {
    const player = videoRef.current as WebkitVideo | null;
    if (!player) return;

    // Apply persisted audio preferences only for freshly mounted videos (preserve reclaimed live state).
    const isReclaimed = player.readyState >= 1 && (player.currentTime > 0 || !player.paused);
    if (!isReclaimed) {
      const savedVol = readSavedVolume();
      const savedMuted = readSavedMuted();
      if (Math.abs(player.volume - savedVol) > 0.001) player.volume = savedVol;
      if (player.muted !== savedMuted) player.muted = savedMuted;
    }

    const sync = () => {
      const dur = Number.isFinite(player.duration) && player.duration > 0
        ? player.duration
        : (durationHint && Number.isFinite(durationHint) ? durationHint : 0);
      const time = player.currentTime || 0;
      setDuration(dur);
      setCurrentTime(time);
      setBufferedEnd(bufferedEndFor(player, time));
      setMuted(player.muted);
      setVolume(player.volume);
      setSpeed(player.playbackRate || 1);
      setPlaying(!player.paused && !player.ended);
      setEnded(Boolean(player.ended));
      setIsPip(isVideoInPip(player));
    };

    const onPlay = () => { setPlaying(true); setEnded(false); setBuffering(false); };
    const onPause = () => { setPlaying(false); setBuffering(false); };
    const onEnded = () => {
      setPlaying(false);
      setEnded(true);
      setBuffering(false);
      const dur = Number.isFinite(player.duration) && player.duration > 0
        ? player.duration
        : (durationHint && Number.isFinite(durationHint) ? durationHint : 0);
      if (dur > 0) setCurrentTime(dur);
    };
    const onWaiting = () => setBuffering(true);
    const onReady = () => { setBuffering(false); sync(); };
    wasInPipRef.current = isVideoInPip(player);
    const onEnterPip = () => {
      setIsPip(true);
      if (!wasInPipRef.current) {
        wasInPipRef.current = true;
        onPipEnteredRef.current?.();
      }
    };
    const onLeavePip = () => {
      wasInPipRef.current = false;
      setIsPip(false);
    };
    const onWebkitMode = () => {
      const active = player.webkitPresentationMode === "picture-in-picture";
      setIsPip(active);
      if (active && !wasInPipRef.current) {
        wasInPipRef.current = true;
        onPipEnteredRef.current?.();
      } else if (!active) {
        wasInPipRef.current = false;
      }
    };

    sync();
    player.addEventListener("timeupdate", sync);
    player.addEventListener("durationchange", sync);
    player.addEventListener("loadedmetadata", sync);
    player.addEventListener("progress", sync);
    player.addEventListener("volumechange", sync);
    player.addEventListener("ratechange", sync);
    player.addEventListener("play", onPlay);
    player.addEventListener("pause", onPause);
    player.addEventListener("ended", onEnded);
    player.addEventListener("waiting", onWaiting);
    player.addEventListener("playing", onReady);
    player.addEventListener("canplay", onReady);
    player.addEventListener("enterpictureinpicture", onEnterPip);
    player.addEventListener("leavepictureinpicture", onLeavePip);
    player.addEventListener("webkitpresentationmodechanged", onWebkitMode);

    return () => {
      player.removeEventListener("timeupdate", sync);
      player.removeEventListener("durationchange", sync);
      player.removeEventListener("loadedmetadata", sync);
      player.removeEventListener("progress", sync);
      player.removeEventListener("volumechange", sync);
      player.removeEventListener("ratechange", sync);
      player.removeEventListener("play", onPlay);
      player.removeEventListener("pause", onPause);
      player.removeEventListener("ended", onEnded);
      player.removeEventListener("waiting", onWaiting);
      player.removeEventListener("playing", onReady);
      player.removeEventListener("canplay", onReady);
      player.removeEventListener("enterpictureinpicture", onEnterPip);
      player.removeEventListener("leavepictureinpicture", onLeavePip);
      player.removeEventListener("webkitpresentationmodechanged", onWebkitMode);
    };
  }, [videoRef, videoKey, mediaId, waitingForFrame, durationHint]);

  const effectiveDuration = duration > 0 ? duration : 0;
  const activeFraction = scrubFraction !== null
    ? scrubFraction
    : (effectiveDuration > 0 ? clamp(currentTime / effectiveDuration, 0, 1) : 0);
  const bufferedFraction = effectiveDuration > 0 ? clamp(bufferedEnd / effectiveDuration, 0, 1) : 0;
  const displayTime = scrubFraction !== null ? scrubFraction * effectiveDuration : currentTime;

  const fractionForClientX = (clientX: number) => {
    const rect = scrubberRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };

  const applySeek = useCallback((fraction: number) => {
    const player = videoRef.current;
    if (!player || effectiveDuration <= 0) return;
    const target = clamp(fraction * effectiveDuration, 0, effectiveDuration);
    player.currentTime = target;
    setCurrentTime(target);
    if (target < effectiveDuration - 0.15) setEnded(false);
  }, [videoRef, effectiveDuration]);

  const togglePlay = useCallback(() => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    if (player.ended || ended) {
      player.currentTime = 0;
      setCurrentTime(0);
      setEnded(false);
      void player.play().catch(() => {});
      return;
    }
    if (player.paused) void player.play().catch(() => {});
    else player.pause();
  }, [videoRef, onWake, ended]);

  const skipBy = useCallback((delta: number) => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const max = effectiveDuration > 0 ? effectiveDuration : Number.MAX_SAFE_INTEGER;
    const next = clamp((player.currentTime || 0) + delta, 0, max);
    player.currentTime = next;
    setCurrentTime(next);
    if (effectiveDuration <= 0 || next < effectiveDuration - 0.15) setEnded(false);
    flashToast(delta < 0 ? `−${Math.abs(delta)}s` : `+${delta}s`);
  }, [videoRef, onWake, effectiveDuration, flashToast]);

  const toggleMute = useCallback(() => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const nextMuted = !player.muted;
    player.muted = nextMuted;
    if (!nextMuted && player.volume === 0) player.volume = 0.7;
    setMuted(player.muted);
    setVolume(player.volume);
    saveVolumePref(player.volume, player.muted);
    flashToast(nextMuted ? "Muted" : "Unmuted");
  }, [videoRef, onWake, flashToast]);

  const adjustVolume = useCallback((delta: number) => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const baseVol = player.muted ? 0 : player.volume;
    const nextVol = clamp(Math.round((baseVol + delta) * 20) / 20, 0, 1);
    const nextMuted = nextVol === 0;
    player.volume = nextVol;
    player.muted = nextMuted;
    setVolume(nextVol);
    setMuted(nextMuted);
    saveVolumePref(nextVol, nextMuted);
    flashToast(nextMuted ? "Muted" : `Volume ${Math.round(nextVol * 100)}%`);
  }, [videoRef, onWake, flashToast]);

  const selectSpeed = useCallback((rate: number) => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    player.playbackRate = rate;
    setSpeed(rate);
    setSpeedOpen(false);
    flashToast(`${rate}×`);
  }, [videoRef, onWake, flashToast]);

  const togglePip = useCallback(async () => {
    const player = videoRef.current as WebkitVideo | null;
    if (!player || !pipSupported) return;
    onWake();
    if (player.readyState < 1) {
      flashToast("Loading video…");
      return;
    }
    try {
      if (typeof document !== "undefined" && document.pictureInPictureElement === player) {
        await document.exitPictureInPicture();
        setIsPip(false);
      } else if (player.webkitPresentationMode === "picture-in-picture") {
        player.webkitSetPresentationMode?.("inline");
        setIsPip(false);
      } else if (typeof player.requestPictureInPicture === "function" && document.pictureInPictureEnabled) {
        await player.requestPictureInPicture();
        setIsPip(true);
        if (!wasInPipRef.current) {
          wasInPipRef.current = true;
          onPipEnteredRef.current?.();
        }
      } else if (player.webkitSupportsPresentationMode?.("picture-in-picture")) {
        player.webkitSetPresentationMode?.("picture-in-picture");
        setIsPip(true);
        if (!wasInPipRef.current) {
          wasInPipRef.current = true;
          onPipEnteredRef.current?.();
        }
      } else {
        flashToast("Picture in Picture unavailable");
      }
    } catch {
      flashToast("Picture in Picture unavailable");
    }
  }, [videoRef, pipSupported, onWake, flashToast]);

  useImperativeHandle(ref, () => ({
    togglePlay,
    skipBy,
    toggleMute,
    adjustVolume,
    closeSpeedMenu: () => {
      if (!speedOpen) return false;
      setSpeedOpen(false);
      speedTriggerRef.current?.focus();
      return true;
    },
    exitPipIfActive,
  }), [togglePlay, skipBy, toggleMute, adjustVolume, speedOpen, exitPipIfActive]);

  // Media Session integration for OS / Lock Screen / Headphone controls.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      if (typeof MediaMetadata !== "undefined") {
        ms.metadata = new MediaMetadata({
          title: mediaName,
          artist: "Face Hunger",
          artwork: [{ src: `/api/media/${mediaId}/thumbnail` }],
        });
      }
    } catch {
      // Ignore MediaMetadata errors.
    }
    const setHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported MediaSessionAction in this browser.
      }
    };
    setHandler("play", () => togglePlay());
    setHandler("pause", () => {
      const player = videoRef.current;
      if (player && !player.paused) player.pause();
    });
    setHandler("seekbackward", details => skipBy(-(details.seekOffset || 10)));
    setHandler("seekforward", details => skipBy(details.seekOffset || 10));
    setHandler("seekto", details => {
      const player = videoRef.current;
      if (!player || details.seekTime == null || effectiveDuration <= 0) return;
      const target = clamp(details.seekTime, 0, effectiveDuration);
      player.currentTime = target;
      setCurrentTime(target);
    });
    setHandler("previoustrack", hasPrev ? () => onStep(-1) : null);
    setHandler("nexttrack", hasNext ? () => onStep(1) : null);

    return () => {
      // If a PiP video was parked on close, pipSession owns MediaSession handlers now.
      if (getParkedPip()) return;
      setHandler("play", null);
      setHandler("pause", null);
      setHandler("seekbackward", null);
      setHandler("seekforward", null);
      setHandler("seekto", null);
      setHandler("previoustrack", null);
      setHandler("nexttrack", null);
    };
  }, [mediaId, mediaName, hasPrev, hasNext, onStep, togglePlay, skipBy, effectiveDuration, videoRef]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.playbackState = playing ? "playing" : "paused";
      if (effectiveDuration > 0 && Number.isFinite(currentTime) && currentTime <= effectiveDuration) {
        ms.setPositionState({
          duration: effectiveDuration,
          playbackRate: speed || 1,
          position: Math.max(0, currentTime),
        });
      }
    } catch {
      // Ignore invalid position state transitions.
    }
  }, [playing, effectiveDuration, currentTime, speed]);

  const onScrubPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.button !== 0 && event.pointerType === "mouse") return;
    onWake();
    onHoverChange(true);
    activePointerId.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    const frac = fractionForClientX(event.clientX);
    setScrubFraction(frac);
    applySeek(frac);
  };

  const onScrubPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const frac = fractionForClientX(event.clientX);
    if (event.pointerType === "mouse") setHoverFraction(frac);
    if (activePointerId.current === event.pointerId) {
      setScrubFraction(frac);
      applySeek(frac);
    }
  };

  const finishScrub = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (activePointerId.current !== event.pointerId) return;
    const frac = fractionForClientX(event.clientX);
    activePointerId.current = null;
    applySeek(frac);
    setScrubFraction(null);
    onHoverChange(false);
  };

  const onScrubKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const player = videoRef.current;
    if (!player || effectiveDuration <= 0) return;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = clamp(player.currentTime - 5, 0, effectiveDuration);
    else if (event.key === "ArrowRight") next = clamp(player.currentTime + 5, 0, effectiveDuration);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = effectiveDuration;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    onWake();
    player.currentTime = next;
    setCurrentTime(next);
    if (next < effectiveDuration - 0.15) setEnded(false);
  };

  const previewFrac = scrubFraction ?? hoverFraction;
  const volumeIcon = muted || volume === 0 ? "volumeMute" : volume < 0.5 ? "volumeLow" : "volume";
  const volumePercent = `${Math.round((muted ? 0 : volume) * 100)}%`;
  const centerIsSpinner = waitingForFrame || (buffering && playing);
  const centerIsEnded = !centerIsSpinner && ended;
  const showCenterOverlay = !isPip && (waitingForFrame || !playing || buffering);

  return <>
    {isPip && (
      <div
        className="pv-pip-overlay"
        role="region"
        aria-label="Picture in Picture active"
        onTouchStart={event => event.stopPropagation()}
        onTouchEnd={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
      >
        <Icon name="pip" size={28} />
        <p>Playing in Picture-in-Picture</p>
        <button type="button" className="pv-pill pv-pill-primary" onClick={() => void togglePip()}>
          Return to viewer
        </button>
      </div>
    )}

    {showCenterOverlay && (
      <button
        type="button"
        className={`pv-center-play${centerIsSpinner ? " is-buffering" : centerIsEnded ? " is-ended" : " is-play"}`}
        aria-label={centerIsSpinner ? "Loading video" : centerIsEnded ? "Replay video" : "Play video"}
        onTouchStart={event => event.stopPropagation()}
        onTouchEnd={event => event.stopPropagation()}
        onClick={event => {
          event.stopPropagation();
          if (!centerIsSpinner) togglePlay();
        }}
      >
        {centerIsSpinner
          ? <span className="pv-center-spinner" aria-hidden="true" />
          : <Icon name={centerIsEnded ? "replay" : "play"} size={26} />}
      </button>
    )}

    {toastText && (
      <div className="pv-video-toast" role="status" aria-live="polite">
        {toastText}
      </div>
    )}

    <div
      className={`pv-video-dock${visible ? "" : " pv-video-dock-hidden"}${scrubFraction !== null ? " is-scrubbing" : ""}`}
      role="group"
      aria-label="Video controls"
      aria-hidden={!visible}
      inert={!visible}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => {
        if (activePointerId.current === null && !speedOpen) onHoverChange(false);
      }}
      onTouchStart={event => event.stopPropagation()}
      onTouchMove={event => event.stopPropagation()}
      onTouchEnd={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
      <div
        ref={scrubberRef}
        className="pv-scrubber"
        role="slider"
        tabIndex={0}
        aria-label="Seek video"
        aria-valuemin={0}
        aria-valuemax={Math.round(effectiveDuration)}
        aria-valuenow={Math.round(displayTime)}
        aria-valuetext={`${timeLabel(displayTime)} of ${timeLabel(effectiveDuration > 0 ? effectiveDuration : null)}`}
        style={{
          "--pv-progress": `${(activeFraction * 100).toFixed(3)}%`,
          "--pv-buffered": `${(bufferedFraction * 100).toFixed(3)}%`,
        } as CSSProperties}
        onPointerDown={onScrubPointerDown}
        onPointerMove={onScrubPointerMove}
        onPointerUp={finishScrub}
        onPointerCancel={finishScrub}
        onPointerLeave={() => {
          if (activePointerId.current === null) setHoverFraction(null);
        }}
        onKeyDown={onScrubKeyDown}
      >
        {previewFrac !== null && effectiveDuration > 0 && (
          <span
            className="pv-scrub-tip"
            style={{ left: `${(clamp(previewFrac, 0.04, 0.96) * 100).toFixed(2)}%` }}
            aria-hidden="true"
          >
            {timeLabel(previewFrac * effectiveDuration)}
          </span>
        )}
        <div className="pv-scrub-track" aria-hidden="true">
          <div className="pv-scrub-buffer" />
          <div className="pv-scrub-fill" />
          <div className="pv-scrub-thumb" />
        </div>
      </div>

      <div className="pv-vd-row">
        <div className="pv-vd-group">
          <button
            type="button"
            className="pv-vd-btn pv-vd-play"
            onClick={togglePlay}
            aria-label={playing ? "Pause" : ended ? "Replay" : "Play"}
            title={playing ? "Pause (K)" : ended ? "Replay (K)" : "Play (K)"}
          >
            <Icon name={playing ? "pause" : ended ? "replay" : "play"} size={18} />
          </button>
          <button
            type="button"
            className="pv-vd-btn pv-vd-skip"
            onClick={() => skipBy(-10)}
            aria-label="Back 10 seconds"
            title="Back 10s (J)"
          >
            <Icon name="skipBack" size={20} />
            <span className="pv-vd-skip-num" aria-hidden="true">10</span>
          </button>
          <button
            type="button"
            className="pv-vd-btn pv-vd-skip"
            onClick={() => skipBy(10)}
            aria-label="Forward 10 seconds"
            title="Forward 10s (L)"
          >
            <Icon name="skipForward" size={20} />
            <span className="pv-vd-skip-num" aria-hidden="true">10</span>
          </button>
          <span className="pv-vd-time" aria-label="Playback time">
            <strong>{timeLabel(displayTime)}</strong>
            <span>/</span>
            <span>{timeLabel(effectiveDuration > 0 ? effectiveDuration : null)}</span>
          </span>
        </div>

        <div className="pv-vd-group pv-vd-group-end">
          <div className="pv-vd-vol">
            <button
              type="button"
              className="pv-vd-btn"
              onClick={toggleMute}
              aria-label={muted ? "Unmute" : "Mute"}
              aria-pressed={muted}
              title={muted ? "Unmute (M)" : "Mute (M)"}
            >
              <Icon name={volumeIcon} size={18} />
            </button>
            <input
              type="range"
              className="pv-vd-vol-slider"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              style={{ "--pv-vol-pct": volumePercent } as CSSProperties}
              aria-label="Volume"
              onChange={event => {
                const player = videoRef.current;
                if (!player) return;
                const next = Number(event.currentTarget.value);
                player.volume = next;
                player.muted = next === 0;
                setVolume(next);
                setMuted(next === 0);
                saveVolumePref(next, next === 0);
                onWake();
              }}
            />
          </div>

          <div ref={speedAnchorRef} className="pv-speed-anchor">
            <button
              ref={speedTriggerRef}
              type="button"
              className={`pv-vd-speed${speed !== 1 || speedOpen ? " is-active" : ""}`}
              onClick={() => {
                onWake();
                setSpeedOpen(open => !open);
              }}
              aria-label={`Playback speed ${speed}x`}
              aria-haspopup="menu"
              aria-expanded={speedOpen}
              title="Playback speed"
            >
              {speed}×
            </button>
            {speedOpen && (
              <div className="pv-speed-menu" role="menu" aria-label="Playback speed">
                {SPEEDS.map(rate => {
                  const active = Math.abs(speed - rate) < 0.01;
                  return (
                    <button
                      key={rate}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`pv-speed-item${active ? " is-selected" : ""}`}
                      onClick={() => selectSpeed(rate)}
                    >
                      <span>{rate}×</span>
                      {rate === 1 && !active && <span className="pv-speed-note">Normal</span>}
                      {active && <Icon name="check" size={14} />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {pipSupported && (
            <button
              type="button"
              className={`pv-vd-btn pv-vd-pip${isPip ? " is-active" : ""}`}
              onClick={() => void togglePip()}
              aria-label={isPip ? "Exit picture in picture" : "Picture in picture"}
              aria-pressed={isPip}
              title="Picture in Picture"
            >
              <Icon name="pip" size={18} />
            </button>
          )}

          <button
            type="button"
            className={`pv-vd-btn${isFullscreen ? " is-active" : ""}`}
            onClick={() => {
              onWake();
              onToggleFullscreen();
            }}
            aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
            aria-pressed={isFullscreen}
            title={isFullscreen ? "Exit full screen (F)" : "Full screen (F)"}
          >
            <Icon name={isFullscreen ? "compress" : "expand"} size={18} />
          </button>
        </div>
      </div>
    </div>
  </>;
});
