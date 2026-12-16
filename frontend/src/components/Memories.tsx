import { Button } from "@/components/primitives/button";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { mutate, number, queryString } from "../api";
import { useAction } from "../context";
import { refreshData, useResource } from "../hooks";
import { useT } from "../i18n";
import { useViewer } from "../contexts/ViewerContext";
import { Icon } from "./Icon";
import { Dialog, Empty, ErrorNotice, GallerySkeleton, Loading, Thumbnail } from "./ui";

interface Section {
  kind: "on_this_day" | "event" | "this_week" | "together";
  title: string;
  year: number;
  total: number;
  media_ids: number[];
  event_id?: number;
}

function sectionSubtitle(s: Section, t: ReturnType<typeof useT>) {
  if (s.kind === "on_this_day") {
    const ago = new Date().getFullYear() - s.year;
    return ago === 1 ? t("memories.yearAgo") : t("memories.yearsAgo", { count: number(ago) });
  }
  return s.title;
}

function StoryModal({ section, onClose, onOpenViewer }: {
  section: Section;
  onClose: () => void;
  onOpenViewer: (id: number) => void;
}) {
  const t = useT();
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const ids = section.media_ids;
  const currentId = ids[idx] ?? ids[0];

  useEffect(() => {
    if (paused || ids.length === 0) return;
    const timer = window.setTimeout(() => {
      if (idx < ids.length - 1) setIdx(idx + 1);
      else onClose();
    }, 4200);
    return () => window.clearTimeout(timer);
  }, [idx, paused, ids.length, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") { e.preventDefault(); setIdx((i) => Math.min(ids.length - 1, i + 1)); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
      else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); setPaused((p) => !p); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ids.length, onClose]);

  if (!currentId) return null;
  const nextId = ids[idx + 1];

  return (
    <Dialog open onClose={onClose} title={section.title}>
      {nextId && <img src={`/api/media/${nextId}/preview`} alt="" hidden />}
      <div className="dialog-body">
        <button type="button" className="story-frame" aria-label={`${section.title}: ${t("memories.next")}`}
          onClick={event => {
            const box = event.currentTarget.getBoundingClientRect();
            if (event.detail > 0 && event.clientX - box.left < box.width * 0.35) setIdx(i => Math.max(0, i - 1));
            else if (idx < ids.length - 1) setIdx(idx + 1);
            else onClose();
          }}>
          <img src={`/api/media/${currentId}/preview`} alt={section.title} />
        </button>
        <div className="inline-actions">
          <progress max={ids.length} value={idx + 1} aria-label={section.title} />
          <span className="muted small-text">{idx + 1} / {ids.length}</span>
        </div>
      </div>
      <div className="dialog-footer">
        <Button className="icon-button" disabled={!idx} aria-label={t("memories.previous")} onClick={() => setIdx(i => i - 1)}>
          <Icon name="chevronLeft" size={18} />
        </Button>
        <Button className="button small" aria-pressed={paused} onClick={() => setPaused(p => !p)}>
          <Icon name={paused ? "play" : "pause"} size={16} />{paused ? t("lib.resume") : t("lib.pause")}
        </Button>
        <Button className="icon-button" disabled={idx === ids.length - 1} aria-label={t("memories.next")} onClick={() => setIdx(i => i + 1)}>
          <Icon name="chevronRight" size={18} />
        </Button>
        <Button className="button small" onClick={() => { onClose(); onOpenViewer(currentId); }}>
          <Icon name="expand" size={16} />{t("memories.inspect")}
        </Button>
      </div>
    </Dialog>
  );
}

