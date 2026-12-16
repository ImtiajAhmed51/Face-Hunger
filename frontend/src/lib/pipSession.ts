export type WebkitVideo = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
  webkitEnterFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

export interface ParkedPipMeta {
  mediaId: number;
  mediaName: string;
  version: number;
}

type PipReturnListener = (meta: ParkedPipMeta) => void;

interface ParkedPipSession extends ParkedPipMeta {
  video: HTMLVideoElement;
  cleanup: () => void;
}

const PARK_CONTAINER_ID = "fh-pip-park";
const SETTLE_LEAVE_MS = 80;
const RECLAIM_TIMEOUT_MS = 3000;
const FOCUS_GRACE_MS = 250;

let parked: ParkedPipSession | null = null;
const returnListeners = new Set<PipReturnListener>();

export function onPipReturnRequest(listener: PipReturnListener): () => void {
  returnListeners.add(listener);
  return () => {
    returnListeners.delete(listener);
  };
}

export function isVideoInPip(el: HTMLVideoElement | null): boolean {
  if (!el) return false;
  const standard = typeof document !== "undefined" && document.pictureInPictureElement === el;
  const webkit = (el as WebkitVideo).webkitPresentationMode === "picture-in-picture";
  return standard || webkit;
}

export async function exitPipOnElement(el: HTMLVideoElement | null): Promise<void> {
  try {
    if (typeof document !== "undefined" && document.pictureInPictureElement) {
      if (!el || document.pictureInPictureElement === el) {
        await document.exitPictureInPicture().catch(() => {});
      }
    }
  } catch {
    // Ignore Picture-in-Picture exit error.
  }
  const webkitEl = el as WebkitVideo | null;
  if (webkitEl?.webkitPresentationMode === "picture-in-picture") {
    try {
      webkitEl.webkitSetPresentationMode?.("inline");
    } catch {
      // Ignore Safari presentation mode exit error.
    }
  }
}

export function atomicMove(parent: HTMLElement, child: HTMLElement): void {
  const host = parent as HTMLElement & { moveBefore?: (node: Node, ref: Node | null) => void };
  if (typeof host.moveBefore === "function") {
    try {
      host.moveBefore(child, null);
      return;
    } catch {
      // Fall back to appendChild if moveBefore rejects across shadow/inert states.
    }
  }
  parent.appendChild(child);
}

function getParkContainer(): HTMLElement {
  let container = document.getElementById(PARK_CONTAINER_ID);
  if (!container) {
    container = document.createElement("div");
    container.id = PARK_CONTAINER_ID;
    container.setAttribute("aria-hidden", "true");
    container.style.cssText =
      "position:fixed;width:1px;height:1px;bottom:0;right:0;opacity:0;pointer-events:none;overflow:hidden;z-index:-1;";
    document.body.appendChild(container);
  }
  return container;
}

function clearParkedMediaSession(): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  const actions: MediaSessionAction[] = ["play", "pause", "seekbackward", "seekforward", "seekto"];
  for (const action of actions) {
    try {
      ms.setActionHandler(action, null);
    } catch {
      // Ignore unsupported MediaSessionAction.
    }
  }
}

function disposeVideoElement(video: HTMLVideoElement): void {
  video.pause();
  video.removeAttribute("src");
  video.load();
  video.remove();
}

export function getParkedPip(): ParkedPipMeta | null {
  if (!parked) return null;
  return {
    mediaId: parked.mediaId,
    mediaName: parked.mediaName,
    version: parked.version,
  };
}

