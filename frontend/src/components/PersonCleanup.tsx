import { Button } from "@/components/primitives/button";
import { MediaFilterRail } from "./MediaFilterRail";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { mutate, number } from "../api";
import { undoAudit, undoAudits, type Audited } from "../audit";
import { useAction, useApp } from "../context";
import { refreshData, useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import { Icon } from "./Icon";
import { ConfirmDialog, ErrorNotice, GallerySkeleton } from "./ui";
import { MergePlanDialog } from "./MergePreview";

interface Group {
  kind: "main" | "group" | "loose";
  count: number;
  confirmed: number;
  face_ids: number[];
  sample: number[];
  inner: number;
  to_main: number;
  suggest: { person_id: number; name: string; similarity: number; face_count: number } | null;
  /** Where the group fits best (highest similarity; near-ties go to the person with more faces). */
  best?: Candidate | null;
  candidates?: Candidate[];
  /** About as close to this person as to the best match: decide by hand. */
  close_call?: boolean;
}
interface Candidate { person_id: number; name: string; similarity: number; face_count: number; here: boolean }
interface Match { person_id: number; name: string; face_count: number; similarity: number; sample: number[]; mutual?: boolean }
interface MergeItem {
  audit_id: number; at: string; by: "auto" | "you"; source_id: number | null; source_name: string | null;
  faces: number; still_here: number; sample: number[]; similarity: number | null;
}

/** How alike two sets of faces look, in words (cosine of the group centres on this face model). */
export type CheckTab = "inside" | "elsewhere" | "merged";
type Tab = CheckTab;

function likeness(value: number) {
  if (value >= 0.6) return { label: "Looks like the same person", tone: "good" };
  if (value >= 0.45) return { label: "Might be the same person", tone: "maybe" };
  return { label: "Likely someone else", tone: "bad" };
}
const SUGGEST_FLOOR = 0.45;

/**
 * Person clean-up: find other people inside this person and split them out, and review (and undo)
 * the people that were merged into it. Every change is audited and can be undone.
 */
/** What "Check this person" looked like for a person (open, tab, ticks, scroll), kept for this
 *  browser tab so opening someone from the list and coming back returns to the same place. */
type SavedCheck = { open: boolean; tab: Tab; picked: number[] | null; scroll: number | null };
const savedKey = (personId: number) => `check-person:${personId}`;
function readSaved(personId: number): SavedCheck | null {
  try { return JSON.parse(sessionStorage.getItem(savedKey(personId)) || "null"); } catch { return null; }
}
function writeSaved(personId: number, value: SavedCheck) {
  try { sessionStorage.setItem(savedKey(personId), JSON.stringify(value)); } catch { /* private mode: nothing kept */ }
}

export function PersonCleanup({ personId, name, onChanged, startTab, title = "Check this person" }: {
  personId: number; name: string; onChanged: () => void;
  /** Open on this tab when nothing was kept for the person yet (the Check people page). */
  startTab?: Tab;
  title?: string;
}) {
  const [open, setOpen] = useState(() => readSaved(personId)?.open ?? !!startTab);
  const [tab, setTab] = useState<Tab>(() => readSaved(personId)?.tab ?? startTab ?? "inside");
  const groups = useResource<{ faces: number; groups: Group[] }>(open ? `/people/${personId}/groups` : null);
  const merges = useResource<{ items: MergeItem[] }>(`/people/${personId}/merges`);
  const action = useAction();
  const { pushUndo } = useApp();
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [undoing, setUndoing] = useState<MergeItem | null>(null);
  const [sortAll, setSortAll] = useState(false);
  // The same person split across other people: pick them, merge all into the one with most faces.
  const matches = useResource<{ me: { person_id: number; face_count: number }; items: Match[] }>(open ? `/people/${personId}/matches` : null);
  const [picked, setPicked] = useState<Set<number>>(() => new Set(readSaved(personId)?.picked ?? []));
  const [mergeAll, setMergeAll] = useState(false);
  const navigate = useNavigate();
  // The same component stays mounted when going from one person to another: load that person's state.
  const restoring = useRef<SavedCheck | null>(readSaved(personId));
  const shownFor = useRef(personId);
  useEffect(() => {
    if (shownFor.current === personId) return;
    shownFor.current = personId;
    const saved = readSaved(personId);
    restoring.current = saved;
    setOpen(saved?.open ?? !!startTab);
    setTab(saved?.tab ?? startTab ?? "inside");
    setPicked(new Set(saved?.picked ?? []));
  }, [personId, startTab]);
  useEffect(() => {   // clear look-alikes (60%+) start ticked, unless you already ticked some yourself
    if (!matches.data) return;
    const saved = restoring.current;
    const present = new Set(matches.data.items.map(m => m.person_id));
    if (saved?.picked) setPicked(new Set(saved.picked.filter(id => present.has(id))));
    else setPicked(new Set(matches.data.items.filter(m => m.similarity >= 0.6 && m.mutual !== false).map(m => m.person_id)));
  }, [matches.data]);
  useEffect(() => {
    writeSaved(personId, { open, tab, picked: matches.data ? [...picked] : (restoring.current?.picked ?? null),
      scroll: restoring.current?.scroll ?? null });
    if (matches.data && restoring.current) restoring.current = { ...restoring.current, picked: [...picked] };
  }, [personId, open, tab, picked, matches.data]);
  // Back from a person opened in the list: return to where the list was.
  useEffect(() => {
    const scroll = restoring.current?.scroll;
    if (scroll == null || !open) return;
    if (tab === "elsewhere" && !matches.data) return;
    if (tab === "inside" && !groups.data) return;
    window.requestAnimationFrame(() => window.scrollTo({ top: scroll }));
    restoring.current = { ...restoring.current!, scroll: null };
    writeSaved(personId, { open, tab, picked: [...picked], scroll: null });
  }, [open, tab, matches.data, groups.data, personId, picked]);
  const rememberScroll = () => {
    const saved = { open, tab, picked: [...picked], scroll: window.scrollY };
    writeSaved(personId, saved);
  };
  const chosen = (matches.data?.items ?? []).filter(m => picked.has(m.person_id));
  const meCount = matches.data?.me.face_count ?? 0;
  const biggest = chosen.reduce<{ id: number; name: string; count: number }>(
    (best, m) => m.face_count > best.count ? { id: m.person_id, name: m.name, count: m.face_count } : best,
    { id: personId, name, count: meCount });

  const split = (group: Group, targetId: number | null, label: string) => void action.run(async () => {
    const result = await mutate<Audited & { person_id: number }>(`/people/${personId}/split-group`,
      { face_ids: group.face_ids, target_id: targetId });
    pushUndo(label, undoAudit(result.audit_id));
    groups.reload(); merges.reload(); onChanged(); refreshData();
  }, targetId === null ? "Moved into a new person." : "Moved.");

  /** "Belongs here" / "Keep": saved on the server, so the group is not offered again; undoable. */
  const keep = (group: Group, key: string) => {
    setKept(current => new Set(current).add(key));          // the card goes at once
    void action.run(async () => {
      const result = await mutate<Audited & { kept: number; confirmed: number }>(`/people/${personId}/keep-group`, { face_ids: group.face_ids });
      pushUndo(`Kept ${group.count} faces in ${name}`, undoAudit(result.audit_id));
      groups.reload(); onChanged();
    }, `Kept ${group.count} faces in ${name}.`).then(ok => {
      if (!ok) setKept(current => { const next = new Set(current); next.delete(key); return next; });   // failed: show it again
    });
  };
  const others = (groups.data?.groups ?? []).filter(g => g.kind !== "main" && !kept.has(g.face_ids.slice(0, 3).join(",")));
  // Groups whose best home is another person: what "move every group to its best match" does.
  const moves = others.filter(g => g.best && !g.best.here && !g.close_call);
  const main = groups.data?.groups.find(g => g.kind === "main");
  const mergeItems = merges.data?.items ?? [];
  const suspicious = mergeItems.filter(m => m.similarity !== null && m.similarity < SUGGEST_FLOOR).length;

  const matchItems = matches.data?.items ?? [];
  const tabs: { key: Tab; label: string; short: string; count: number | null }[] = [
    { key: "inside", label: "Others inside", short: "Inside", count: groups.data ? others.length : null },
    { key: "elsewhere", label: "Same person elsewhere", short: "Elsewhere", count: matches.data ? matchItems.length : null },
    { key: "merged", label: "Merged in", short: "Merged", count: merges.data ? mergeItems.length : null },
  ];
  const show = (key: Tab) => { setTab(key); setOpen(true); };
  const strip = (ids: number[], total?: number, size = 5) => (
    <span className="pc-strip">
      {ids.slice(0, size).map(id => <img key={id} src={faceThumb(id)} alt="" loading="lazy" />)}
      {total !== undefined && total > Math.min(size, ids.length) && <span className="pc-more">+{number(total - Math.min(size, ids.length))}</span>}
    </span>
  );

  const headingId = useId();
  return (
    <section className="pc pc-compact" aria-labelledby={headingId}>
      <header className="pc-head">
        <h2 id={headingId}>{title}</h2>
        <MediaFilterRail label="Profile checks" selected={open ? tab : ""} choices={tabs.map(item => ({
          key: item.key,
          label: item.short + (item.count === null ? "" : ` (${number(item.count)})`),
          accessibleLabel: item.label + (item.count === null ? "" : ` (${number(item.count)})`),
          icon: item.key === "merged" ? "merge" : "people",
        }))} onSelect={key => {
          if (open && key === tab) setOpen(false);
          else show(key as Tab);
        }} />
      </header>

      {open && tab === "inside" && (
        <div className="pc-panel">
          {groups.loading && <GallerySkeleton label="Comparing face groups" />}
          {groups.error && <ErrorNotice error={groups.error} retry={groups.reload} />}
          {main && (
            <div className="pc-row pc-row-main">
              {strip(main.sample, main.count, 6)}
              <span className="pc-row-text"><strong>Main group · {number(main.count)}</strong><small>{number(main.confirmed)} confirmed · who {name} mostly is</small></span>
            </div>
          )}
          {groups.data && !others.length && <p className="pc-ok"><Icon name="check" size={16} />No other people found inside {name}.</p>}
          {moves.length > 1 && (
            <div className="pc-bar">
              <span><strong>{number(moves.length)} groups</strong> fit someone else better</span>
              <Button className="button small primary" disabled={action.busy} onClick={() => setSortAll(true)}>
                <Icon name="merge" size={14} />Move all to best match</Button>
            </div>
          )}
          <div className="pc-list">
            {others.map(group => {
              const look = likeness(group.to_main);
              const key = group.face_ids.slice(0, 3).join(",");
              const suggestion = group.suggest && group.suggest.similarity >= SUGGEST_FLOOR ? group.suggest : null;
              const also = (group.candidates ?? []).filter(c => c.person_id !== group.best?.person_id).slice(0, 3)
                .map(c => `${c.here ? `${name} (here)` : c.name} ${Math.round(c.similarity * 100)}%`).join(" · ");
              return (
                <article key={key} className={`pc-row pc-${look.tone}`}>
                  {strip(group.sample, group.count)}
                  <span className="pc-row-text">
                    <strong>{number(group.count)} {group.kind === "loose" ? "loose faces" : "faces"}
                      <span className={`pc-pill pc-pill-${look.tone}`}>{Math.round(group.to_main * 100)}% like {name}</span></strong>
                    <small title={also ? `Also close: ${also}` : undefined}>
                      {group.best
                        ? group.best.here ? <>Best match: <b>{name} (here)</b></>
                          : <>Best: <Link to={`/people/${group.best.person_id}`} onClick={rememberScroll}>{group.best.name}</Link> {Math.round(group.best.similarity * 100)}%</>
                        : "Fits nobody: a new person?"}
                      {group.close_call && <span className="pc-warn"> · close call</span>}
                    </small>
                  </span>
                  <span className="pc-row-actions">
                    {group.best && !group.best.here && (
                      <Button className="button small primary" disabled={action.busy} title={`Move ${group.count} faces to ${group.best.name}`}
                        onClick={() => split(group, group.best!.person_id, `Moved ${group.count} faces to ${group.best!.name}`)}>
                        <Icon name="arrow" size={14} />Move</Button>
                    )}
                    {group.best?.here && (
                      <Button className="button small primary" onClick={() => keep(group, key)} disabled={action.busy}>
                        <Icon name="check" size={14} />Belongs here</Button>
                    )}
                    {suggestion && suggestion.person_id !== group.best?.person_id && (
                      <Button className="button small" disabled={action.busy}
                        onClick={() => split(group, suggestion.person_id, `Moved ${group.count} faces to ${suggestion.name}`)}>
                        To {suggestion.name}</Button>
                    )}
                    <Button className="button small pc-icon-btn" disabled={action.busy} title="Make these faces a new person"
                      aria-label="Make these faces a new person"
                      onClick={() => split(group, null, `Split ${group.count} faces out of ${name}`)}>
                      <Icon name="people" size={14} /><span className="pc-btn-label">New</span></Button>
                    {!group.best?.here && <Button className="button small ghost" disabled={action.busy} onClick={() => keep(group, key)}>Keep</Button>}
                  </span>
                </article>
              );
            })}
          </div>
          {groups.data && others.length > 0 && <p className="pc-muted pc-note">"New" also marks the two as different people. Every step can be undone.</p>}
        </div>
      )}

      {open && tab === "elsewhere" && (
        <div className="pc-panel">
          {matches.loading && <GallerySkeleton label="Finding similar people" />}
          <ErrorNotice error={matches.error} retry={matches.reload} />
          {matches.data && !matchItems.length && <p className="pc-ok"><Icon name="check" size={16} />Nobody else looks like {name}.</p>}
          {chosen.length > 0 && (
            <div className="pc-bar">
              <span><strong>{number(chosen.length + 1)} people → {biggest.name}</strong> · {number(meCount + chosen.reduce((sum, m) => sum + m.face_count, 0))} faces (most faces stays)</span>
              <Button className="button small primary" disabled={action.busy} onClick={() => setMergeAll(true)}>
                <Icon name="merge" size={14} />Merge {number(chosen.length)}</Button>
            </div>
          )}
          <div className="pc-list">
            {matchItems.map(m => {
              const look = likeness(m.similarity);
              return (
                <div key={m.person_id} className={`pc-row pc-row-pick${picked.has(m.person_id) ? " is-picked" : ""}`}>
                  <label className="pc-row-pick-label">
                    <input type="checkbox" checked={picked.has(m.person_id)} onChange={() => setPicked(current => {
                      const next = new Set(current); if (next.has(m.person_id)) next.delete(m.person_id); else next.add(m.person_id); return next;
                    })} />
                    {strip(m.sample, m.face_count)}
                    <span className="pc-row-text">
                      <strong>{m.name}</strong>
                      <small><em className={`pc-text-${look.tone}`}>{look.label} · {Math.round(m.similarity * 100)}%</em> · {number(m.face_count)} faces
                        {m.mutual && <span className="pc-mutual" title="This person is also closest to them"> · two-way match</span>}</small>
                    </span>
                  </label>
                  <Link className="pc-open" to={`/people/${m.person_id}`} onClick={() => rememberScroll()}>Open</Link>
                </div>
              );
            })}
          </div>
          {matchItems.length > 0 && <p className="pc-muted pc-note">Everyone at least 20% alike (by their closest faces), closest first. Only clear matches start ticked;
            open or tick the ones that are really {name}: they become one person under whoever has the most faces.</p>}
        </div>
      )}

      {open && tab === "merged" && (
        <div className="pc-panel">
          <ErrorNotice error={merges.error} retry={merges.reload} />
          {merges.loading && <GallerySkeleton label="Loading merge history" />}
          {merges.data && !mergeItems.length && <p className="pc-ok"><Icon name="check" size={16} />Nobody was merged into {name}.</p>}
          {suspicious > 0 && <p className="pc-bar"><span className="pc-pill pc-pill-bad">{suspicious} look wrong</span> merges that look unlike {name}</p>}
          <div className="pc-list">
            {mergeItems.map(item => {
              const look = item.similarity === null ? null : likeness(item.similarity);
              return (
                <div key={item.audit_id} className={`pc-row${look ? ` pc-${look.tone}` : ""}`}>
                  {strip(item.sample, item.faces, 4)}
                  <span className="pc-row-text">
                    <strong>{item.source_name || `Person ${item.source_id}`} · {number(item.faces)}</strong>
                    <small>{item.by === "auto" ? "Auto" : "You"} · {new Date(item.at.replace(" ", "T") + "Z").toLocaleDateString(undefined, { dateStyle: "medium" })}
                      {look && <> · <em className={`pc-text-${look.tone}`}>{Math.round(item.similarity! * 100)}%</em></>}
                      {item.still_here === 0 ? " · moved elsewhere" : item.still_here < item.faces ? ` · ${number(item.still_here)} still here` : ""}</small>
                  </span>
                  {item.still_here > 0 && <span className="pc-row-actions"><Button className="button small" disabled={action.busy} onClick={() => setUndoing(item)}>
                    <Icon name="restore" size={14} />Undo</Button></span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {mergeAll && (
        <MergePlanDialog
          title={`Merge ${number(chosen.length)} ${chosen.length === 1 ? "person" : "people"} into ${biggest.name}?`}
          merges={[{ id: personId, display_name: name }, ...chosen.map(m => ({ id: m.person_id, display_name: m.name }))]
            .filter(p => p.id !== biggest.id)
            .map(p => ({ source: p, target: { id: biggest.id, display_name: biggest.name } }))}
          matchesFor={{ personId, personIds: chosen.map(m => m.person_id) }}
          onClose={() => setMergeAll(false)}
          onDone={(target) => {
            setMergeAll(false);
            refreshData();
            if (target !== personId) navigate(`/people/${target}`);
            else { matches.reload(); merges.reload(); groups.reload(); onChanged(); }
          }} />
      )}
      <ConfirmDialog open={sortAll} onClose={() => setSortAll(false)}
        title={`Move ${number(moves.length)} ${moves.length === 1 ? "group" : "groups"} to their best match?`}
        description={moves.map(g => `${number(g.count)} faces → ${g.best!.name} (${Math.round(g.best!.similarity * 100)}%)`).join(" · ")
          + ". Each move is a separate step you can undo."}
        label="Move them" danger={false}
        onConfirm={async () => {
          const done: number[] = [];
          let faces = 0;
          try {
            for (const group of moves) {
              const result = await mutate<Audited & { person_id: number }>(`/people/${personId}/split-group`,
                { face_ids: group.face_ids, target_id: group.best!.person_id });
              done.push(result.audit_id);
              faces += group.count;
            }
          } finally {
            // Even if one move fails, the ones that went through stay undoable together.
            if (done.length) pushUndo(`Moved ${number(faces)} faces from ${name} to their best matches`, undoAudits(done));
          }
          groups.reload(); merges.reload(); onChanged(); refreshData();
        }} success="Groups moved to their best match." />
      <ConfirmDialog open={undoing !== null} onClose={() => setUndoing(null)}
        title={`Separate ${undoing?.source_name || `Person ${undoing?.source_id}`} from ${name} again?`}
        description="The faces that came in with this merge go back to their own person. Faces you changed since then stay where they are."
        label="Undo merge" danger={false}
        onConfirm={async () => {
          if (!undoing) return;
          await mutate(`/audit/${undoing.audit_id}/undo`);
          merges.reload(); groups.reload(); onChanged();
        }} success="Merge undone." />
    </section>
  );
}
