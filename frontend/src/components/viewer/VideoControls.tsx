import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { timeLabel } from "../../api";
import { Icon } from "../Icon";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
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

export function VideoControls({
  videoRef,
  mediaId,
  durationHint,
  visible,
  waitingForFrame,
  onWake,
  onHoverChange,
  onToggleFullscreen,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  mediaId: number;
  durationHint: number | null;
  visible: boolean;
  waitingForFrame: boolean;
  onWake: () => void;
  onHoverChange: (over: boolean) => void;
  onToggleFullscreen: () => void;
}) {
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number>(durationHint && Number.isFinite(durationHint) ? durationHint : 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(document.fullscreenElement));
  const [isPip, setIsPip] = useState(false);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);

  const scrubberRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef(0);
  const activePointerId = useRef<number | null>(null);
  const pipSupported = typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled);

  const flashToast = useCallback((label: string) => {
    setToastText(label);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(null), 900);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  useEffect(() => {
    setPlaying(false);
    setBuffering(false);
    setCurrentTime(0);
    setDuration(durationHint && Number.isFinite(durationHint) ? durationHint : 0);
    setBufferedEnd(0);
    setScrubFraction(null);
    setHoverFraction(null);
    setToastText(null);
  }, [mediaId, durationHint]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  useEffect(() => {
    const player = videoRef.current;
    if (!player) return;

    const sync = () => {
      const dur = Number.isFinite(player.duration) && player.duration > 0
        ? player.duration
        : (durationHint && Number.isFinite(durationHint) ? durationHint : 0);
      setDuration(dur);
      setCurrentTime(player.currentTime || 0);
      setBufferedEnd(bufferedEndFor(player, player.currentTime || 0));
      setMuted(player.muted);
      setVolume(player.volume);
      setSpeed(player.playbackRate || 1);
      setPlaying(!player.paused && !player.ended);
    };

    const onPlay = () => { setPlaying(true); setBuffering(false); };
    const onPause = () => { setPlaying(false); setBuffering(false); };
    const onEnded = () => { setPlaying(false); setBuffering(false); };
    const onWaiting = () => setBuffering(true);
    const onReady = () => { setBuffering(false); sync(); };
    const onEnterPip = () => setIsPip(true);
    const onLeavePip = () => setIsPip(false);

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
    };
  }, [videoRef, mediaId, waitingForFrame, durationHint]);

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

  const applySeek = (fraction: number) => {
    const player = videoRef.current;
    if (!player || effectiveDuration <= 0) return;
    const target = clamp(fraction * effectiveDuration, 0, effectiveDuration);
    player.currentTime = target;
    setCurrentTime(target);
  };

  const togglePlay = () => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    if (player.paused || player.ended) void player.play().catch(() => {});
    else player.pause();
  };

  const skipBy = (delta: number) => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const max = effectiveDuration > 0 ? effectiveDuration : Number.MAX_SAFE_INTEGER;
    const next = clamp((player.currentTime || 0) + delta, 0, max);
    player.currentTime = next;
    setCurrentTime(next);
    flashToast(delta < 0 ? `−${Math.abs(delta)}s` : `+${delta}s`);
  };

  const toggleMute = () => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const nextMuted = !player.muted;
    player.muted = nextMuted;
    if (!nextMuted && player.volume === 0) player.volume = 0.7;
    flashToast(nextMuted ? "Muted" : "Unmuted");
  };

  const cycleSpeed = () => {
    const player = videoRef.current;
    if (!player) return;
    onWake();
    const idx = SPEEDS.findIndex(rate => Math.abs(rate - speed) < 0.01);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    player.playbackRate = next;
    setSpeed(next);
    flashToast(`${next}×`);
  };

  const togglePip = async () => {
    const player = videoRef.current;
    if (!player || !pipSupported) return;
    onWake();
    try {
      if (document.pictureInPictureElement === player) await document.exitPictureInPicture();
      else await player.requestPictureInPicture();
    } catch {
      // Picture-in-Picture requires user-gesture support in some browsers.
    }
  };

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
  };

  const previewFrac = scrubFraction ?? hoverFraction;
  const volumeIcon = muted || volume === 0 ? "volumeMute" : volume < 0.5 ? "volumeLow" : "volume";

  return <>
    {!waitingForFrame && (!playing || buffering) && (
      <button
        type="button"
        className={`pv-center-play${buffering && playing ? " is-buffering" : ""}`}
        aria-label={buffering && playing ? "Buffering video" : "Play video"}
        onTouchStart={event => event.stopPropagation()}
        onTouchEnd={event => event.stopPropagation()}
        onClick={event => {
          event.stopPropagation();
          togglePlay();
        }}
      >
        {buffering && playing ? <span className="pv-center-spinner" aria-hidden="true" /> : <Icon name="play" size={26} />}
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
        if (activePointerId.current === null) onHoverChange(false);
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
            aria-label={playing ? "Pause" : "Play"}
            title={playing ? "Pause (K)" : "Play (K)"}
          >
            <Icon name={playing ? "pause" : "play"} size={18} />
          </button>
          <button
            type="button"
            className="pv-vd-btn pv-vd-skip"
            onClick={() => skipBy(-10)}
            aria-label="Back 10 seconds"
            title="Back 10s (J)"
          >
            <Icon name="skipBack" size={18} />
          </button>
          <button
            type="button"
            className="pv-vd-btn pv-vd-skip"
            onClick={() => skipBy(10)}
            aria-label="Forward 10 seconds"
            title="Forward 10s (L)"
          >
            <Icon name="skipForward" size={18} />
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
              aria-label="Volume"
              onChange={event => {
                const player = videoRef.current;
                if (!player) return;
                const next = Number(event.currentTarget.value);
                player.volume = next;
                player.muted = next === 0;
                onWake();
              }}
            />
          </div>

          <button
            type="button"
            className="pv-vd-speed"
            onClick={cycleSpeed}
            aria-label={`Playback speed ${speed}x`}
            title="Playback speed"
          >
            {speed}×
          </button>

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
}
