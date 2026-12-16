import { MediaFilterRail } from "../components/MediaFilterRail";
import { ReviewPage, FacePortrait } from "../components/review/ReviewPage";
import { Button } from "@/components/primitives/button";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { mutate, number, request, type ApiError } from "../api";
import { undoAudit, undoAudits } from "../audit";
import { useAction, useApp } from "../context";
import { Icon } from "../components/Icon";
import { Dialog, Empty, ErrorNotice, GallerySkeleton } from "../components/ui";
import { useViewer } from "../contexts/ViewerContext";
import { refreshData } from "../hooks";

interface PersonRef { id: number; name: string; face_id: number | null; similarity?: number }
interface Base {
  key: number; face_ids: number[]; faces: number; media: number; media_ids: number[]; appearances?: number;
  dates: number; date_from: string | null; date_to: string | null; cohesion: number; min_similarity: number;
  weak_share: number; sample_face_ids: number[]; reasons: string[];
}
interface IsThisItem extends Base { similarity: number; runner_up: PersonRef | null; margin: number }
interface IsThisPerson { person: PersonRef; items: IsThisItem[]; faces: number; media: number; best: number }
interface Group extends Base { appearances: number; closest: PersonRef | null; confidence: "clear" | "likely" | "uncertain" }
interface Stats { unassigned_faces: number; is_this_people: number; is_this_faces: number; recurring_groups: number; recurring_faces: number; clear_groups: number }
interface Section<T> { stats: Stats; is_this?: T[]; is_this_total?: number; groups?: T[]; groups_total?: number }

type Tab = "is_this" | "groups";
const PAGE = 20;
const pct = (v: number) => `${Math.round(v * 100)}%`;

function usePaged<T>(section: Tab, version: number) {
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<Stats | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => { setPage(1); }, [section, version]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    request<Section<T>>(`/unknown-people?section=${section}&page=${page}&limit=${PAGE}`)
      .then((data) => {
        if (!live) return;
        const got = (section === "is_this" ? data.is_this : data.groups) ?? [];
        setItems((current) => (page === 1 ? got : [...current, ...got]));
        setTotal((section === "is_this" ? data.is_this_total : data.groups_total) ?? 0);
        setStats(data.stats);
        setError("");
      })
      .catch((cause) => live && setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [section, page, version]);
  return { items, total, stats, loading, error, more: () => setPage((p) => p + 1), hasMore: items.length < total };
}

/** Unknown faces: first the ones that may be someone you have ("Is this …?"), then recurring unknown people. */
export function UnknownPeople() {
  const [tab, setTab] = useState<Tab>("is_this");
  const [version, setVersion] = useState(0);
  const reload = () => { setVersion((v) => v + 1); refreshData(); };
  const isThis = usePaged<IsThisPerson>("is_this", version);
  const groups = usePaged<Group>("groups", version);
  const stats = isThis.stats ?? groups.stats;
  const [bulk, setBulk] = useState(false);
  const statsPills = stats ? (
    <div className="photos-hero-stats" aria-label="Unknown faces summary">
      <span className="photos-stat-pill">
        <strong>{number(stats.unassigned_faces)}</strong>
        <span>unknown faces</span>
      </span>
      <span className="photos-stat-pill">
        <strong>{number(stats.is_this_faces ?? 0)}</strong>
        <span>may match {number(stats.is_this_people ?? 0)} people</span>
      </span>
      <span className="photos-stat-pill">
        <strong>{number(stats.recurring_groups ?? 0)}</strong>
        <span>recurring groups</span>
      </span>
    </div>
  ) : undefined;

  const actions = tab === "groups" ? (
    <Button
      type="button"
      className="button small primary"
      disabled={!stats?.clear_groups}
      onClick={() => setBulk(true)}
      title={stats?.clear_groups ? undefined : "No group meets the conservative “clear” bar right now"}
    >
      <Icon name="people" size={14} />
      Create all clear groups ({number(stats?.clear_groups ?? 0)})
    </Button>
  ) : (
    <Link className="button small" to="/people">
      <Icon name="people" size={15} />
      People
    </Link>
  );

  return (
    <ReviewPage
      className="review-hub-page"
      title="Unknown faces"
      stats={statsPills}
      action={actions}
      rail={
        <MediaFilterRail
          label="Unknown face categories"
          selected={tab}
          choices={[
            { key: "is_this", label: `Is this…?${stats ? " · " + number(stats.is_this_people) : ""}`, icon: "people" },
            { key: "groups", label: `Recurring unknown${stats ? " · " + number(stats.recurring_groups) : ""}`, icon: "layers" },
          ]}
          onSelect={key => setTab(key === "groups" ? "groups" : "is_this")}
        />
      }
    >
      {tab === "is_this" && (
        <>
          <ErrorNotice error={isThis.error} retry={reload} />
          {isThis.loading && !isThis.items.length && <GallerySkeleton label="Looking at unknown faces" />}
          {!isThis.loading && !isThis.items.length && !isThis.error && (
            <Empty icon="people" title="Nothing to ask" description="No unknown face looks like someone you already have." />
          )}
          <div className="collection unknown-list">
            {isThis.items.map((p) => <IsThisCard key={p.person.id} data={p} onChanged={reload} />)}
          </div>
          {isThis.hasMore && (
            <div className="unknown-more-row">
              <Button type="button" className="button" disabled={isThis.loading} onClick={isThis.more}>Show more</Button>
            </div>
          )}
        </>
      )}

      {tab === "groups" && (
        <>
          <ErrorNotice error={groups.error} retry={reload} />
          {groups.loading && !groups.items.length && <GallerySkeleton label="Grouping unknown faces" />}
          {!groups.loading && !groups.items.length && !groups.error && (
            <Empty icon="people" title="No recurring unknown people" description="Unknown faces that appear in at least two different moments show up here." />
          )}
          <div className="collection unknown-list">
            {groups.items.map((g) => <GroupCard key={g.key} group={g} onChanged={reload} />)}
          </div>
          {groups.hasMore && (
            <div className="unknown-more-row">
              <Button type="button" className="button" disabled={groups.loading} onClick={groups.more}>Show more</Button>
            </div>
          )}
        </>
      )}
      {bulk && <BulkDialog onClose={() => setBulk(false)} onDone={() => { setBulk(false); reload(); }} />}
    </ReviewPage>
  );
}

