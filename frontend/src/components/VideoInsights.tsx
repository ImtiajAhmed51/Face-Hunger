import { Button } from "@/components/primitives/button";
import { useEffect, useState, type RefObject } from "react";
import { timeLabel } from "../api";
import { useResource } from "../hooks";
import { useT } from "../i18n";
import { Thumbnail } from "./ui";
import { faceThumb } from "../lib/faceThumb";

interface Segment { start: number; end: number }
export interface VideoDetail {
  media_id: number;
  tracks: { track_id: number | null; person_id: number | null; display_name: string | null; start: number; end: number; best_face_id: number }[];
  people: { person_id: number; display_name: string; best_face_id: number; segments: Segment[] }[];
  keyframes: { id: number; t: number }[];
  analyzed: boolean;
}

/** Person lanes over the timeline (face markers), timestamp chips. */
export function VideoInsights({ mediaId, duration, video, onSeek, aspect = null }: {
  mediaId: number; duration: number | null; video: RefObject<HTMLVideoElement | null>; onSeek: (t: number) => void;
  /** The video's width / height, so scene stills keep its shape. */
  aspect?: number | null;
}) {
  const t = useT();
  const detail = useResource<VideoDetail>(`/media/${mediaId}/video`);
  // Videos not analysed yet have no scene keyframes: show the storyboard (evenly spaced frames,
  // made once on the server and cached) so every video has scenes.
  const needStoryboard = !!detail.data && !detail.data.keyframes.length;
  const storyboard = useResource<{ frames: { i: number; t: number }[] }>(needStoryboard ? `/media/${mediaId}/storyboard` : null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    // Media events do not bubble, but they can be captured at the document; this keeps working
    // when the viewer re-creates its <video> element (e.g. after a conversion).
    const update = (event: Event) => {
      if (event.target === video.current) setNow((event.target as HTMLVideoElement).currentTime);
    };
    document.addEventListener("timeupdate", update, true);
    document.addEventListener("seeked", update, true);
    return () => {
      document.removeEventListener("timeupdate", update, true);
      document.removeEventListener("seeked", update, true);
    };
  }, [video]);
  const data = detail.data;
  const scenes = !data ? [] : data.keyframes.length
    ? data.keyframes.map((k) => ({ key: `k${k.id}`, t: k.t, url: `/api/keyframes/${k.id}/image?media=${mediaId}` }))
    : (storyboard.data?.frames ?? []).map((f) => ({ key: `s${f.i}`, t: f.t, url: `/api/media/${mediaId}/storyboard/${f.i}?t=${f.t}` }));
  if (!data || (!data.people.length && !scenes.length && !storyboard.loading)) return null;
  const total = Math.max(duration ?? 0, ...scenes.map((k) => k.t), ...data.people.flatMap((p) => p.segments.map((s) => s.end)), 1);
  const shape = aspect && Number.isFinite(aspect) && aspect > 0 ? Math.min(3, Math.max(0.4, aspect)) : 16 / 9;
  const pct = (v: number) => `${Math.min(100, (v / total) * 100)}%`;
  return (
    <section className="metadata-section video-insights" aria-labelledby={`video-insights-${mediaId}`}>
      <h3 id={`video-insights-${mediaId}`}>{t("video.whoAndWhen")}</h3>
      {data.people.map((person) => (
        <div key={person.person_id} className="video-lane">
          <div className="video-lane-head">
            <Thumbnail src={faceThumb(person.best_face_id)} alt="" icon="people" />
            <strong>{person.display_name}</strong>

          </div>
          <div className="video-track" role="group" aria-label={t("video.lane", { name: person.display_name })}>
            {person.segments.map((s) => (
              <Button key={s.start} className="video-segment" style={{ left: pct(s.start), width: `max(6px, ${pct(s.end - s.start)})` }}
                onClick={() => onSeek(s.start)} aria-label={t("video.seek", { time: timeLabel(s.start) })} title={`${timeLabel(s.start)} – ${timeLabel(s.end)}`} />
            ))}
            <span className="video-playhead" style={{ left: pct(now) }} aria-hidden="true" />
          </div>
          <div className="video-chips">
            {person.segments.map((s) => (
              <Button key={s.start} className="badge" onClick={() => onSeek(s.start)}
                aria-label={t("video.seekPerson", { name: person.display_name, time: timeLabel(s.start) })}>
                {timeLabel(s.start)}
              </Button>
            ))}
          </div>
        </div>
      ))}
      {(scenes.length > 0 || storyboard.loading) && (
        <>
          <h4 className="field-label">{t("video.scenes")}</h4>
          {!scenes.length && <p className="video-scenes-loading" aria-live="polite">…</p>}
          <div className={`video-keyframes${shape < 1 ? " is-portrait" : ""}`} style={{ ["--scene-aspect" as string]: String(shape) }}>
            {scenes.map((k, index) => {
              // The scene playing now: the last one that started at or before the playhead.
              const current = now > 0 && now >= k.t && (index === scenes.length - 1 || now < scenes[index + 1].t);
              return (
                <Button key={k.key} onClick={() => onSeek(k.t)} aria-label={t("video.seek", { time: timeLabel(k.t) })}
                  aria-current={current ? "true" : undefined} className={current ? "current" : ""}>
                  <img src={k.url} alt="" loading="lazy" />
                  <span>{timeLabel(k.t)}</span>
                </Button>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