/** "On this day", this-week flashbacks, events, and Together smart memories with Story Slideshow. */
export function Memories() {
  const t = useT();
  const data = useResource<{ sections: Section[] }>("/memories");
  const viewer = useViewer();
  const [story, setStory] = useState<Section | null>(null);
  const sections = data.data?.sections ?? [];
  const closeStory = useCallback(() => setStory(null), []);
  if (!data.data && data.loading) return <GallerySkeleton label={t("memories.title")} />;
  if (data.error) return <ErrorNotice error={data.error} retry={data.reload} />;
  if (!sections.length) return <Empty title={t("memories.empty")} description={t("memories.emptyHint")} />;
  return (
    <section className="overview-section memories-section" aria-labelledby="memories-heading">
      <header className="overview-section-head">
        <div>
          <h2 id="memories-heading">{t("memories.title")}</h2>
        </div>
      </header>
      <div className="memories-strip">
        {sections.filter((s) => s.media_ids.length > 0).map((s) => {
          const heading = sectionSubtitle(s, t);
          const kind = s.kind === "together" ? t("memories.together") : s.kind === "event" ? t("memories.event") : s.year;
          return (
            <article className="memory-card" key={`${s.kind}-${s.event_id ?? s.title}-${s.year}`}>
              <button
                type="button"
                className="memory-poster-btn"
                aria-label={t("memories.playLabel", { title: heading })}
                onClick={() => setStory(s)}
              >
                <span className="memory-poster-media">
                  <Thumbnail src={`/api/media/${s.media_ids[0]}/thumbnail?size=480`} alt="" />
                </span>
                <span className="memory-poster-scrim" aria-hidden="true" />
                <span className="memory-poster-top">
                  <span className="memory-poster-pill">{kind}</span>
                  <span className="memory-poster-play" aria-hidden="true">
                    <Icon name="play" size={12} />
                  </span>
                </span>
                <span className="memory-poster-caption">
                  <strong>{heading}</strong>
                  <small>{t("memories.playStory", { count: number(s.total) })}</small>
                </span>
              </button>
              {s.event_id && (
                <Link className="memory-event-pill" to={`/events/${s.event_id}`}>
                  {t("memories.event")}
                  <Icon name="chevronRight" size={13} />
                </Link>
              )}
            </article>
          );
        })}
      </div>
      {story && (
        <StoryModal
          section={story}
          onClose={closeStory}
          onOpenViewer={(id) => viewer.openIds(story.media_ids, id)}
        />
      )}
    </section>
  );
}

interface PreviewPerson { id: number; role: "from" | "into" | "person" | "to" | "now"; name: string | null; face_id: number | null; exists: boolean }
interface AuditPreview { faces: number[]; face_total: number; people: PreviewPerson[]; media: number[]; media_total: number }
interface AuditEntry { id: number; at: string; action: string; summary: string; item_count: number; undone_at: string | null; undoable: boolean; preview?: AuditPreview | null }

const ROLE: Record<PreviewPerson["role"], "activity.from" | "activity.into" | "activity.now" | ""> = { from: "activity.from", into: "activity.into", person: "", to: "", now: "activity.now" };

function ActivityPreview({ preview, action }: { preview: AuditPreview; action: string }) {
  const t = useT();
  const viewer = useViewer();
  const tone = /: no$/.test(action) ? " is-no" : /: yes$/.test(action) ? " is-yes" : "";
  return (
    <div className={`activity-preview${tone}`}>
      {preview.faces.length > 0 && (
        <div className="activity-faces">
          {preview.faces.map(id => <Thumbnail key={id} src={`/api/faces/${id}/thumbnail`} alt="" className="activity-face" />)}
          {preview.face_total > preview.faces.length && (
            <span className="activity-more">+{number(preview.face_total - preview.faces.length)}</span>
          )}
        </div>
      )}
      {preview.media.length > 0 && (
        <div className="activity-faces">
          {preview.media.map(id => (
            <Button key={id} className="activity-media" onClick={() => viewer.openIds(preview.media, id)} aria-label={t("activity.openMedia")}>
              <Thumbnail src={`/api/media/${id}/thumbnail`} alt="" />
            </Button>
          ))}
          {preview.media_total > preview.media.length && (
            <span className="activity-more">+{number(preview.media_total - preview.media.length)}</span>
          )}
        </div>
      )}
      {preview.people.length > 0 && (
        <div className="activity-people">
          {preview.people.map(person => {
            const body = <>
              {person.face_id ? <Thumbnail src={`/api/faces/${person.face_id}/thumbnail`} alt="" className="activity-avatar" />
                : <span className="activity-avatar activity-avatar-empty" />}
              <span>{ROLE[person.role] !== "" && <small>{t(ROLE[person.role] as "activity.from")} </small>}{person.name || t("activity.person", { id: person.id })}</span>
            </>;
            return person.exists
              ? <Link key={`${person.role}-${person.id}`} className="activity-person" to={`/people/${person.id}`}>{body}</Link>
              : <span key={`${person.role}-${person.id}`} className="activity-person is-gone">{body}</span>;
          })}
        </div>
      )}
    </div>
  );
}

