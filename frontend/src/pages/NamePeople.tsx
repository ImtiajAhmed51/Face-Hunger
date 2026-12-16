import { ReviewPage, FacePortrait } from "../components/review/ReviewPage";
import { Button } from "@/components/primitives/button";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { mutate, number, request, type ApiError } from "../api";
import { undoAudits } from "../audit";
import { useAction, useApp } from "../context";
import { Icon } from "../components/Icon";
import { MergePlanDialog, type PlannedMerge } from "../components/MergePreview";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { useViewer } from "../contexts/ViewerContext";
import { refreshData, useResource } from "../hooks";
import { namingKey } from "../lib/namingKeys";

interface Ref { id: number; name: string; face_id: number | null; similarity: number; faces?: number; two_way?: boolean }
interface Card {
  id: number; display_name: string; face_id: number | null; faces: number; media: number; photos: number; videos: number;
  date_from: string | null; date_to: string | null; priority: number; clarity: number;
  sample_face_ids: number[]; sample_media_ids: number[]; looks_like_named: Ref | null; same_as: Ref[];
}
interface Queue { items: Card[]; total: number; skipped: number }
const BATCH = 20;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Name the people who appear most, one card at a time, without naming anyone twice. */
export function NamePeople() {
  const [queue, setQueue] = useState<Card[]>([]);
  const [total, setTotal] = useState(0);
  const [skipped, setSkipped] = useState(0);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [named, setNamed] = useState(0);
  const load = useCallback(async (keep = 0) => {
    setLoading(true);
    try {
      const data = await request<Queue>(`/naming/queue?limit=${BATCH}`);
      setQueue(data.items); setTotal(data.total); setSkipped(data.skipped); setIndex(keep); setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const card = queue[index];
  // After a decision the queue is fetched again (the person is gone, duplicates merged), from the top.
  const done = (namedOne: boolean) => { if (namedOne) setNamed((n) => n + 1); void load(0); };

  const stats = (
    <div className="photos-hero-stats" aria-label="Naming queue summary">
      <span className="photos-stat-pill">
        <strong>{number(total)}</strong>
        <span>unnamed left</span>
      </span>
      {named > 0 && (
        <span className="photos-stat-pill">
          <strong>{number(named)}</strong>
          <span>named now</span>
        </span>
      )}
      {skipped > 0 && (
        <span className="photos-stat-pill">
          <strong>{number(skipped)}</strong>
          <span>skipped</span>
        </span>
      )}
    </div>
  );

  const actions = (
    <>
      {skipped > 0 && (
        <Button
          type="button"
          className="button small photos-organize"
          onClick={() => void mutate("/naming/skips", undefined, "DELETE").then(() => load())}
        >
          <Icon name="restore" size={15} />
          Show skipped ({number(skipped)})
        </Button>
      )}
      <Link className="button small" to="/people">
        <Icon name="people" size={15} />
        People
      </Link>
    </>
  );

  return (
    <ReviewPage className="review-hub-page" title="Name people" stats={stats} action={actions}>
      <ErrorNotice error={error} retry={() => void load()} />
      {loading && !card && <GallerySkeleton label="Finding the people worth a name" />}
      {!loading && !card && !error && <Empty icon="people" title="Everyone is named" description="No unnamed people are waiting." />}
      {card && (
        <NameCard
          key={card.id}
          card={card}
          position={index + 1}
          count={queue.length}
          onPrev={() => setIndex((i) => Math.max(0, i - 1))}
          onNext={() => setIndex((i) => Math.min(queue.length - 1, i + 1))}
          onDone={done}
        />
      )}
    </ReviewPage>
  );
}

function NameCard({ card, position, count, onPrev, onNext, onDone }: {
  card: Card; position: number; count: number; onPrev: () => void; onNext: () => void; onDone: (named: boolean) => void;
}) {
  const action = useAction();
  const { pushUndo } = useApp();
  const viewer = useViewer();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [together, setTogether] = useState<Set<number>>(() => new Set(card.same_as.map((s) => s.id)));
  const [taken, setTaken] = useState<Ref | null>(null);
  const [merging, setMerging] = useState<PlannedMerge[] | null>(null);
  const names = useResource<{ items: { id: number; name: string | null }[] }>(name.trim().length >= 1 ? `/people?q=${encodeURIComponent(name.trim())}&limit=8` : null);
  const suggestion = card.looks_like_named;
  useEffect(() => {
    if (window.matchMedia("(pointer: fine)").matches) input.current?.focus({ preventScroll: true });
  }, [card.id]);

  const save = () => void action.run(async () => {
    const value = name.trim();
    if (!value) return;
    try {
      const r = await mutate<{ audit_ids: number[] }>(`/naming/${card.id}/name`, { name: value, merge_ids: [...together] });
      pushUndo(`Named ${card.display_name} “${value}”${together.size ? ` (with ${together.size} more)` : ""}`, undoAudits(r.audit_ids));
      refreshData();
      onDone(true);
    } catch (cause) {
      const detail = (cause as ApiError).detail as { code?: string; person?: Ref } | undefined;
      if (detail?.code === "name_taken" && detail.person) { setTaken({ ...detail.person, similarity: 0 }); return; }
      if (detail?.code === "conflicts") {           // a duplicate on this card has a red conflict: decide it in the preview
        setMerging([...together].map((id) => ({ source: { id, display_name: `Person ${id}` }, target: { id: card.id, display_name: card.display_name } })));
        return;
      }
      throw cause;
    }
  }, undefined, false);
  const skip = () => void action.run(async () => { await mutate(`/naming/${card.id}/skip`); onDone(false); }, undefined, false);
  const mergeInto = (target: Ref) => setMerging([{ source: { id: card.id, display_name: card.display_name }, target: { id: target.id, display_name: target.name } }]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (merging || document.querySelector("dialog[open]")) return;
      const typing = document.activeElement === input.current;
      const act = namingKey(event.key, { typing, hasName: !!name.trim(), canMerge: !!suggestion, modifier: event.ctrlKey || event.metaKey || event.altKey });
      if (!act) return;
      if (!typing && (event.target as HTMLElement)?.closest?.("input,textarea,select,button,a,[contenteditable]")) return;
      event.preventDefault();
      if (act === "save") save();
      else if (act === "blur") input.current?.blur();
      else if (act === "skip") skip();
      else if (act === "merge" && suggestion) mergeInto(suggestion);
      else if (act === "prev") onPrev();
      else if (act === "next") onNext();
      else if (act === "focus") input.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const existing = (names.data?.items ?? []).filter((p) => p.name && p.id !== card.id);
  const yearRange = card.date_from
    ? `${card.date_from.slice(0, 4)}${card.date_to && card.date_to.slice(0, 4) !== card.date_from.slice(0, 4) ? `–${card.date_to.slice(0, 4)}` : ""}`
    : "";

  return (
    <article className="quick-review name-person-stage">
      <header className="profile-header name-person-header">
        <span className="profile-portrait name-portrait-ring"><FacePortrait id={card.face_id} /></span>
        <div className="profile-copy">
          <div className="name-person-title-row">
            <Link to={`/people/${card.id}`}><h2>{card.display_name}</h2></Link>
            <span className="review-position-eyebrow">{position} of {count}</span>
          </div>
          <p className="muted small-text name-person-meta">
            {number(card.media)} photos/videos
            {card.videos ? ` (${number(card.videos)} videos)` : ""} · {number(card.faces)} faces
            {yearRange ? ` · ${yearRange}` : ""}
          </p>
        </div>
      </header>

      <div className="name-person-grid">
        <div className="name-person-media">
          {card.sample_face_ids.length > 0 && (
            <div className="name-face-samples" aria-label="Sample faces">
              {card.sample_face_ids.map((id) => (
                <span key={id} className="name-face-chip"><FacePortrait id={id} /></span>
              ))}
            </div>
          )}
          <div className="quick-review-sample name-media-strip">
            {card.sample_media_ids.map((id, i) => (
              <button
                key={id}
                type="button"
                className="name-sample-tile"
                onClick={() => viewer.openIds(card.sample_media_ids, id)}
                aria-label={`View sample ${i + 1} of ${card.sample_media_ids.length}`}
              >
                <Thumbnail src={`/api/media/${id}/thumbnail?size=384`} alt="" />
              </button>
            ))}
          </div>
        </div>

        <div className="collection name-person-form">
          {suggestion && (
            <div className="collection-bar name-alert-bar">
              <span className="name-alert-avatar"><FacePortrait id={suggestion.face_id} /></span>
              <span className="name-alert-copy">
                <strong>Looks like {suggestion.name}</strong> ({pct(suggestion.similarity)}{suggestion.two_way ? ", each other's closest" : ""}).
                Naming would create a second {suggestion.name}.
              </span>
              <Button type="button" className="button small primary" onClick={() => mergeInto(suggestion)}>
                Merge into {suggestion.name}
                <kbd>M</kbd>
              </Button>
            </div>
          )}

          <label className="field name-input-field">
            <span>Who is this?</span>
            <input
              ref={input}
              value={name}
              list="np-names"
              placeholder="Type a name, then Enter"
              autoComplete="off"
              onChange={(e) => { setName(e.target.value); setTaken(null); }}
            />
            <datalist id="np-names">{existing.map((p) => <option key={p.id} value={p.name ?? ""} />)}</datalist>
          </label>

          {taken && (
            <div className="collection-bar name-alert-bar">
              <span className="name-alert-copy">
                <strong>“{taken.name}” is already a person.</strong> If this is the same person, merge instead of naming twice.
              </span>
              <Button type="button" className="button small primary" onClick={() => mergeInto(taken)}>
                Merge into {taken.name}
              </Button>
            </div>
          )}

          {card.same_as.length > 0 && (
            <div className="collection name-same-list">
              <span className="field-label">Also the same person? They get the same name.</span>
              {card.same_as.map((s) => (
                <label key={s.id} className={`check-label bento-toggle-pill name-same-row${together.has(s.id) ? " is-on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={together.has(s.id)}
                    onChange={() => setTogether((t) => { const n = new Set(t); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n; })}
                  />
                  {s.face_id ? <span className="name-same-avatar"><FacePortrait id={s.face_id} /></span> : null}
                  <span>{s.name} · {number(s.faces ?? 0)} faces · {pct(s.similarity)} alike</span>
                </label>
              ))}
            </div>
          )}

          <ErrorNotice error={action.error} />
          <div className="quick-review-actions name-actions-row">
            <Button type="button" className="button primary" disabled={action.busy || !name.trim()} onClick={save}>
              <Icon name="check" size={16} />
              Save name
              <kbd>Enter</kbd>
            </Button>
            <Button type="button" className="button" disabled={action.busy} onClick={skip}>
              Skip
              <kbd>S</kbd>
            </Button>
            <span className="inline-actions">
              <Button type="button" className="icon-button" aria-label="Previous" onClick={onPrev} disabled={position <= 1}>
                <Icon name="chevronLeft" size={18} />
              </Button>
              <Button type="button" className="icon-button" aria-label="Next" onClick={onNext} disabled={position >= count}>
                <Icon name="chevronRight" size={18} />
              </Button>
            </span>
          </div>
          <p className="review-shortcut-list muted small-text">
            <span><kbd>Enter</kbd> save</span>
            <span><kbd>S</kbd> skip</span>
            <span><kbd>M</kbd> merge suggestion</span>
            <span><kbd>←</kbd> <kbd>→</kbd> move</span>
            <span><kbd>Ctrl/⌘+Z</kbd> undo</span>
          </p>
        </div>
      </div>

      {merging && <MergePlanDialog merges={merging} onClose={() => setMerging(null)}
        onDone={() => { setMerging(null); refreshData(); onDone(false); }} />}
    </article>
  );
}
