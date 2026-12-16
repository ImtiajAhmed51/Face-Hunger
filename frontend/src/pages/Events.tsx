import { PhotosGridPreferences } from "../components/media/SharedMediaGrid";
import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { dateLabel, mutate, number } from "../api";
import { useAction, useApp } from "../context";
import { refreshData, useResource, useSelection } from "../hooks";
import { useT } from "../i18n";
import type { Media, Page } from "../types";
import { Icon } from "../components/Icon";
import { SelectLoaded, VirtualMediaGrid } from "../components/MediaGrid";
import { SelectionBar } from "../components/SelectionBar";
import { Badge, Dialog, Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { VirtualGrid } from "../virtual/VirtualGrid";
import { useWindowedPages } from "../virtual/useWindowedPages";
import { useMinCell } from "../virtual/useMinCell";

export interface EventItem {
  id: number;
  name: string;
  start_at: string;
  end_at: string;
  cover_media_id: number | null;
  item_count: number;
  user_edited: boolean;
  people: { id: number; display_name: string }[];
  undo_token?: number;
}

function range(event: EventItem): string {
  const a = dateLabel(event.start_at), b = dateLabel(event.end_at);
  return a === b ? a : `${a} – ${b}`;
}

function EventCard({ event, selected, onToggle }: { event: EventItem; selected: boolean; onToggle: () => void }) {
  const t = useT();
  return (
    <article className={`event-card ev-poster ${selected ? "selected" : ""}`}>
      <Link to={`/events/${event.id}`} className="ev-poster-link" aria-label={`${event.name}, ${range(event)}`}>
        <Thumbnail src={event.cover_media_id ? `/api/media/${event.cover_media_id}/thumbnail?size=480` : null} alt="" />
        <span className="ev-poster-scrim" aria-hidden="true" />
        <span className="ev-poster-count">
          {event.item_count === 1 ? t("events.oneItem") : t("events.items", { count: number(event.item_count) })}
        </span>
        <div className="ev-poster-caption">
          <strong title={event.name}>{event.name}</strong>
          <span className="ev-poster-date">{range(event)}</span>
          {(event.people.length > 0 || event.user_edited) && (
            <span className="ev-poster-people">
              {event.people.slice(0, 3).map((p) => <span className="ev-poster-chip" key={p.id}>{p.display_name}</span>)}
              {event.user_edited && <span className="ev-poster-chip ev-poster-edited">{t("events.edited")}</span>}
            </span>
          )}
        </div>
      </Link>
      <label className="select-check ev-select-check">
        <input type="checkbox" checked={selected} onChange={onToggle} aria-label={t("events.select", { name: event.name })} />
      </label>
    </article>
  );
}

function useEventUndo() {
  const { pushUndo } = useApp();
  return (label: string, token?: number) => {
    if (token !== undefined) pushUndo(label, () => mutate(`/events/undo/${token}`));
  };
}

export function Events() {
  const minCell = useMinCell(210, 176, 152);
  const t = useT();
  const navigate = useNavigate();
  const windowed = useWindowedPages<EventItem>("/events", 60);
  const selection = useSelection("events");
  const action = useAction();
  const undoable = useEventUndo();
  const ids = Array.from(selection.selected);
  return (
    <section className="photos-page photos-bento-page events-bento-page">
      <div className="photos-hero-card events-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{t("events.title")}</h1>
            <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
              <span className="photos-stat-pill">
                <span role="status">{t("events.count", { count: number(windowed.count) })}</span>
              </span>
              {ids.length > 0 && (
                <span className="photos-stat-pill events-selected-pill">
                  <span>{t("common.selected", { count: number(ids.length) })}</span>
                </span>
              )}
            </div>
          </div>
          <div className="photos-hero-actions">
            {ids.length >= 2 && (
              <Button className="button primary small" disabled={action.busy} onClick={() => void action.run(async () => {
                const merged = await mutate<EventItem>("/events/merge", { event_ids: ids });
                selection.clear();
                undoable(t("events.merged"), merged.undo_token);
              })}>
                <Icon name="merge" size={15} />{t("events.merge", { count: ids.length })}
              </Button>
            )}
            {ids.length > 0 && (
              <Button className="button small" onClick={selection.clear}>{t("common.clearSelection")}</Button>
            )}
            <Button className="button small photos-organize" disabled={action.busy} onClick={() => void action.run(() => mutate("/events/detect", {}), t("events.detect"))}>
              <Icon name="spark" size={15} />{t("events.detect")}
            </Button>
            <Link className="button small" to="/photos">
              <Icon name="photo" size={15} />{t("common.photos")}
            </Link>
          </div>
        </header>
        <p className="events-hero-desc">{t("events.description")}</p>
      </div>
      <div className="photos-results photos-stage-card events-stage-card">
        <div className="collection">
          <ErrorNotice error={windowed.error || action.error} retry={windowed.reload} />
          {windowed.loading ? <GallerySkeleton label={t("common.loading")} /> : windowed.error ? null : !windowed.count ? (
            <Empty icon="photo" title={t("events.emptyTitle")} description={t("events.emptyDescription")} />
          ) : (
            <VirtualGrid<EventItem>
              label={t("events.title")} count={windowed.count} getItem={windowed.getItem} onRange={windowed.onRange}
              minCell={minCell} gap={12} aspect={1.24} extra={0}
              onOpen={(_, event) => navigate(`/events/${event.id}`)}
              onToggle={(_, event) => selection.toggle(event.id)} onEscape={selection.clear}
              renderCell={(event) => event
                ? <EventCard event={event} selected={selection.selected.has(event.id)} onToggle={() => selection.toggle(event.id)} />
                : <div className="cell-skeleton" aria-hidden="true" />}
            />
          )}
        </div>
      </div>
    </section>
  );
}

export function EventDetail() {
  const t = useT();
  const { id } = useParams();
  const eventId = Number(id);
  const validId = Number.isSafeInteger(eventId) && eventId > 0;
  const event = useResource<EventItem>(validId ? `/events/${eventId}` : null);
  const windowed = useWindowedPages<Media>(validId ? `/media?event=${eventId}&sort=date_asc` : "", 120);
  const selection = useSelection(`event-${eventId}`);
  const [name, setName] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const action = useAction();
  const undoable = useEventUndo();
  const ids = Array.from(selection.selected);
  const firstSelected = windowed.loaded.find((m) => selection.selected.has(m.id));

  if (!validId || event.error) return (
    <section className="photos-page photos-bento-page events-bento-page event-detail-page">
      <div className="photos-results photos-stage-card events-stage-card">
        <Empty icon="alert" title={t("events.notFound")} description={event.error || t("events.emptyEventHint")}>
          <Link className="button" to="/events">{t("events.back")}</Link>
        </Empty>
      </div>
    </section>
  );
  const data = event.data;
  return (
    <section className="photos-page photos-bento-page events-bento-page event-detail-page">
      <div className="photos-hero-card event-detail-hero-card">
        <div className="photos-hero-top">
          <Link className="profile-back-pill" to="/events"><Icon name="back" size={15} />{t("events.back")}</Link>
        </div>
        {event.loading && !data ? <GallerySkeleton label={t("common.loading")} /> : (
          <header className="photos-heading photos-hero-top">
            <div className="photos-hero-title-group">
              <h1>{data?.name ?? t("events.title")}</h1>
              {data && (
                <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                  <span className="photos-stat-pill"><span>{range(data)}</span></span>
                  <span className="photos-stat-pill">
                    <span>{data.item_count === 1 ? t("events.oneItem") : t("events.items", { count: number(data.item_count) })}</span>
                  </span>
                </div>
              )}
            </div>
            {data && name === null && (
              <div className="photos-hero-actions">
                <Button className="button small" onClick={() => setName(data.name)}><Icon name="edit" size={15} />{t("events.rename")}</Button>
              </div>
            )}
          </header>
        )}
        {data && name !== null && (
          <form className="event-rename-form" onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const renamed = await mutate<EventItem>(`/events/${eventId}`, { name }, "PATCH");
              setName(null);
              undoable(t("events.renamed"), renamed.undo_token);
            });
          }}>
            <label className="field wide-field">
              <span className="sr-only">{t("events.rename")}</span>
              <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setName(null); }} />
            </label>
            <Button type="button" className="button small" onClick={() => setName(null)}>{t("common.close")}</Button>
            <Button type="submit" className="button primary small" disabled={!name.trim() || action.busy}>{t("events.save")}</Button>
          </form>
        )}
        {data && data.people.length > 0 && (
          <div className="event-people">
            {data.people.map((p) => (
              <Link key={p.id} to={`/people/${p.id}`}><Badge>{p.display_name}</Badge></Link>
            ))}
          </div>
        )}
      </div>
      <div className="photos-results photos-stage-card events-stage-card">
        <div className="collection">
          <div className="collection-bar media-toolbar">
            <div className="inline-actions">
              <SelectLoaded items={windowed.loaded} selection={selection} compact />
              <span className="muted small-text">{t("events.splitHelp")}</span>
            </div>
          </div>
          <ErrorNotice error={windowed.error || action.error} retry={windowed.reload} />
          {windowed.error ? null : !windowed.loading && !windowed.count ? (
            <Empty icon="photo" title={t("events.emptyEvent")} description={t("events.emptyEventHint")} />
          ) : (
            <PhotosGridPreferences><VirtualMediaGrid compact windowed={windowed} selection={selection} listPath={`/media?event=${eventId}&sort=date_asc`}
              label={data?.name ?? t("events.title")} /></PhotosGridPreferences>
          )}
          <SelectionBar ids={picking ? [] : ids} onClear={selection.clear} onDeleted={() => { windowed.reload(); refreshData(); }}
            actions={[
              { key: "move", label: t("events.move"), icon: "folder", clears: false, run: () => setPicking(true) },
              ...(firstSelected ? [{ key: "split", label: t("events.split"), icon: "layers" as const,
                run: async () => {
                  const result = await mutate<{ undo_token: number }>(`/events/${eventId}/split`, { media_id: firstSelected.id });
                  undoable(t("events.splitDone"), result.undo_token);
                } }] : []),
            ]} />
          {picking && <MoveDialog exclude={eventId} onClose={() => setPicking(false)} onPick={(target) => void action.run(async () => {
            const moved = await mutate<EventItem>(`/events/${target}/move`, { media_ids: ids });
            setPicking(false);
            selection.clear();
            undoable(t("events.moved", { count: ids.length }), moved.undo_token);
            refreshData();
          })} />}
        </div>
      </div>
    </section>
  );
}

function MoveDialog({ exclude, onClose, onPick }: { exclude: number; onClose: () => void; onPick: (id: number) => void }) {
  const t = useT();
  const list = useResource<Page<EventItem>>("/events?limit=200");
  const targets = (list.data?.items ?? []).filter((e) => e.id !== exclude);
  return (
    <Dialog open onClose={onClose} title={t("events.pickTarget")}>
      <div className="dialog-body">
        <ErrorNotice error={list.error} retry={list.reload} />
        {list.loading && !list.data ? <GallerySkeleton /> : !list.error && !targets.length ? (
          <Empty icon="calendar" title={t("events.emptyEvent")} description={t("events.emptyEventHint")} />
        ) : (
          <ul className="event-pick">
            {targets.map((e) => (
              <li key={e.id}><Button className="button ghost" onClick={() => onPick(e.id)}>{e.name}<span className="muted small-text"> · {range(e)}</span></Button></li>
            ))}
          </ul>
        )}
      </div>
      <div className="dialog-footer">
        <Button type="button" className="button" onClick={onClose}>{t("common.close")}</Button>
      </div>
    </Dialog>
  );
}
