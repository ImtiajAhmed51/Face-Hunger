import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { number, request, timeLabel } from "../api";
import { useResource } from "../hooks";
import { useT } from "../i18n";
import { useViewer } from "../contexts/ViewerContext";
import { Icon } from "./Icon";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "./ui";
import { faceThumb } from "../lib/faceThumb";

interface Moment { keyframe_id: number; media_id: number; name: string; t: number; similarity: number }

/** Scenes in videos matching a text query (SigLIP 2 over keyframes); click to play from there. */
export function MomentResults({ text, people }: { text: string; people?: number[] }) {
  const t = useT();
  const viewer = useViewer();
  const query = useQuery({
    queryKey: ["moments", text, people ?? []],
    queryFn: ({ signal }) => request<{ items: Moment[]; warning: string | null }>("/search/moments",
      { method: "POST", body: { text, people: people ?? [], limit: 24 }, signal }),
    enabled: text.trim().length > 0,
  });
  const items = query.data?.items ?? [];
  const warning = query.data?.warning;
  if (query.error) return <ErrorNotice error={query.error instanceof Error ? query.error.message : String(query.error)} retry={() => void query.refetch()} />;
  if (!items.length && !warning) return null;
  return (
    <section className="collection" aria-labelledby="moments-heading">
      <div className="section-heading"><div><h2 id="moments-heading">{t("video.moments")}</h2><p>{t("video.momentsHelp")}</p></div></div>
      {warning && <p className="muted small-text" role="status">{warning}</p>}
      <div className="moment-grid">
        {items.map((m) => (
          <Button key={m.keyframe_id} className="moment-card" onClick={() => viewer.openIds(null, m.media_id, { timestamp: m.t })}
            aria-label={`${m.name}, ${t("video.seek", { time: timeLabel(m.t) })}`} title={m.name}>
            {/* The scene first; the moment's time sits on the picture, the file name below on one line. */}
            <span className="moment-frame">
              <img src={`/api/keyframes/${m.keyframe_id}/image?media=${m.media_id}`} alt="" loading="lazy" decoding="async" />
              <span className="moment-time"><Icon name="play" size={11} />{timeLabel(m.t)}</span>
            </span>
            <span className="moment-name">{m.name}</span>
          </Button>
        ))}
      </div>
    </section>
  );
}

interface PersonMoment { media_id: number; name: string; best_face_id: number; segments: { start: number; end: number }[] }

const FIRST_VIDEOS = 12;
const FIRST_TIMES = 6;

/** Every video a person appears in, with timestamp chips that open the player at that moment.
 *  Compact: a card grid, the first few times per video (expand for the rest), the first dozen videos. */
export function PersonVideoMoments({ personId }: { personId: number }) {
  const t = useT();
  const data = useResource<{ items: PersonMoment[] }>(`/people/${personId}/moments`);
  const viewer = useViewer();
  const [allVideos, setAllVideos] = useState(false);
  const [openTimes, setOpenTimes] = useState<ReadonlySet<number>>(() => new Set());
  const items = data.data?.items ?? [];
  if (data.error) return <ErrorNotice error={data.error} retry={data.reload} />;
  if (data.loading && !data.data) return <GallerySkeleton label={t("common.loading")} />;
  if (!items.length) return <Empty icon="video" title={t("video.noAppearances")} description={t("video.noAppearancesHelp")} />;
  const shown = allVideos ? items : items.slice(0, FIRST_VIDEOS);
  const toggleTimes = (id: number) => setOpenTimes((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <section className="person-moments-section" aria-labelledby={`pm-${personId}`}>
      <div className="person-moments-head">
        <h2 id={`pm-${personId}`}>{t("video.personMoments")}</h2>
        <span>{t("video.personMomentsCount", { count: number(items.length) })}</span>
      </div>
      <ul className="person-moments">
        {shown.map((m) => {
          const open = openTimes.has(m.media_id);
          const times = open ? m.segments : m.segments.slice(0, FIRST_TIMES);
          const hidden = m.segments.length - times.length;
          return (
            <li key={m.media_id}>
              <Thumbnail src={faceThumb(m.best_face_id)} alt="" icon="video" />
              <div className="person-moment-body">
                <strong title={m.name}>{m.name}</strong>
                <div className="video-chips">
                  {times.map((s) => (
                    <Button key={s.start} className="badge" onClick={() => viewer.openIds(null, m.media_id, { timestamp: s.start })}
                      title={`${timeLabel(s.start)}–${timeLabel(s.end)}`}
                      aria-label={t("video.seek", { time: timeLabel(s.start) })}>{timeLabel(s.start)}</Button>
                  ))}
                  {hidden > 0 && (
                    <Button className="badge more" aria-expanded={false} onClick={() => toggleTimes(m.media_id)}
                      aria-label={t("video.moreTimesLabel", { count: hidden })}>{t("video.moreTimes", { count: hidden })}</Button>
                  )}
                  {open && m.segments.length > FIRST_TIMES && (
                    <Button className="badge more" aria-expanded={true} onClick={() => toggleTimes(m.media_id)}>{t("video.fewerTimes")}</Button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {items.length > FIRST_VIDEOS && (
        <Button className="person-moments-toggle" onClick={() => setAllVideos((v) => !v)} aria-expanded={allVideos}>
          {allVideos ? t("video.showFewerVideos") : t("video.showAllVideos", { count: number(items.length) })}
        </Button>
      )}
    </section>
  );
}
