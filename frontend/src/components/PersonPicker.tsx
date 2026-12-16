import { Button } from "@/components/primitives/button";
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { number, queryString, request } from '../api';
import { useDebounced, useResource } from '../hooks';
import type { Page, Person } from '../types';
import { ErrorNotice, GallerySkeleton, Thumbnail } from './ui';
import { Icon } from './Icon';
import { faceThumb } from "../lib/faceThumb";

const PICKER_PAGE = 100;

/** Every person, closest name matches first: the first 100 at once, the rest as you scroll. */
type PickerPerson = Person & { media_left?: number };

export function PersonPicker({ onSelect, excluded = [], label = 'Find a person', viewPath }: {
  onSelect: (person: Person) => void; excluded?: number[]; label?: string;
  /** A ``/media?…`` list: only people who still appear in it are offered, with how many items each has left there. */
  viewPath?: string;
}) {
  const [q, setQ] = useState('');
  const query = useDebounced(q);
  const pathFor = useCallback((page: number) => viewPath
    ? `${viewPath}${viewPath.includes('?') ? '&' : '?'}${queryString({ people_in_view: 1, person_q: query, limit: PICKER_PAGE, page })}`
    : `/people?${queryString({ q: query, limit: PICKER_PAGE, page })}`, [viewPath, query]);
  const [items, setItems] = useState<PickerPerson[]>([]);
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);       // the first answer has arrived
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pages = useRef(0);                           // pages currently shown
  const lastQuery = useRef<string | null>(null);
  const run = useRef(0);
  const [attempt, setAttempt] = useState(0);

  // Picking someone changes the view: fetch the same number of pages again in the background and
  // swap the list in one go, so it never flashes empty or jumps back to the top. A new name search
  // starts from the first page.
  useEffect(() => {
    const token = ++run.current;
    const fresh = lastQuery.current !== query;
    lastQuery.current = query;
    const want = fresh ? 1 : Math.max(1, pages.current);
    setBusy(true);
    setError('');
    void (async () => {
      try {
        const collected: PickerPerson[] = [];
        let count = 0;
        for (let page = 1; page <= want; page += 1) {
          const result = await request<Page<PickerPerson>>(pathFor(page));
          if (token !== run.current) return;
          count = result.total ?? 0;
          collected.push(...result.items.filter(item => !collected.some(c => c.id === item.id)));
          if (collected.length >= count) break;
        }
        if (token !== run.current) return;
        setItems(collected);
        setTotal(count);
        pages.current = Math.max(1, Math.ceil(collected.length / PICKER_PAGE));
        setLoaded(true);
      } catch (cause) {
        if (token === run.current) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (token === run.current) setBusy(false);
      }
    })();
  }, [pathFor, query, attempt]);

  const hasMore = items.length < total;
  const loadMore = async () => {
    if (busy || !hasMore) return;
    const token = run.current;
    setBusy(true);
    try {
      const page = await request<Page<PickerPerson>>(pathFor(pages.current + 1));
      if (token !== run.current) return;
      pages.current += 1;
      setItems(current => [...current, ...page.items.filter(item => !current.some(c => c.id === item.id))]);
      setTotal(page.total ?? total);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (token === run.current) setBusy(false);
    }
  };
  const id = useId();
  // Someone just picked disappears at once, before the refreshed list arrives.
  const shown = items.filter(person => !excluded.includes(person.id));
  return <div className="person-picker"><label className="field" htmlFor={id}><span className="picker-label">{label}</span><span className="input-icon"><Icon name="search" size={18} /><input id={id} type="search" value={q} onChange={event => setQ(event.target.value)} placeholder="Search names..." autoComplete="off" /></span></label>
    <ErrorNotice error={error} retry={() => setAttempt(n => n + 1)} />
    {loaded && <p role="status" className={`muted small-text picker-count${busy ? ' is-updating' : ''}`}>
      {query ? `${number(total)} matching` : viewPath ? `${number(total)} people still in this view` : `${number(total)} people`}{busy ? ' · updating…' : ''}</p>}
    {!loaded && !error ? <GallerySkeleton label="Finding people" /> : <div className="picker-results" role="group" aria-label="Matching people"
      onScroll={event => {
        const box = event.currentTarget;
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 160) void loadMore();
      }}>
      {shown.map(person => <Button type="button" className="picker-person" key={person.id} onClick={() => onSelect(person)}>
        <Thumbnail src={person.representative_face_id ? faceThumb(person.representative_face_id) : null} alt="" icon="people" /><span><strong>{person.display_name}</strong><small>{person.media_left != null
          ? `${person.media_left} ${person.media_left === 1 ? 'photo/video' : 'photos/videos'} left here`
          : `${number(person.face_count)} ${person.face_count === 1 ? 'face' : 'faces'}`}</small></span><Icon name="plus" size={16} />
      </Button>)}
      {!error && !shown.length && !hasMore && !busy && <p className="muted">{viewPath && !query
        ? 'Nobody else is left in this view.' : 'No people found. Try another name.'}</p>}
      {hasMore && <Button type="button" className="button small picker-more" disabled={busy} onClick={() => void loadMore()}>
        {busy ? 'Loading…' : `Show more (${total - items.length} more)`}</Button>}
    </div>}
  </div>;
}
export function PersonToken({ id, onRemove, onChange }: { id: number; onRemove?: () => void; onChange?: () => void }) {
  const { data, error } = useResource<Person>(`/people/${id}`);
  const name = data?.display_name ?? `Person #${id}`;
  const label = <>
    <span className="person-token-avatar" aria-hidden="true">
      {data?.representative_face_id ? <img src={faceThumb(data.representative_face_id)} alt="" loading="lazy" /> : <Icon name="people" size={14} />}
    </span>
    <span className="person-token-name">{name}</span>
  </>;
  return <span className={`person-token has-avatar${onChange ? " editable-person-token" : ""}`} title={error || undefined}>
    {onChange ? <button type="button" className="person-token-change" onClick={onChange}
      title="Change person" aria-label={`Change person, currently ${name}`} aria-haspopup="dialog">
      {label}
    </button> : label}
    {onRemove && <Button type="button" onClick={onRemove} aria-label={`Remove ${name} from filters`}><Icon name="close" size={14} /></Button>}
  </span>;
}
