import { VirtualGrid } from "../virtual/VirtualGrid";
import { MEDIA_GRID_GAP } from "../virtual/geometry";
import { FacePortrait, ReviewPage } from "../components/review/ReviewPage";
import { TileCheck } from "../components/media/TileCheck";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { Button } from "@/components/primitives/button";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { mutate, number, percent, queryString, timeLabel } from "../api";
import { useAction, useApp } from "../context";
import { useAnimatedList, useResource } from "../hooks";
import type { Face, Page, Person } from "../types";
import { MoveFacesDialog } from "../components/FaceActions";
import { Icon } from "../components/Icon";
import { useViewer } from "../contexts/ViewerContext";
import { PersonPicker, PersonToken } from "../components/PersonPicker";
import {
  ConfirmDialog,
  Dialog,
  Empty,
  ErrorNotice,
  GallerySkeleton,
  Pagination,
  Thumbnail,
} from "../components/ui";
import { faceThumb } from "../lib/faceThumb";
import { undoAudit, type Audited } from "../audit";

const PAGE_LIMIT = 30;
const REVIEW_MODES: Parameters<typeof MediaFilterRail>[0]["choices"] = [
  { key: "smart", label: "Most useful first", icon: "spark" },
  { key: "single", label: "One by one", icon: "review" },
  { key: "grid", label: "Grid", icon: "photo" },
];