type AuditPage = {
  items: AuditEntry[];
  total?: number;
  page?: number;
  limit?: number;
  pages?: number;
};

const ACTIVITY_LIMITS = [20, 50, 100] as const;

function pageWindow(current: number, totalPages: number): (number | "ellipsis")[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1);
  }
  const pages: (number | "ellipsis")[] = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(totalPages - 1, current + 1);
  if (left > 2) pages.push("ellipsis");
  for (let p = left; p <= right; p += 1) pages.push(p);
  if (right < totalPages - 1) pages.push("ellipsis");
  pages.push(totalPages);
  return pages;
}

function activityTone(entry: AuditEntry): string {
  if (entry.undone_at) return "is-undone";
  if (/: no$/.test(entry.summary) || /\b(Deleted|Removed|Moved .* to Deleted)\b/.test(entry.summary)) {
    return "is-no";
  }
  if (/: yes$/.test(entry.summary) || /\b(Confirmed|Restored|Created|Merged)\b/.test(entry.summary)) {
    return "is-yes";
  }
  return "";
}

export function ActivityLog() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const rawPage = Number(params.get("ap") ?? "1");
  const rawLimit = Number(params.get("al") ?? "20");
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit = ACTIVITY_LIMITS.includes(rawLimit as (typeof ACTIVITY_LIMITS)[number]) ? rawLimit : 20;
  const headingRef = useRef<HTMLHeadingElement>(null);

  const setPaging = useCallback(
    (nextPage: number, nextLimit: number = limit, scrollTop = true) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextPage <= 1) next.delete("ap");
          else next.set("ap", String(nextPage));
          if (nextLimit === 20) next.delete("al");
          else next.set("al", String(nextLimit));
          return next;
        },
        { replace: true },
      );
      if (scrollTop) {
        headingRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    },
    [limit, setParams],
  );

  const log = useResource<AuditPage>(`/audit?${queryString({ page, limit })}`);
  const action = useAction();
  const [busyId, setBusyId] = useState<number | null>(null);
  const items = log.data?.items ?? [];
  const total = log.data?.total ?? items.length;
  const totalPages = Math.max(1, log.data?.pages ?? Math.ceil(total / limit));

  useEffect(() => {
    if (log.data && total > 0 && page > totalPages) {
      setPaging(totalPages, limit, false);
    }
  }, [log.data, total, page, totalPages, limit, setPaging]);

  const start = total ? Math.min((page - 1) * limit + 1, total) : 0;
  const end = total ? Math.min(page * limit, total) : 0;
  const windowPages = pageWindow(page, totalPages);

  return (
    <section className="settings-section activity-section" aria-labelledby="activity-heading">
      <div className="section-heading">
        <div>
          <h2 id="activity-heading" ref={headingRef}>{t("activity.title")}</h2>
          <p>{t("activity.help")}</p>
        </div>
        {total > 0 && (
          <div className="activity-header-controls">
            <span className="activity-total-pill">{t("activity.total", { count: number(total) })}</span>
            <label className="activity-per-page">
              <span className="sr-only">{t("activity.perPage")}</span>
              <select
                value={limit}
                onChange={(event) => setPaging(1, Number(event.target.value), false)}
              >
                {ACTIVITY_LIMITS.map((opt) => (
                  <option key={opt} value={opt}>
                    {t("activity.perPageOption", { count: number(opt) })}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </div>
      <ErrorNotice error={log.error || action.error} retry={log.error ? log.reload : undefined} />
      {log.loading && !log.data ? <Loading label={t("common.loading")} /> : !items.length && !log.error ? <p className="muted small-text">{t("activity.empty")}</p> : (
        <>
          <ul className={`health-backups activity-log${log.loading ? " is-refetching" : ""}`}>
            {items.map((e) => {
              const tone = activityTone(e);
              const timestamp = new Date(e.at.replace(" ", "T") + "Z").toLocaleString();
              return (
                <li key={e.id} className={`activity-item${tone ? ` ${tone}` : ""}`}>
                  <div className="activity-main">
                    <div className="activity-row-head">
                      <span className="activity-dot" aria-hidden="true" />
                      <strong className="activity-summary">{e.summary}</strong>
                      <time className="activity-time" dateTime={e.at}>{timestamp}</time>
                    </div>
                    {e.preview && <ActivityPreview preview={e.preview} action={e.summary} />}
                  </div>
                  {e.action !== "undo" && (
                    <div className="activity-row-action">
                      {e.undone_at ? (
                        <span className="activity-undone-pill">{t("activity.undone")}</span>
                      ) : (
                        <Button
                          className="button small activity-undo-btn"
                          disabled={action.busy || busyId === e.id}
                          onClick={() => {
                            setBusyId(e.id);
                            void action.run(async () => {
                              try {
                                await mutate(`/audit/${e.id}/undo`);
                              } finally {
                                setBusyId(null);
                                refreshData();
                              }
                            }, undefined, false);
                          }}
                        >
                          <Icon name="restore" size={14} />
                          {busyId === e.id ? t("activity.undoing") : t("activity.undo")}
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {totalPages > 1 && (
            <div className="activity-pagination">
              <span className="activity-range">
                {t("activity.range", { start: number(start), end: number(end), total: number(total) })}
              </span>
              <nav className="activity-page-dock" aria-label={t("activity.pagination")}>
                <Button
                  type="button"
                  className="button small activity-page-nav"
                  disabled={page <= 1 || log.loading}
                  onClick={() => setPaging(page - 1)}
                  aria-label={t("activity.prev")}
                >
                  <Icon name="chevronLeft" size={15} />
                  <span className="activity-page-nav-label">{t("activity.prev")}</span>
                </Button>
                {windowPages.map((entry, idx) =>
                  entry === "ellipsis" ? (
                    <span key={`e-${idx}`} className="activity-page-ellipsis" aria-hidden="true">…</span>
                  ) : (
                    <Button
                      key={entry}
                      type="button"
                      className={`button small activity-page-num${entry === page ? " is-active" : ""}`}
                      aria-current={entry === page ? "page" : undefined}
                      aria-label={t("activity.pageLabel", { page: number(entry) })}
                      disabled={log.loading}
                      onClick={() => entry !== page && setPaging(entry)}
                    >
                      {number(entry)}
                    </Button>
                  ),
                )}
                <Button
                  type="button"
                  className="button small activity-page-nav"
                  disabled={page >= totalPages || log.loading}
                  onClick={() => setPaging(page + 1)}
                  aria-label={t("activity.next")}
                >
                  <span className="activity-page-nav-label">{t("activity.next")}</span>
                  <Icon name="chevronRight" size={15} />
                </Button>
              </nav>
            </div>
          )}
        </>
      )}
    </section>
  );
}
