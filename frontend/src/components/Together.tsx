import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Link } from "react-router-dom";
import { mutate, number, queryString } from "../api";
import { useAction } from "../context";
import { useViewer } from "../contexts/ViewerContext";
import { refreshData, useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import { togetherLine, togetherSearchPath } from "../lib/togetherText";
import { Icon } from "./Icon";
import { ErrorNotice, GallerySkeleton, Thumbnail } from "./ui";

export interface TogetherPerson { id: number; name: string; named: boolean; face_id: number | null }
export interface TogetherStats {
  pictures: number; photos: number; videos: number; days: number; guessed_pictures: number;
  first: string | null; last: string | null; media_ids: number[]; other: { pictures: number; days: number };
}
export interface TogetherEntry extends TogetherStats { people: TogetherPerson[] }

export function Avatar({ person, size = 36 }: { person: { face_id: number | null }; size?: number }) {
  return <span className="tg-avatar" style={{ width: size, height: size }}>
    {person.face_id ? <img src={faceThumb(person.face_id)} alt="" loading="lazy" /> : <Icon name="people" size={size / 2.4} />}</span>;
}

/** Search for them together, and keep that search as a self-updating collection (existing features). */
function Actions({ people }: { people: TogetherPerson[] }) {
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const name = people.map((p) => p.name).join(" & ");
  return (
    <span className="tg-actions">
      <Link className="button small" to={togetherSearchPath(people.map((p) => p.id))}><Icon name="search" size={14} /> Search together</Link>
      <Button type="button" className="button small" disabled={action.busy || saved}
        onClick={() => void action.run(async () => {
          await mutate("/collections", { name, query: { people: people.map((p) => p.id), people_mode: "ALL" } });
          setSaved(true);
          refreshData();
        }, `Saved “${name}” as a collection (Albums). It updates itself as new pictures arrive.`)}>
        <Icon name={saved ? "check" : "folder"} size={14} /> {saved ? "Saved" : "Save as collection"}
      </Button>
    </span>
  );
}

function Samples({ ids, compact = false }: { ids: number[]; compact?: boolean }) {
  const viewer = useViewer();
  if (!ids.length) return null;
  return (
    <div className={compact ? "tg-row-samples" : "tg-samples"}>
      {ids.map((id, index) => (
        <button key={id} type="button" className="tg-sample"
          aria-label={`View shared picture ${index + 1} of ${ids.length}`} onClick={() => viewer.openIds(ids, id)}>
          <Thumbnail src={`/api/media/${id}/thumbnail${compact ? "?size=192" : ""}`} alt="" />
        </button>
      ))}
    </div>
  );
}

/** One pair or group: who, how often (photos, videos, days, first/last reliable dates), pictures, actions. */
export function TogetherCard({ entry, confirmedOnly }: { entry: TogetherEntry; confirmedOnly: boolean }) {
  return (
    <article className="tg-card">
      <header className="tg-card-head">
        <span className="tg-faces">{entry.people.map((p) => <Avatar key={p.id} person={p} size={44} />)}</span>
        <span className="tg-who">
          <strong>{entry.people.map((p, i) => (
            <span key={p.id}>{i > 0 && (i === entry.people.length - 1 ? " & " : ", ")}<Link to={`/people/${p.id}`}>{p.name}</Link></span>
          ))}</strong>
          <small>{togetherLine(entry)}</small>
          <small className="tg-other">{confirmedOnly
            ? `Counting all faces placed in these people: ${number(entry.other.pictures)} pictures on ${number(entry.other.days)} days`
            : `Counting only faces you confirmed: ${number(entry.other.pictures)} pictures on ${number(entry.other.days)} days`}</small>
        </span>
      </header>
      <Samples ids={entry.media_ids} />
      <Actions people={entry.people} />
    </article>
  );
}

/** "Often seen with" on a person's page. */
export function OftenSeenWith({ personId, name }: { personId: number; name: string }) {
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [all, setAll] = useState(false);
  const data = useResource<{ items: (TogetherStats & { person: TogetherPerson })[]; total: number }>(
    `/people/${personId}/together?${queryString({ min_days: 1, confirmed_only: confirmedOnly, limit: 50 })}`);
  const items = data.data?.items ?? [];
  const previewCount = 3;
  const shown = all ? items : items.slice(0, previewCount);
  if (!data.loading && !data.error && !items.length && !confirmedOnly) return null;
  return (
    <section className="tg-person" aria-labelledby="tg-person-h">
      <header className="tg-person-head">
        <h2 id="tg-person-h">Often seen with</h2>
        <div className="tg-person-controls">
          <label className="check-label"><input type="checkbox" checked={confirmedOnly} onChange={(e) => setConfirmedOnly(e.target.checked)} />
            Confirmed faces only</label>
          <Link to="/together" className="button small">All pairs and groups <Icon name="arrow" size={14} /></Link>
        </div>
      </header>
      <ErrorNotice error={data.error} retry={data.reload} />
      {data.loading && !data.data && <GallerySkeleton label="Looking for shared pictures" />}
      {data.data && !items.length && <p className="muted small-text">No one appears together with {name} in pictures with faces you confirmed.</p>}
      <ul className="tg-person-list">
        {shown.map((e) => (
          <li key={e.person.id} className="tg-row">
            <Link to={`/people/${e.person.id}`} className="tg-row-who"><Avatar person={e.person} size={40} />
              <span><strong>{e.person.name}</strong><small>{togetherLine(e, { omitSubject: true })}</small></span></Link>
            <Samples ids={e.media_ids.slice(0, 4)} compact />
            <Link className="icon-button tg-row-search" to={togetherSearchPath([personId, e.person.id])} title={`Search ${name} and ${e.person.name} together`}
              aria-label={`Search ${name} and ${e.person.name} together`}><Icon name="search" size={16} /></Link>
          </li>
        ))}
      </ul>
      {items.length > previewCount && <Button className="button small tg-show-all" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? "Show fewer" : `Show all ${number(items.length)}`}</Button>}
      <p className="tg-fine muted small-text">Counted from pictures where both are in the same photo or the same video frame. This shows who
        appears in pictures together, nothing about how people are related.</p>
    </section>
  );
}