function Faces({ ids, picked, onToggle }: { ids: number[]; picked?: Set<number>; onToggle?: (id: number) => void }) {
  return (
    <div className={onToggle ? "unknown-group-faces" : "unknown-face-samples"}>
      {ids.map(id => onToggle ? (
        <button
          key={id}
          type="button"
          className={`unknown-face-toggle${picked?.has(id) ? "" : " wrong"}`}
          aria-pressed={picked?.has(id)}
          aria-label={`Include face ${id}`}
          onClick={() => onToggle(id)}
        >
          <FacePortrait id={id} />
        </button>
      ) : (
        <span key={id}><FacePortrait id={id} /></span>
      ))}
    </div>
  );
}

function IsThisCard({ data, onChanged }: { data: IsThisPerson; onChanged: () => void }) {
  const action = useAction();
  const { pushUndo } = useApp();
  const viewer = useViewer();
  // Items (a video appearance or a photo face) you agree with; all start ticked except unsure ones.
  const [picked, setPicked] = useState<Set<number>>(() => new Set(data.items.filter((i) => i.margin >= 0.07 || !i.runner_up).map((i) => i.key)));
  const [problem, setProblem] = useState<string>("");
  const chosen = data.items.filter((i) => picked.has(i.key));
  const faces = chosen.flatMap((i) => i.face_ids);
  const toggle = (key: number) => setPicked((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const yes = () => void action.run(async () => {
    try {
      const r = await mutate<{ audit_id: number }>("/unknown-people/assign", { face_ids: faces, person_id: data.person.id });
      pushUndo(`${number(faces.length)} faces confirmed as ${data.person.name}`, undoAudit(r.audit_id));
      onChanged();
    } catch (cause) {
      const detail = (cause as ApiError).detail as { conflicts?: { face_id: number; reason: string }[] } | undefined;
      if (detail?.conflicts) {
        const bad = new Set(detail.conflicts.map((c) => c.face_id));
        setPicked((s) => new Set([...s].filter((k) => !data.items.find((i) => i.key === k)?.face_ids.some((f) => bad.has(f)))));
        setProblem(`${detail.conflicts.length} face(s) can't be ${data.person.name} (${detail.conflicts[0].reason}); they were unticked.`);
        return;
      }
      throw cause;
    }
  }, undefined, false);
  const no = (items: IsThisItem[]) => void action.run(async () => {
    const ids = items.flatMap((i) => i.face_ids);
    const r = await mutate<{ audit_id: number | null }>("/unknown-people/not-person", { face_ids: ids, person_id: data.person.id });
    if (r.audit_id) pushUndo(`${number(ids.length)} faces are not ${data.person.name}`, undoAudit(r.audit_id));
    onChanged();
  }, undefined, false);
  return (
    <article className="quick-review unknown-match unknown-match-card">
      <header className="quick-review-head">
        <Link to={`/people/${data.person.id}`} className="same-person-side">
          <FacePortrait id={data.person.face_id} />
          <span>
            <strong>Is this {data.person.name}?</strong>
            <small>{number(data.faces)} unknown faces in {number(data.media)} photos/videos · up to {pct(data.best)} alike</small>
          </span>
        </Link>
        <div className="quick-review-actions">
          <Button type="button" className="button small primary" disabled={action.busy || !chosen.length} onClick={yes}>
            <Icon name="check" size={14} />
            Yes, {chosen.length === data.items.length ? "all" : `${chosen.length} of ${data.items.length}`}
          </Button>
          <Button type="button" className="button small" disabled={action.busy} onClick={() => no(data.items)}>
            No, none of them
          </Button>
        </div>
      </header>
      <ErrorNotice error={problem || action.error} />
      <div className="unknown-candidates">
        {data.items.map((item) => (
          <div key={item.key} className="unknown-candidate">
            <label className="check-label">
              <input
                type="checkbox"
                checked={picked.has(item.key)}
                onChange={() => toggle(item.key)}
                aria-label={`Include match ${item.key}, ${pct(item.similarity)} alike`}
              />
              <span className="badge">{pct(item.similarity)}</span>
            </label>
            <Faces ids={item.sample_face_ids.slice(0, 4)} />
            <div className="unknown-candidate-copy">
              <small>
                {item.faces === 1 ? "1 face" : `${number(item.faces)} faces`}
                {item.media > 1 ? ` · ${item.media} photos/videos` : ""}
                {item.runner_up ? ` · ${item.runner_up.name} ${pct(item.runner_up.similarity ?? 0)}` : ""}
              </small>
              {item.reasons.slice(1).length > 0 && <small className="muted">{item.reasons.slice(1).join(" ")}</small>}
            </div>
            <span className="inline-actions">
              <Button
                type="button"
                className="icon-button"
                title="View the photo or video"
                aria-label="View"
                onClick={() => viewer.openIds(item.media_ids, item.media_ids[0])}
              >
                <Icon name="eye" size={15} />
              </Button>
              <Button
                type="button"
                className="icon-button"
                title={`Not ${data.person.name}`}
                aria-label={`Not ${data.person.name}`}
                disabled={action.busy}
                onClick={() => no([item])}
              >
                <Icon name="close" size={15} />
              </Button>
            </span>
          </div>
        ))}
      </div>
    </article>
  );
}

function GroupCard({ group, onChanged }: { group: Group; onChanged: () => void }) {
  const action = useAction();
  const { pushUndo } = useApp();
  const viewer = useViewer();
  const [picked, setPicked] = useState<Set<number>>(() => new Set(group.face_ids));
  const [name, setName] = useState("");
  const [problem, setProblem] = useState("");
  const faces = group.face_ids.filter((f) => picked.has(f));
  const toggle = (id: number) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const create = () => void action.run(async () => {
    try {
      const r = await mutate<{ audit_id: number; person_id: number }>("/unknown-people/create-person", { face_ids: faces, name: name.trim() || null });
      pushUndo(`Created ${name.trim() || `Person ${r.person_id}`} from ${number(faces.length)} faces`, undoAudit(r.audit_id));
      onChanged();
    } catch (cause) {
      const detail = (cause as ApiError).detail as { code?: string; person?: { name: string } } | undefined;
      if (detail?.code === "name_taken") { setProblem(`“${detail.person?.name}” already exists. Use “This is ${detail.person?.name}” instead, or choose another name.`); return; }
      throw cause;
    }
  }, undefined, false);
  const assign = (person: PersonRef) => void action.run(async () => {
    const r = await mutate<{ audit_id: number }>("/unknown-people/assign", { face_ids: faces, person_id: person.id });
    pushUndo(`${number(faces.length)} faces added to ${person.name}`, undoAudit(r.audit_id));
    onChanged();
  }, undefined, false);
  const dismiss = () => void action.run(async () => {
    const r = await mutate<{ audit_id: number | null }>("/unknown-people/dismiss", { face_ids: group.face_ids });
    if (r.audit_id) pushUndo("Hidden: not a recurring person", undoAudit(r.audit_id));
    onChanged();
  }, undefined, false);
  const label = { clear: "Clear", likely: "Likely one person", uncertain: "Uncertain" }[group.confidence];
  const dateRange = group.date_from
    ? `${group.date_from.slice(0, 7)}${group.date_to && group.date_to.slice(0, 7) !== group.date_from.slice(0, 7) ? ` – ${group.date_to.slice(0, 7)}` : ""}`
    : "";
  return (
    <article className="quick-review unknown-group-card">
      <header className="quick-review-head">
        <div className="unknown-group-meta">
          <span className={`badge badge-${group.confidence}`}>{label}</span>
          <span className="muted small-text">
            {group.appearances} moments · {number(group.faces)} faces{dateRange ? ` · ${dateRange}` : ""}
          </span>
        </div>
        <Button
          type="button"
          className="icon-button"
          title="View the photos/videos"
          aria-label={`View media for ${label}`}
          onClick={() => viewer.openIds(group.media_ids, group.media_ids[0])}
        >
          <Icon name="eye" size={15} />
        </Button>
      </header>
      <Faces ids={group.face_ids.slice(0, 16)} picked={picked} onToggle={toggle} />
      {group.reasons.length > 0 && (
        <ul className="unknown-reasons" aria-label="Grouping reasons">
          {group.reasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
      )}
      <ErrorNotice error={problem || action.error} />
      <form
        className="collection-filters unknown-group-form"
        onSubmit={event => {
          event.preventDefault();
          if (faces.length && !action.busy) create();
        }}
      >
        <label className="field">
          <span className="sr-only">Name for this person</span>
          <input value={name} onChange={event => setName(event.target.value)} placeholder="Name (optional)" />
        </label>
        <Button type="submit" className="button small primary" disabled={action.busy || faces.length < 1}>
          Create person ({faces.length})
        </Button>
        {group.closest && group.closest.similarity !== undefined && group.closest.similarity >= 0.4 && (
          <Button type="button" className="button small" disabled={action.busy || !faces.length} onClick={() => assign(group.closest!)}>
            This is {group.closest.name} ({pct(group.closest.similarity)})
          </Button>
        )}
        <Button type="button" className="button small ghost" disabled={action.busy} onClick={dismiss}>
          Not a recurring person
        </Button>
      </form>
    </article>
  );
}

interface BulkPreview { groups: Group[]; group_count: number; face_count: number }

function BulkDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const action = useAction();
  const { pushUndo, notify } = useApp();
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [error, setError] = useState("");
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  useEffect(() => {
    request<BulkPreview>("/unknown-people/bulk-preview").then(setPreview).catch((c) => setError(c instanceof Error ? c.message : String(c)));
  }, []);
  const kept = preview?.groups.filter((g) => !excluded.has(g.key)) ?? [];
  const faces = kept.reduce((n, g) => n + g.faces, 0);
  return (
    <Dialog open onClose={onClose} title="Create all clear groups?" className="search-person-dialog" busy={action.busy}>
      <div className="dialog-body">
        <ErrorNotice error={error || action.error} />
        {!preview && !error && <p className="muted">Preparing the preview…</p>}
        {preview && <>
          <p><strong>{kept.length}</strong> new people from <strong>{number(faces)}</strong> faces. Only groups that meet the conservative
            “clear” bar are listed; uncertain or conflicting groups are never included. A verified backup of the database is taken
            first, and every person created is a separate step you can undo.</p>
          <div className="collection">
            {preview.groups.map((g) => (
              <label key={g.key} className="check-label">
                <input type="checkbox" checked={!excluded.has(g.key)}
                  onChange={() => setExcluded((s) => { const n = new Set(s); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })} />
                <Faces ids={g.sample_face_ids.slice(0, 5)} />
                <small>{g.appearances} moments · {g.faces} faces · {pct(g.cohesion)} alike</small>
              </label>
            ))}
          </div>
        </>}
      </div>
      <div className="dialog-footer">
        <Button type="button" className="button" onClick={onClose} disabled={action.busy}>Cancel</Button>
        <Button type="button" className="button primary" disabled={action.busy || !kept.length}
          onClick={() => void action.run(async () => {
            const r = await mutate<{ created: { audit_id: number }[]; skipped: unknown[]; backup: string }>(
              "/unknown-people/create-all", { groups: kept.map((g) => g.face_ids) });
            pushUndo(`Created ${r.created.length} people`, undoAudits(r.created.map((c) => c.audit_id)));
            notify(`${r.created.length} people created${r.skipped.length ? `, ${r.skipped.length} skipped (changed meanwhile)` : ""}. Backup saved first.`);
            onDone();
          }, undefined, false)}>
          {action.busy ? "Creating…" : `Back up and create ${kept.length}`}
        </Button>
      </div>
    </Dialog>
  );
}
