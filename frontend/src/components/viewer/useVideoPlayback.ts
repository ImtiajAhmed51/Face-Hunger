import { useEffect, useRef, useState } from "react";
import { mutate } from "../../api";
import { useMounted } from "../../hooks";
import type { Media } from "../../types";

interface StatusResponse {
  status?: string;
  progress?: number;
  stage?: string;
  ready?: boolean;
  error?: string | null;
  indeterminate?: boolean;
  needs_conversion?: boolean;
  has_playback_copy?: boolean;
}

/**
 * Browser playback of one video: checks (never starts) conversion, follows a conversion the user
 * started, and knows whether a converted playback copy exists. The original file is never changed.
 *
 * - ``ready``: the <video> may be shown (``src`` uses ``version`` to bust the cache after converting).
 * - ``needsConvert`` + ``failed``: the browser could not play it; offer "Convert for browser".
 * - ``converting``: show progress (``stage``, ``progress``, ``indeterminate``).
 */
export function useVideoPlayback(media: Media | null) {
  const mounted = useMounted();
  const lock = useRef(false);
  const [started, setStarted] = useState(false);
  const [converting, setConverting] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState("Preparing video…");
  const [indeterminate, setIndeterminate] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [version, setVersion] = useState(0);
  const [needsConvert, setNeedsConvert] = useState(false);
  const [failed, setFailed] = useState(false);      // the <video> element reported an error
  const [hasCopy, setHasCopy] = useState(false);
  const id = media?.id;

  // A new item starts from a clean slate.
  useEffect(() => {
    setStarted(false); setConverting(false); setProgress(0); setStage("Preparing video…"); setIndeterminate(true);
    setError(null); setReady(false); setVersion(0); setNeedsConvert(false); setFailed(false); setHasCopy(false);
  }, [id]);

  // Status check only: conversion is never started automatically.
  useEffect(() => {
    if (!media || media.kind !== "video" || media.missing) return;
    let cancelled = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = (data: StatusResponse) => {
      setHasCopy(Boolean(data.has_playback_copy));
      const status = data.status || "";
      if (status === "completed" || status === "ready" || data.ready) {
        setConverting(false); setStarted(false); setNeedsConvert(false); setProgress(100); setStage("Video ready");
        setIndeterminate(false); setError(null); setFailed(false); setReady(true); setVersion(1);
        return "done";
      }
      if (status === "failed") {
        setConverting(false); setStarted(false);
        setError(data.error || "Unable to convert this video. The original file has been preserved.");
        setReady(false); setNeedsConvert(Boolean(data.needs_conversion));
        return "done";
      }
      // Only a running job (or one the user just started) shows progress; idle/pending must not.
      if (["analyzing", "converting", "verifying", "replacing"].includes(status) || started) {
        setConverting(true); setReady(false); setNeedsConvert(false); setStage(data.stage || "Preparing video…");
        if (typeof data.progress === "number") setProgress(Math.max(0, Math.min(100, data.progress)));
        setIndeterminate(Boolean(data.indeterminate) || !(typeof data.progress === "number" && data.progress > 0));
        return "continue";
      }
      // Idle: play the original; conversion stays an explicit choice.
      setConverting(false); setNeedsConvert(Boolean(data.needs_conversion)); setReady(true);
      return "done";
    };
    const poll = async () => {
      if (cancelled) return;
      if (document.hidden) { timer = setTimeout(poll, 2000); return; }
      try {
        const response = await fetch(`/api/media/${media.id}/conversion-status`, { signal: controller.signal });
        if (!response.ok) {
          if (!cancelled) { if (started) timer = setTimeout(poll, 3000); else { setReady(true); setConverting(false); } }
          return;
        }
        const data = await response.json();
        if (!cancelled && apply(data) === "continue") timer = setTimeout(poll, 1000);
      } catch {
        if (!cancelled) { if (started) timer = setTimeout(poll, 3000); else { setReady(true); setConverting(false); } }
      }
    };
    setError(null);
    void poll();
    return () => { cancelled = true; controller.abort(); if (timer) clearTimeout(timer); };
  }, [media?.id, media?.kind, media?.missing, started]);   // eslint-disable-line react-hooks/exhaustive-deps

  /** Start a conversion (only ever from an explicit user action). */
  const convert = async () => {
    if (!media || lock.current || converting) return;
    lock.current = true;
    setConverting(true); setStarted(true); setNeedsConvert(false); setError(null); setReady(false);
    setStage("Starting conversion…"); setIndeterminate(true);
    try {
      await mutate(`/media/${media.id}/convert${failed ? "?force=true" : ""}`, {});
    } catch (problem) {
      if (!mounted.current) return;
      setStarted(false); setConverting(false); setNeedsConvert(true);
      setError(problem instanceof Error ? problem.message : "Could not start conversion");
      setReady(true);
      throw problem;
    } finally {
      lock.current = false;
    }
  };

  /** Delete the generated MP4 (the original is untouched); the video then needs converting again. */
  const removeCopy = async () => {
    if (!media) return;
    await mutate(`/media/${media.id}/playback-copy`, undefined, "DELETE");
    setHasCopy(false); setError(null); setNeedsConvert(true); setFailed(true); setReady(false); setVersion(v => v + 1);
  };

  return {
    ready, converting, progress, stage, indeterminate, error, needsConvert, failed, hasCopy, version,
    convert, removeCopy,
    /** Wire to <video onError>. */
    onVideoError: () => { if (!converting) { setNeedsConvert(true); setFailed(true); } },
    /** Wire to <video onLoadedMetadata>. */
    onVideoLoaded: () => { setConverting(false); setFailed(false); setReady(true); },
  };
}