export function Review() {
  const [params, setParams] = useSearchParams();
  const personId = Number(params.get("person_id")) || undefined;
  const [page, setPage] = useState(1);
  const [cursor, setCursor] = useState(0);
  const modeParam = params.get("mode");
  const [preferredMode, setMode] = useState<"single" | "grid" | "smart">(
    modeParam === "grid" ? "grid" : modeParam === "smart" ? "smart" : "single");
  useEffect(() => {
    if (modeParam === "grid" || modeParam === "smart" || modeParam === "single") {
      setMode(modeParam);
    }
  }, [modeParam]);
  const mode = personId && preferredMode === "smart" ? "single" : preferredMode;
  const pageLimit = mode === "grid" ? 60 : PAGE_LIMIT;
  // Bounded set of dismissed face ids for the current page only.
  const [dismissed, setDismissed] = useState<Set<number>>(new Set());
  // Confident suggestions are hidden by default; they stay suggestions and can still be reviewed here.
  const [showConfident, setShowConfident] = useState(false);
  const resource = useResource<Page<Face>>(
    `/review?${queryString({ page, limit: pageLimit, person_id: personId, deleted: false, include_confident: showConfident ? 1 : undefined })}`,
  );
  const confidence = useResource<{ confident: number; uncertain: number; unknown: number; confirmed: number; threshold: number }>("/review/confidence");
  const viewer = useViewer();
  const openFace = (face: Face | null | undefined) => { if (face) viewer.openIds(null, face.media_id, { timestamp: face.timestamp, paused: true }); };
  const [dialog, setDialog] = useState<"delete" | "move" | "person" | null>(
    null,
  );
  const action = useAction();
  const { pushUndo, undoLast, canUndo } = useApp();
  const repeats = useResource<{ count: number }>("/review/repeats");
  const reloadRepeats = repeats.reload;
  // In-flight review IDs — allow rapid Yes/No without waiting for each HTTP round-trip
  const pendingReviews = useRef<Set<number>>(new Set());
  // Prevent concurrent auto-advance reloads
  const advancing = useRef(false);
  const items =
    resource.data?.items.filter((face) => !dismissed.has(face.id)) ?? [];
  const animatedItems = useAnimatedList(items, (face) => face.id);
  const face = items[Math.min(cursor, Math.max(0, items.length - 1))] ?? null;
  const faceStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = faceStrip.current;
    const active = strip?.querySelector('[aria-pressed="true"]');
    if (!strip || !active) return;
    const bounds = strip.getBoundingClientRect();
    const tile = active.getBoundingClientRect();
    const left = Math.min(0, tile.left - bounds.left);
    const right = Math.max(0, tile.right - bounds.right);
    if (left || right) strip.scrollBy({ left: left + right });
  }, [face?.id, mode]);
  const faceRef = useRef(face);
  faceRef.current = face;
  const itemsLenRef = useRef(items.length);
  itemsLenRef.current = items.length;
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const viewerRef = useRef(viewer.current);
  viewerRef.current = viewer.current;

  useEffect(() => {
    setCursor(0);
    setDismissed(new Set());
    pendingReviews.current.clear();
    advancing.current = false;
  }, [page, personId]);

  useEffect(() => {
    setCursor((value) => Math.min(value, Math.max(0, items.length - 1)));
  }, [items.length]);

  const reloadQueue = resource.reload;
  const queueTotal = resource.data?.total ?? 0;
  const queueLoading = resource.loading || resource.refreshing;

  // When the current page is fully reviewed, reload page 1 of the queue.
  // Reviews shrink the server-side total, so advancing offset would skip faces;
  // always re-fetch the head of the queue for continuous Yes/Select.
  useEffect(() => {
    if (queueLoading) {
      // Reload in flight — keep advancing lock until data lands
      return;
    }
    if (advancing.current && items.length > 0) {
      advancing.current = false;
    }
    if (items.length > 0 || dismissed.size === 0) return;
    if (advancing.current) return;
    const remaining = Math.max(0, queueTotal - dismissed.size);
    if (remaining <= 0) return;
    advancing.current = true;
    setPage(1);
    setDismissed(new Set());
    reloadQueue();
  }, [items.length, dismissed.size, queueTotal, queueLoading, reloadQueue]);

  const restore = useCallback((id: number) => {
    setDismissed((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }, []);

  const dismiss = useCallback((id: number) => {
    setDismissed((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }, []);

  const actionRunRef = useRef(action.run);
  actionRunRef.current = action.run;

  const decide = useCallback(
    (decision: "yes" | "no") => {
      const current = faceRef.current;
      if (!current) return;
      const id = current.id;
      if (pendingReviews.current.has(id)) return;
      pendingReviews.current.add(id);
      // Optimistic: leave the queue immediately so the next face is ready
      dismiss(id);
      // group: the same answer covers this person's repeats in the same photo or video.
      void mutate<{ audit_id?: number; count?: number }>(`/faces/${id}/review`, { decision, group: true })
        .then((result) => {
          // Quiet success — toast on every click is noisy during rapid review. Undo with U / Ctrl+Z.
          const count = result?.count ?? 1;
          pushUndo(`${decision === "yes" ? "Confirmed" : "Rejected"} ${count > 1 ? `${count} faces` : `face #${id}`}`, async () => {
            if (result?.audit_id != null) await mutate(`/audit/${result.audit_id}/undo`);
            else await mutate(`/faces/${id}/review`, { decision: "reset" });
            restore(id);
          }, { silent: true });
          if (count > 1) reloadRepeats();
        })
        .catch((cause) => {
          // Roll back so the face returns to the queue
          setDismissed((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          const message =
            cause instanceof Error ? cause.message : String(cause);
          void actionRunRef.current(
            async () => {
              throw new Error(message);
            },
            undefined,
            false,
          );
        })
        .finally(() => {
          pendingReviews.current.delete(id);
        });
    },
    [dismiss, restore, pushUndo],
  );

  // Single keydown listener for the component lifetime — no per-render rebind.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        dialogRef.current ||
        viewerRef.current ||
        document.querySelector("dialog[open]")
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input,textarea,select,[contenteditable=true]")
      )
        return;
      if (event.key.toLowerCase() === "u" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat) {
        event.preventDefault();
        void undoLast();
        return;
      }
      if (mode !== "single") return;
      const current = faceRef.current;
      if (
        !current ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.repeat
      )
        return;
      const key = event.key.toLowerCase();
      if (["y", "n", "d", "arrowright", "arrowleft", "v"].includes(key))
        event.preventDefault();
      if (key === "y") decide("yes");
      if (key === "n") decide("no");
      if (key === "d") setDialog("delete");
      if (key === "v") openFace(current);
      if (key === "arrowright")
        setCursor((value) =>
          Math.min(itemsLenRef.current - 1, value + 1),
        );
      if (key === "arrowleft") setCursor((value) => Math.max(0, value - 1));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [decide, undoLast, mode]);
  const remainingCount = resource.data ? Math.max(0, resource.data.total - dismissed.size) : null;
  const stats = (resource.data || confidence.data || (!personId && repeats.data?.count)) ? (
    <div className="photos-hero-stats" aria-label="Review queue summary">
      {remainingCount !== null && (
        <span className="photos-stat-pill">
          <strong>{number(remainingCount)}</strong>
          <span>awaiting review</span>
        </span>
      )}
      {!personId && confidence.data && (
        <span className="photos-stat-pill">
          <strong>{number(confidence.data.confident)}</strong>
          <span>confident</span>
        </span>
      )}
      {!personId && !!repeats.data?.count && (
        <span className="photos-stat-pill">
          <strong>{number(repeats.data.count)}</strong>
          <span>repeat faces</span>
        </span>
      )}
    </div>
  ) : undefined;

  return (
    <ReviewPage
      className="review-hub-page"
      title="Face review"
      stats={stats}
      action={
        <Link className="button small photos-organize" to="/cleanup">
          <Icon name="cleanup" size={15} />
          Cleanup
        </Link>
      }
      rail={
        <MediaFilterRail
          label="Review style"
          selected={mode}
          choices={personId ? REVIEW_MODES.filter(choice => choice.key !== "smart") : REVIEW_MODES}
          onSelect={key => {
            if (key !== "smart" && key !== "single" && key !== "grid") return;
            setMode(key);
            const next = new URLSearchParams(params);
            if (key === "single") next.delete("mode");
            else next.set("mode", key);
            setParams(next, { replace: true });
          }}
        />
      }
    >
      <div className="collection-filters review-filter-bar">
        {personId ? (
          <PersonToken
            id={personId}
            onChange={() => setDialog("person")}
            onRemove={() => {
              setParams({});
              setPage(1);
            }}
          />
        ) : (
          <Button className="button small photos-filter-toggle" aria-haspopup="dialog" onClick={() => setDialog("person")}>
            <Icon name="people" size={16} />
            Filter by person
          </Button>
        )}
        {canUndo && (
          <Button className="button small" onClick={() => void undoLast()}>
            <Icon name="restore" size={15} />
            Undo last decision
          </Button>
        )}
        <span className="review-status-pill" role="status">
          {remainingCount !== null ? `${number(remainingCount)} awaiting review` : "Loading queue"}
        </span>
      </div>
      <ErrorNotice error={action.error} />
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {(confidence.data || (!personId && !!repeats.data?.count)) && (
        <details className="review-options-disclosure">
          <summary className="text-link">
            Queue options{!personId && repeats.data?.count ? ` · ${number(repeats.data.count)} repeat faces` : ""}
          </summary>
          <div className="review-options-body">
            {!!confidence.data && (
              <div className="collection-filters review-confidence-row muted small-text">
                {!personId && (
                  <span>
                    <strong>{number(confidence.data.uncertain + confidence.data.unknown)}</strong> faces need a look
                    {" · "}
                    <strong>{number(confidence.data.confident)}</strong> confident suggestions {showConfident ? "shown" : "hidden"}
                  </span>
                )}
                <label className={`check-label bento-toggle-pill${showConfident ? " is-on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={showConfident}
                    onChange={(event) => { setShowConfident(event.target.checked); setPage(1); setDismissed(new Set()); }}
                  />
                  Include confident suggestions (≥{Math.round(confidence.data.threshold * 100)}%)
                </label>
              </div>
            )}
            {!personId && !!repeats.data?.count && (
              <div className="collection-bar review-repeats-bar" role="status">
                <p className="muted small-text">
                  <strong>{number(repeats.data.count)} faces</strong> repeat someone you already confirmed in the same photo or video
                  (the same video shot, or a near-identical face).
                </p>
                <Button
                  className="button primary small"
                  disabled={action.busy}
                  onClick={() => void action.run(async () => {
                    const result = await mutate<{ confirmed: number; audit_ids: number[] }>("/review/repeats");
                    pushUndo(`Confirmed ${number(result.confirmed)} repeat faces`, async () => {
                      for (const id of [...result.audit_ids].reverse()) await mutate(`/audit/${id}/undo`);
                      repeats.reload(); resource.reload();
                    });
                    repeats.reload(); setPage(1); setDismissed(new Set()); resource.reload();
                  }, undefined, false)}
                >
                  Confirm them all
                </Button>
              </div>
            )}
          </div>
        </details>
      )}
      {mode === "smart" ? (
        <SmartReview onOpen={(mediaId, timestamp) => viewer.openIds(null, mediaId, { timestamp, paused: true })} onChanged={() => { resource.reload(); repeats.reload(); }} />
      ) : mode === "grid" && resource.data ? (
        <GridReview faces={items} onDone={(ids) => { ids.forEach(dismiss); repeats.reload(); }} onOpen={openFace} />
      ) : resource.loading && !resource.data ? (
        <GallerySkeleton label="Preparing your review queue" />
      ) : !face && resource.data ? (
        <Empty
          icon="review"
          title={
            resource.data.total
              ? "This page is reviewed"
              : "A little peace of mind"
          }
          description={
            resource.data.total
              ? "Continue to another page or refresh the queue to pick up the remaining faces."
              : "There are no faces waiting for review in this view. New uncertain matches will appear after indexing."
          }
        >
          <Button
            className="button"
            onClick={() => {
              setPage(1);
              setDismissed(new Set());
              resource.reload();
            }}
          >
            Refresh queue
          </Button>
          <Link className="button primary" to="/people">
            Explore people
            <Icon name="arrow" size={16} />
          </Link>
        </Empty>
      ) : (
        face && (
          <>
            <section className="quick-review review-match review-match-stage" aria-label="Review this face">
              <div className="review-portraits">
                <button type="button" className="review-portrait" onClick={() => openFace(face)}
                  aria-label="Open source media for this face">
                  <FacePortrait id={face.id} alt={face.display_name} />
                  <span><Icon name={face.timestamp === null ? "photo" : "video"} size={14} /> Original
                    {face.timestamp !== null && ` · ${timeLabel(face.timestamp)}`}</span>
                </button>
                {face.person_id && <SuggestedPortrait personId={face.person_id} />}
              </div>
              <div className="review-match-copy">
                <header className="profile-copy">
                  <p className="review-position-eyebrow" aria-live="polite">
                    Face #{face.id} · {Math.min(cursor + 1, items.length)} of {items.length}
                  </p>
                  <h2>Is this {face.display_name || "this person"}?</h2>
                  <div className="review-metric-chips">
                    <span className="photos-stat-pill">
                      <strong>{percent(face.similarity)}</strong>
                      <span>identity match</span>
                    </span>
                    <span className="photos-stat-pill">
                      <strong>{percent(face.detection)}</strong>
                      <span>face detection</span>
                    </span>
                  </div>
                </header>
                <div className="quick-review-actions">
                  <Button className="button primary" onClick={() => decide("yes")}>
                    <Icon name="check" size={16} />
                    Yes, that's them
                    <kbd>Y</kbd>
                  </Button>
                  <Button className="button" onClick={() => decide("no")}>
                    <Icon name="close" size={16} />
                    No, not them
                    <kbd>N</kbd>
                  </Button>
                  <Button
                    className="button"
                    disabled={cursor >= items.length - 1 || action.busy}
                    onClick={() => setCursor(value => Math.min(items.length - 1, value + 1))}
                  >
                    Skip for now
                    <Icon name="arrow" size={16} />
                  </Button>
                </div>
                <div className="inline-actions review-support">
                  <Button
                    className="button small"
                    disabled={cursor <= 0 || action.busy}
                    onClick={() => setCursor(value => Math.max(0, value - 1))}
                  >
                    <Icon name="back" size={16} />
                    Previous
                  </Button>
                  <Button className="button small" disabled={action.busy} onClick={() => setDialog("move")}>
                    Assign to someone else
                  </Button>
                  <Button className="button small danger-text" disabled={action.busy} onClick={() => setDialog("delete")}>
                    <Icon name="trash" size={14} />
                    Delete face
                  </Button>
                </div>
                <details className="review-shortcuts-disclosure">
                  <summary className="text-link">Review details and shortcuts</summary>
                  <p className="muted small-text">
                    Confidence is a model estimate ({face.confidence_label}). Deleting removes only the indexed face.
                  </p>
                  <p className="review-shortcut-list muted small-text">
                    <span><kbd>Y</kbd> confirm</span>
                    <span><kbd>N</kbd> reject</span>
                    <span><kbd>D</kbd> delete</span>
                    <span><kbd>V</kbd> original</span>
                    <span><kbd>←</kbd> <kbd>→</kbd> move</span>
                    <span><kbd>U</kbd> undo</span>
                  </p>
                </details>
              </div>
            </section>
            <div ref={faceStrip} className="quick-review-sample review-face-strip" role="group" aria-label="Faces on this page">
              {animatedItems.map(({ item, key, phase }) => (
                <Button
                  key={key}
                  className={`anim-item anim-${phase}`}
                  aria-label={`Review face ${item.id}: ${item.display_name}`}
                  aria-pressed={item.id === face?.id}
                  onClick={() => setCursor(items.findIndex(entry => entry.id === item.id))}
                  disabled={action.busy || dismissed.has(item.id)}
                >
                  {item.id === face?.id && <span className="tile-favorite"><Icon name="check" size={14} /></span>}
                  <Thumbnail
                    src={faceThumb(item.id)}
                    alt=""
                    icon="people"
                  />
                </Button>
              ))}
            </div>
          </>
        )
      )}
      {resource.data && (page > 1 || resource.data.total - dismissed.size > pageLimit) && (
        <Pagination
          page={page}
          total={Math.max(0, resource.data.total - dismissed.size)}
          limit={pageLimit}
          onPage={setPage}
        />
      )}

      <Dialog
        open={dialog === "person"}
        onClose={() => setDialog(null)}
        className="search-person-dialog" title="Review one person"
      >
        <div className="dialog-body">
          <PersonPicker
            onSelect={(person) => {
              setParams({ person_id: String(person.id) });
              setPage(1);
              setDialog(null);
            }}
          />
        </div>
      </Dialog>
      {dialog === "move" && face && (
        <MoveFacesDialog
          open
          faces={[face]}
          onClose={() => setDialog(null)}
          onMoved={() => dismiss(face.id)}
        />
      )}
      <ConfirmDialog
        open={dialog === "delete" && !!face}
        onClose={() => setDialog(null)}
        title="Delete this face from the index?"
        description="The original stays untouched. Restore this face later in Cleanup, under Deleted faces."
        label="Delete face"
        onConfirm={async () => {
          if (face) {
            const id = face.id;
            await mutate(`/faces/${id}`, undefined, "DELETE");
            dismiss(id);
            pushUndo(`Deleted face #${id}`, async () => {
              await mutate(`/faces/${id}/restore`);
              restore(id);
            });
          }
        }}
        success="Face soft-deleted."
      />
    </ReviewPage>
  );
}

function SuggestedPortrait({ personId }: { personId: number }) {
  const { data } = useResource<Person>(`/people/${personId}`);
  return <Link to={`/people/${personId}`} className="review-portrait" aria-label="Compare with the suggested profile">
    <FacePortrait id={data?.representative_face_id ?? null} />
    <span><Icon name="people" size={14} /> Suggested profile</span>
  </Link>;
}

/** Review a page at once: every face starts as "yes"; tap the wrong ones, then save. */
function GridReview({ faces, onDone, onOpen }: { faces: Face[]; onDone: (ids: number[]) => void; onOpen: (face: Face) => void }) {
  const [wrong, setWrong] = useState<Set<number>>(new Set());
  const action = useAction();
  const { pushUndo } = useApp();
  useEffect(() => { setWrong(new Set()); }, [faces.map(face => face.id).join(",")]);
  if (!faces.length) return <Empty icon="review" title="Nothing on this page" description="Refresh the queue or pick another page." />;
  const flip = (id: number) => setWrong(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const yes = faces.filter(face => !wrong.has(face.id)).map(face => face.id);
  const no = faces.filter(face => wrong.has(face.id)).map(face => face.id);
  return <section className="collection review-grid-section" aria-label="Review faces as a grid">
    <div className="review-grid-bar">
      <div className="quick-review-actions">
        <Button className="button primary" disabled={action.busy} onClick={() => void action.run(async () => {
          const audits: number[] = [];
          let count = 0;
          for (const [decision, ids] of [["yes", yes], ["no", no]] as const) {
            if (!ids.length) continue;
            const result = await mutate<{ audit_id?: number; count?: number }>("/faces/review", { decision, face_ids: ids, group: true });
            if (result?.audit_id != null) audits.push(result.audit_id);
            count += result?.count ?? ids.length;
          }
          pushUndo(`Reviewed ${number(count)} faces`, async () => {
            for (const id of [...audits].reverse()) await mutate(`/audit/${id}/undo`);
          });
          onDone(faces.map(face => face.id));
        }, undefined, false)}>
          <Icon name="check" size={15} />
          Save: {number(yes.length)} correct, {number(no.length)} wrong
        </Button>
        <Button className="button" disabled={!wrong.size} onClick={() => setWrong(new Set())}>Reset</Button>
      </div>
      <p className="small-text muted">
        Tap any wrong match to flag it, then save. Your decision also applies to repeat matches in the same photo or video.
      </p>
    </div>
    <ErrorNotice error={action.error} />
    <VirtualGrid<Face> label="Face matches" className="review-face-grid" count={faces.length}
      getItem={index => faces[index]} compact gap={MEDIA_GRID_GAP} aspect={1} extra={56}
      onOpen={(_, face) => onOpen(face)} onToggle={(_, face) => flip(face.id)}
      renderCell={face => face ? <article className="review-grid-card">
        <div className={`timeline-tile${wrong.has(face.id) ? " selected" : ""}`}>
          <button type="button" className="tile-media" onClick={() => flip(face.id)}
            aria-pressed={wrong.has(face.id)} aria-label={`Mark ${face.display_name} face ${face.id} as ${wrong.has(face.id) ? "correct" : "wrong"}`}>
            <FacePortrait id={face.id} />
          </button>
          <TileCheck checked={wrong.has(face.id)} label={`Wrong match for face ${face.id}`} onClick={() => flip(face.id)} />
        </div>
        <div className="review-grid-caption">
          <div><strong title={face.display_name}>{face.display_name}</strong>
          <span className="muted small-text">{face.timestamp !== null ? `Video · ${timeLabel(face.timestamp)}` : face.captured_at
            ? new Date(face.captured_at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "Photo"}</span>
          </div>
          <Button type="button" className="icon-button" onClick={() => onOpen(face)}
            title={face.media_duration ? `View original · ${timeLabel(face.media_duration)} total` : "View original"}
            aria-label={`View original for face ${face.id}`}><Icon name="eye" size={16} /></Button>
        </div>
      </article> : null} />
  </section>;
}


type SmartItem = {
  face_id: number; media_id: number; timestamp: number | null; kind: string; face_ids: number[]; faces: number;
  doubt: number; similarity: number;
  person: { id: number; name: string; face_id: number | null };
  alternative: { id: number; name: string; face_id: number | null; similarity: number } | null;
};

/** One question at a time, the most useful first: the app shows the face it is least sure about,
 *  with the person it was given to and the closest other person. One answer settles the whole video
 *  appearance (track). Keys: Y yes, A the other person, N neither, S skip, V view. */
function SmartReview({ onOpen, onChanged }: { onOpen: (mediaId: number, timestamp: number | null) => void; onChanged: () => void }) {
  const [skip, setSkip] = useState<number[]>([]);
  const viewer = useViewer();
  const data = useResource<{ items: SmartItem[]; pending_faces: number; units: number }>(
    `/review/smart?limit=30&skip=${skip.slice(-300).join(",")}`);
  const [done, setDone] = useState<Set<number>>(new Set());
  const [settled, setSettled] = useState(0);
  const action = useAction();
  const { pushUndo } = useApp();
  const queue = (data.data?.items ?? []).filter(item => !done.has(item.face_id));
  const item = queue[0] ?? null;
  const exhausted = !!data.data?.items.length && queue.length === 0;
  useEffect(() => {
    if (exhausted) data.reload();
  }, [exhausted, data.reload]);
  const finish = (current: SmartItem) => {
    setDone(prev => new Set(prev).add(current.face_id));
    setSettled(n => n + current.faces);
    onChanged();
  };
  const answer = (kind: "yes" | "no" | "alt" | "skip") => {
    const current = item;
    if (!current || action.busy) return;
    if (kind === "skip") { setSkip(list => [...list, current.face_id]); setDone(prev => new Set(prev).add(current.face_id)); return; }
    void action.run(async () => {
      if (kind === "alt" && current.alternative) {
        const result = await mutate<Audited>("/faces/move", { face_ids: current.face_ids, target_id: current.alternative.id });
        pushUndo(`Moved ${number(current.faces)} faces to ${current.alternative.name}`, undoAudit(result.audit_id), { silent: true });
      } else {
        const result = await mutate<{ audit_id?: number }>("/faces/review", { face_ids: current.face_ids, decision: kind === "yes" ? "yes" : "no", group: false });
        if (result.audit_id) pushUndo(`${kind === "yes" ? "Confirmed" : "Rejected"} ${number(current.faces)} faces`, undoAudit(result.audit_id), { silent: true });
      }
      finish(current);
    }, undefined, false);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (viewer.current || document.querySelector("dialog[open]") || event.repeat ||
          event.ctrlKey || event.metaKey || event.altKey || target?.closest("input, textarea, select, button, a, [contenteditable=true]")) return;
      const key = event.key.toLowerCase();
      if (key === "y") answer("yes");
      else if (key === "n") answer("no");
      else if (key === "a") answer("alt");
      else if (key === "s") answer("skip");
      else if (key === "v" && item) onOpen(item.media_id, item.timestamp);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  if (data.error) return <ErrorNotice error={data.error} retry={data.reload} />;
  if ((data.loading && !data.data) || (exhausted && data.refreshing)) return <GallerySkeleton label="Finding the most useful faces to review" />;
  if (!item && skip.length) return <Empty icon="review" title="End of this pass" description="You can revisit the faces you skipped.">
    <Button className="button" onClick={() => { setSkip([]); setDone(new Set()); data.reload(); }}>Review skipped faces</Button>
  </Empty>;
  if (!item) return <Empty icon="check" title="Nothing unsure left" description="Every face the app was unsure about has an answer." />;
  const sure = Math.round((1 - item.doubt) * 100);
  return (
    <section className="collection review-smart-section" aria-label="Most useful review">
      <div className="review-smart-summary">
        <span className="photos-stat-pill">
          <strong>{number(settled)}</strong>
          <span>settled this session</span>
        </span>
        <span className="photos-stat-pill">
          <strong>{number(data.data?.pending_faces ?? 0)}</strong>
          <span>unconfirmed faces</span>
        </span>
        <span className="photos-stat-pill">
          <strong>{number(data.data?.units ?? 0)}</strong>
          <span>decisions left</span>
        </span>
      </div>
      <div className="quick-review review-match review-match-stage review-smart-card">
        <button type="button" className="review-portrait" onClick={() => onOpen(item.media_id, item.timestamp)}
          aria-label={`View original ${item.kind}`} title="View the photo or video (V)">
          <FacePortrait id={item.face_id} />
          <span><Icon name={item.kind === "video" ? "video" : "photo"} size={14} /> Original · {item.kind === "video" ? `Video · ${item.timestamp != null ? timeLabel(item.timestamp) : ""}` : "Photo"}
            {item.faces > 1 ? ` · ${number(item.faces)} faces in this appearance` : ""}</span>
        </button>
        <div className="collection review-match-copy">
          <h2>Who is this?</h2>
          <p className="muted small-text">
            The app is {sure < 20 ? "very unsure" : sure < 50 ? "unsure" : "fairly sure"} ({sure}%): one answer settles {item.faces > 1 ? `all ${number(item.faces)} faces` : "this face"}.
          </p>
          <div className="review-smart-choices">
            <button type="button" className="picker-person smart-choice" disabled={action.busy} onClick={() => answer("yes")}>
              <FacePortrait id={item.person.face_id} />
              <span><strong>{item.person.name}</strong><small>Yes, it is · {Math.round(item.similarity * 100)}% alike</small></span>
              <kbd>Y</kbd>
            </button>
            {item.alternative && (
              <button type="button" className="picker-person smart-choice" disabled={action.busy} onClick={() => answer("alt")}>
                <FacePortrait id={item.alternative.face_id} />
                <span><strong>{item.alternative.name}</strong><small>It's this person · {Math.round(item.alternative.similarity * 100)}% alike</small></span>
                <kbd>A</kbd>
              </button>
            )}
            <Button type="button" className="button smart-neither-btn" disabled={action.busy} onClick={() => answer("no")}>
              <Icon name="close" size={17} />
              <span>Neither · Not {item.person.name}</span>
              <kbd>N</kbd>
            </Button>
          </div>
          <div className="quick-review-actions">
            <Button type="button" className="button small" disabled={action.busy} onClick={() => answer("skip")}>
              Skip for now
              <kbd>S</kbd>
            </Button>
          </div>
          <ErrorNotice error={action.error} />
        </div>
      </div>
    </section>
  );
}