export function parkPipVideo(video: HTMLVideoElement, meta: ParkedPipMeta): void {
  if (parked && parked.video !== video) {
    const previous = parked;
    parked = null;
    previous.cleanup();
    void exitPipOnElement(previous.video);
    disposeVideoElement(previous.video);
  } else if (parked && parked.video === video) {
    parked.cleanup();
    parked = null;
  }

  const container = getParkContainer();
  atomicMove(container, video);

  let lastFocusAt = 0;
  let lastPausedAt = 0;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let disposeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const markFocus = () => {
    lastFocusAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  };
  const markPaused = () => {
    lastPausedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  };
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      markFocus();
    }
  };

  const detachListeners = () => {
    video.removeEventListener("leavepictureinpicture", onLeaveWhileParked);
    video.removeEventListener("webkitpresentationmodechanged", onLeaveWhileParked);
    video.removeEventListener("pause", markPaused);
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", markFocus);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const cleanup = () => {
    if (leaveTimer !== undefined) {
      clearTimeout(leaveTimer);
      leaveTimer = undefined;
    }
    if (disposeFallbackTimer !== undefined) {
      clearTimeout(disposeFallbackTimer);
      disposeFallbackTimer = undefined;
    }
    detachListeners();
  };

  const onLeaveWhileParked = () => {
    if (isVideoInPip(video)) return;
    if (parked?.video !== video) return;

    if (leaveTimer !== undefined) clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => {
      leaveTimer = undefined;
      if (parked?.video !== video || isVideoInPip(video)) return;

      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const regainedFocus = now - lastFocusAt < FOCUS_GRACE_MS;
      const pausedDuringClose = video.paused && now - lastPausedAt < FOCUS_GRACE_MS;
      const shouldReturnToViewer = returnListeners.size > 0 && (!video.paused || (regainedFocus && !pausedDuringClose));

      if (shouldReturnToViewer) {
        // Prevent duplicate leave events while keeping `parked` ready for immediate reclaim.
        detachListeners();
        disposeFallbackTimer = setTimeout(() => {
          disposeFallbackTimer = undefined;
          if (parked?.video === video) {
            const stale = parked;
            parked = null;
            stale.cleanup();
            disposeVideoElement(video);
            clearParkedMediaSession();
          }
        }, RECLAIM_TIMEOUT_MS);

        const payload: ParkedPipMeta = {
          mediaId: meta.mediaId,
          mediaName: meta.mediaName,
          version: meta.version,
        };
        for (const listener of [...returnListeners]) {
          listener(payload);
        }
      } else {
        const session = parked;
        parked = null;
        session.cleanup();
        disposeVideoElement(video);
        clearParkedMediaSession();
      }
    }, SETTLE_LEAVE_MS);
  };

  video.addEventListener("leavepictureinpicture", onLeaveWhileParked);
  video.addEventListener("webkitpresentationmodechanged", onLeaveWhileParked);
  video.addEventListener("pause", markPaused);
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", markFocus);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  // Keep OS / PiP window playback controls active while the viewer is closed.
  if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
    const ms = navigator.mediaSession;
    try {
      if (typeof MediaMetadata !== "undefined") {
        ms.metadata = new MediaMetadata({
          title: meta.mediaName,
          artist: "Face Hunger",
          artwork: [{ src: `/api/media/${meta.mediaId}/thumbnail` }],
        });
      }
    } catch {
      // Ignore MediaMetadata failure.
    }
    const setHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported MediaSessionAction in this browser.
      }
    };
    setHandler("play", () => {
      if (video.ended) video.currentTime = 0;
      void video.play().catch(() => {});
    });
    setHandler("pause", () => {
      if (!video.paused) video.pause();
    });
    setHandler("seekbackward", details => {
      const next = Math.max(0, (video.currentTime || 0) - (details.seekOffset || 10));
      video.currentTime = next;
    });
    setHandler("seekforward", details => {
      const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.MAX_SAFE_INTEGER;
      video.currentTime = Math.min(max, (video.currentTime || 0) + (details.seekOffset || 10));
    });
    setHandler("seekto", details => {
      if (details.seekTime == null) return;
      const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.MAX_SAFE_INTEGER;
      video.currentTime = Math.max(0, Math.min(max, details.seekTime));
    });
  }

  parked = {
    ...meta,
    video,
    cleanup,
  };
}

export function reclaimParkedPip(mediaId: number, _version?: number): HTMLVideoElement | null {
  if (!parked || parked.mediaId !== mediaId) return null;
  const session = parked;
  parked = null;
  session.cleanup();
  void exitPipOnElement(session.video);
  return session.video;
}

export async function stopParkedPip(): Promise<void> {
  const session = parked;
  parked = null;
  if (session) {
    session.cleanup();
    await exitPipOnElement(session.video);
    disposeVideoElement(session.video);
    clearParkedMediaSession();
    return;
  }
  if (typeof document !== "undefined" && document.pictureInPictureElement) {
    await document.exitPictureInPicture().catch(() => {});
  }
}
