import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { mutate, number, request } from "../api";
import { undoAudits } from "../audit";
import { useAction, useApp } from "../context";
import { refreshData, useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import { Dialog, ErrorNotice, GallerySkeleton, Thumbnail } from "./ui";

export interface MergeSide {
  id: number; name: string | null; display_name: string; face_id: number | null;
  faces: number; media: number; photos: number; videos: number; confirmed_by_you: number;
  date_from: string | null; date_to: string | null; sample_face_ids: number[];
}
export interface MergeConflict {
  code: string; level: "red" | "orange"; title: string; detail: string; count?: number;
  samples?: { media_id: number; face_ids: number[] }[]; face_ids?: number[];
}
export interface MergePreviewData {
  similarity: number | null; confidence: "high" | "medium" | "low" | null;
  least_similar: { face_id: number; similarity: number }[]; face_count: number;
  source: MergeSide; target: MergeSide;
  affected: { faces: number; media: number; confirmed_by_you: number; shared_media: number };
  why: { sentences: string[]; average_faces?: number; closest_faces?: number; two_way?: boolean };
  conflicts: MergeConflict[]; requires_acknowledgement: boolean; red_conflicts: string[]; suggested_keep: number;
}

/** Red conflicts need a tick; this says whether every shown merge is ready to go. */
export function mergeReady(previews: (MergePreviewData | undefined)[], acknowledged: Set<string>, key: (i: number) => string) {
  return previews.length > 0 && previews.every((p, i) => !!p && (!p.requires_acknowledgement || acknowledged.has(key(i))));
}

function span(side: MergeSide) {
  if (!side.date_from) return "";
  const a = side.date_from.slice(0, 4), b = (side.date_to ?? side.date_from).slice(0, 4);
  return a === b ? a : `${a}–${b}`;
}

function Side({ side, role }: { side: MergeSide; role: string }) {
  return (
    <div className="mp-side">
      <span className="mp-role">{role}</span>
      <div className="mp-person">
        <span className="mp-avatar">{side.face_id ? <img src={faceThumb(side.face_id)} alt="" /> : null}</span>
        <span>
          <strong>{side.display_name}</strong>
          <small>
            {number(side.faces)} faces · {number(side.photos)} photos{side.videos ? ` · ${number(side.videos)} videos` : ""}
            {span(side) ? ` · ${span(side)}` : ""}
          </small>
        </span>
      </div>
      <div className="mp-faces">
        {side.sample_face_ids.map((id) => <img key={id} src={faceThumb(id)} alt="" loading="lazy" />)}
      </div>
    </div>
  );
}

/** One merge, explained: both people, what changes, why it is suggested, what speaks against it. */
export function MergePreviewPanel({ data, acknowledged, onAcknowledge }: {
  data: MergePreviewData; acknowledged: boolean; onAcknowledge: (value: boolean) => void;
}) {
  const red = data.conflicts.filter((c) => c.level === "red");
  const orange = data.conflicts.filter((c) => c.level === "orange");
  const tone = red.length ? "red" : orange.length ? "orange" : data.confidence ?? "unknown";
  return (
    <section className={`mp tone-${tone}`} aria-label={`Merge ${data.source.display_name} into ${data.target.display_name}`}>
      <div className="mp-sides">
        <Side side={data.source} role="Moves" />
        <span className="mp-arrow" aria-hidden="true">→</span>
        <Side side={data.target} role="Keeps the profile" />
      </div>
      <p className="mp-affected">
        <strong>{number(data.affected.faces)}</strong> faces in <strong>{number(data.affected.media)}</strong> photos/videos move
        {data.affected.confirmed_by_you ? <>, {number(data.affected.confirmed_by_you)} of them confirmed by you</> : null}.
        {data.affected.shared_media ? <> Both appear in {number(data.affected.shared_media)} of the same photos/videos.</> : null}
      </p>
      {data.why.sentences.length > 0 && (
        <div className="mp-why">
          <span className="mp-label">Why this is suggested</span>
          <ul>{data.why.sentences.map((s) => <li key={s}>{s}</li>)}</ul>
        </div>
      )}
      {data.conflicts.length > 0 && (
        <div className="mp-conflicts">
          {[...red, ...orange].map((c) => (
            <div key={c.code} className={`mp-conflict is-${c.level}`}>
              <strong>{c.level === "red" ? "Stop and check: " : "Check: "}{c.title}</strong>
              <span>{c.detail}</span>
              {c.samples && c.samples.length > 0 && (
                <div className="mp-samples">
                  {c.samples.map((s) => (
                    <span key={`${s.media_id}-${s.face_ids.join("-")}`} className="mp-sample">
                      <Thumbnail src={`/api/media/${s.media_id}/thumbnail`} alt="" />
                      <span className="mp-pair">{s.face_ids.map((f) => <img key={f} src={faceThumb(f)} alt="" loading="lazy" />)}</span>
                    </span>
                  ))}
                </div>
              )}
              {c.face_ids && c.face_ids.length > 0 && (
                <div className="mp-faces small">{c.face_ids.map((f) => <img key={f} src={faceThumb(f)} alt="" loading="lazy" />)}</div>
              )}
            </div>
          ))}
        </div>
      )}
      {data.requires_acknowledgement && (
        <label className="mp-ack">
          <input type="checkbox" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} />
          <span>I checked the {red.length === 1 ? "problem" : "problems"} above and still want to merge. This choice is
            saved in the activity history, and the merge can be undone.</span>
        </label>
      )}
    </section>
  );
}

export interface PlannedMerge { source: { id: number; display_name: string }; target: { id: number; display_name: string } }

/**
 * Every merge in the app goes through here: a preview per pair, an explicit tick for red conflicts,
 * then the merges one by one (each audited and undoable; one Undo for all of them).
 * ``matchesFor``: merge through /people/{id}/merge-matches instead (Check this person).
 */
export function MergePlanDialog({ merges, title = "Merge people?", onClose, onDone, matchesFor }: {
  merges: PlannedMerge[]; title?: string; onClose: () => void; onDone: (targetId: number) => void;
  matchesFor?: { personId: number; personIds: number[] };
}) {
  const action = useAction();
  const { pushUndo } = useApp();
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [partial, setPartial] = useState(false);
  const key = (i: number) => `${merges[i].source.id}>${merges[i].target.id}`;
  return (
    <Dialog open onClose={onClose} title={title} className="merge-plan-dialog" busy={action.busy}>
      <MergePreviews merges={merges} acked={acked} setAcked={setAcked} keyOf={key}
        render={(previews, body) => (
          <>
            <div className="dialog-body">
              {body}
              <ErrorNotice error={action.error} />
            </div>
            <div className="dialog-footer">
              <Button type="button" className="button" onClick={onClose} disabled={action.busy}>Cancel</Button>
              <Button type="button" className="button primary" disabled={action.busy || partial || previews.length !== merges.length || !mergeReady(previews, acked, key)}
                onClick={() => void action.run(async () => {
                  const audits: number[] = [];
                  const confirm = previews.some((p) => p?.requires_acknowledgement);
                  let target = merges[0].target.id;
                  try {
                    if (matchesFor) {
                      const result = await mutate<{ target_id: number; merged: { audit_id: number }[] }>(
                        `/people/${matchesFor.personId}/merge-matches`, { person_ids: matchesFor.personIds, acknowledge_conflicts: confirm });
                      audits.push(...result.merged.map((m) => m.audit_id));
                      target = result.target_id;
                    } else {
                      for (const [i, m] of merges.entries()) {
                        const result = await mutate<{ audit_id: number }>(`/people/${m.source.id}/merge`,
                          { target_id: m.target.id, acknowledge_conflicts: !!previews[i]?.requires_acknowledgement });
                        audits.push(result.audit_id);
                      }
                    }
                  } catch (error) {
                    if (!audits.length) throw error;
                    setPartial(true);
                    throw new Error(`${audits.length} merged before the operation stopped. Use Undo to restore them. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
                  } finally {
                    if (audits.length) {
                      pushUndo(merges.length === 1
                        ? `Merged ${merges[0].source.display_name} into ${merges[0].target.display_name}`
                        : `Merged ${audits.length} profiles`, undoAudits(audits));
                      refreshData();
                    }
                  }
                  onDone(target);
                }, undefined, false)}>
                {action.busy ? "Merging…" : merges.length === 1 ? "Merge" : `Merge ${merges.length} people`}
              </Button>
            </div>
          </>
        )} />
    </Dialog>
  );
}

function MergePreviews({ merges, acked, setAcked, keyOf, render }: {
  merges: PlannedMerge[]; acked: Set<string>; setAcked: (s: Set<string>) => void; keyOf: (i: number) => string;
  render: (previews: (MergePreviewData | undefined)[], body: ReactNode) => ReactNode;
}) {
  const [previews, setPreviews] = useState<(MergePreviewData | undefined)[]>([]);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const signature = useMemo(() => merges.map((m) => `${m.source.id}>${m.target.id}`).join(","), [merges]);
  useEffect(() => {
    let live = true;
    setPreviews([]);
    setError("");
    void Promise.all(merges.map((m) => request<MergePreviewData>(`/people/${m.source.id}/merge-preview?target_id=${m.target.id}`)))
      .then((all) => { if (live) setPreviews(all); })
      .catch((cause) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, attempt]);
  const red = previews.filter((p) => p?.requires_acknowledgement).length;
  const body = (
    <>
      <ErrorNotice error={error} retry={() => setAttempt(n => n + 1)} />
      {!previews.length && !error && <GallerySkeleton label="Comparing faces" />}
      {red > 0 && <p className="mp-banner">{red === 1 ? "One merge needs" : `${red} merges need`} your explicit confirmation.</p>}
      {previews.map((p, i) => p && (
        <MergePreviewPanel key={keyOf(i)} data={p} acknowledged={acked.has(keyOf(i))}
          onAcknowledge={(v) => { const next = new Set(acked); if (v) next.add(keyOf(i)); else next.delete(keyOf(i)); setAcked(next); }} />
      ))}
    </>
  );
  return <>{render(previews, body)}</>;
}

/** Preview of one chosen pair, for dialogs that pick the target themselves (Merge dialog). */
export function useMergePreview(sourceId: number | null, targetId: number | null) {
  return useResource<MergePreviewData>(sourceId && targetId ? `/people/${sourceId}/merge-preview?target_id=${targetId}` : null);
}
