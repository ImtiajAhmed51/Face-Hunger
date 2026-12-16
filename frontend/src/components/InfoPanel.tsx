import { useEffect, useMemo, useState, type MouseEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { bytes, mutate, number, percent, timeLabel } from "../api";
import { undoAudit } from "../audit";
import { useAction, useApp } from "../context";
import { LABELS, type Aspect, type Crop } from "../editGeometry";
import { refreshData, useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import type { Face, MediaDetail } from "../types";
import { FaceActions } from "./FaceActions";
import { Icon } from "./Icon";
import { EditPanel, type EditDetail } from "./PhotoEdits";
import { QualityPanel } from "./QualityPanel";
import { VideoInsights } from "./VideoInsights";
import { ConfirmDialog, ErrorNotice } from "./ui";
import type { useVideoPlayback } from "./viewer/useVideoPlayback";

const DATE_SOURCE: Record<string, string> = {
  exif: "camera (EXIF)",
  container: "video file",
  filename: "file name (estimate)",
  mtime: "file time (estimate)",
};
const GUESSED: Record<string, string> = {
  mtime: "Date taken from the file's modified time",
  filename: "Date taken from the file name",
};
const REVIEW: Record<string, string> = { confirmed: "Confirmed", unreviewed: "Suggested", rejected: "Rejected" };

function megapixels(width: number, height: number) {
  const mp = (width * height) / 1e6;
  return mp >= 10 ? `${Math.round(mp)}MP` : `${mp.toFixed(1)}MP`;
}

/**
 * The viewer's side panel: who is in the item (pick a face to inspect and correct it), when and with
 * what it was taken, the full file details, editing, quality, and the file actions. Everything comes
 * from the item's own metadata; nothing is fetched from outside the app.
 */
export function InfoPanel({
  media, onClose, onOpenProfile, video, onSeek, selectedFace, onSelectFace, onClearFace,
  edits, cropping, draft, aspect, onCropping, onDraft, onAspect, playback, onConvert, onDelete, onRestore,
}: {
  media: MediaDetail | null;
  onClose: () => void;
  onOpenProfile: () => void;
  video: RefObject<HTMLVideoElement | null>;
  onSeek: (seconds: number) => void;
  selectedFace: number | null;
  onSelectFace: (face: Face) => void;
  onClearFace: () => void;
  edits: EditDetail | null;
  cropping: boolean;
  draft: Crop | null;
  aspect: Aspect;
  onCropping: (on: boolean) => void;
  onDraft: (crop: Crop | null) => void;
  onAspect: (aspect: Aspect) => void;
  playback: ReturnType<typeof useVideoPlayback>;
  onConvert: () => void;
  onDelete: () => void;
  onRestore: () => void;
}) {
  function followProfile(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      onOpenProfile();
    }
  }
  const action = useAction();
  const { pushUndo } = useApp();
  const [allFaces, setAllFaces] = useState(false);
  // Find someone among the faces: type a name or number, or tap a person chip.
  const [query, setQuery] = useState("");
  const [personFilter, setPersonFilter] = useState<number | "unknown" | null>(null);
  const [rejecting, setRejecting] = useState<{ ids: number[]; name: string } | null>(null);
  // Review states changed here a moment ago (a reject, or its undo): shown at once, before the
  // refreshed details arrive. Keyed by face id; cleared when another item opens.
  const [overrides, setOverrides] = useState<Map<number, Face["review_state"]>>(new Map());
  const mediaId = media?.id;
  useEffect(() => { setOverrides(new Map()); }, [mediaId]);
  const caption = useResource<{ caption: string | null }>(media ? `/media/${media.id}/caption` : null);
  const date = media?.captured_at ? new Date(media.captured_at) : null;
  const camera = [media?.camera_make, media?.camera_model]
    .filter(Boolean)
    // "Apple" + "Apple iPhone 13" reads better as just the model.
    .filter((part, index, all) => !(index === 0 && all[1] && String(all[1]).toLowerCase().startsWith(String(part).toLowerCase())))
    .join(" ");
  const hasGps = media?.gps_lat != null && media?.gps_lon != null;
  const isVideo = media?.kind === "video";
  const faces = (media?.faces ?? []).filter(face => !face.deleted_at)
    .map(face => overrides.has(face.id) && overrides.get(face.id) !== face.review_state ? { ...face, review_state: overrides.get(face.id)! } : face);
  // A video has a face per sampled moment: show a dozen first, the rest on request.
  // Everyone in this item, most faces first (unassigned faces as one "Unknown" entry).
  const people = useMemo(() => {
    const byPerson = new Map<number | "unknown", { key: number | "unknown"; name: string; count: number }>();
    for (const item of faces) {
      const key = item.person_id ?? "unknown";
      const entry = byPerson.get(key) ?? { key, name: item.person_id ? item.display_name : "Unknown", count: 0 };
      if (item.review_state !== "rejected") entry.count += 1;   // rejected faces no longer count as them
      byPerson.set(key, entry);
    }
    return [...byPerson.values()].filter(p => p.count > 0).sort((a, b) => b.count - a.count);
  }, [faces]);   // eslint-disable-line react-hooks/exhaustive-deps
  const needle = query.trim().toLowerCase();
  const filtering = personFilter !== null || needle.length > 0;
  const matching = faces.filter(item => {
    if (personFilter !== null) return (item.person_id ?? "unknown") === personFilter;
    if (!needle) return true;
    const name = (item.person_id ? item.display_name : "Unknown").toLowerCase();
    return name.includes(needle) || (item.person_id !== null && String(item.person_id) === needle.replace(/^person\s*/, ""));
  });
  // One person in view (chip, or a search that matches only them): offer "Not <them>" for all their faces here.
  const focusPeople = [...new Set(matching.map(item => item.person_id ?? "unknown"))];
  const focus = filtering && focusPeople.length === 1 && focusPeople[0] !== "unknown"
    ? people.find(p => p.key === focusPeople[0]) ?? null : null;
  const shownFaces = isVideo && !allFaces && !filtering ? faces.slice(0, 12) : matching;
  const focusActive = matching.filter(item => item.review_state !== "rejected").map(item => item.id);
  /** Show ``ids`` as rejected now; returns how to show them as they were (for a failure or an undo). */
  const markRejected = (ids: number[]) => {
    const before = new Map(faces.filter(face => ids.includes(face.id)).map(face => [face.id, face.review_state]));
    setOverrides(current => { const next = new Map(current); ids.forEach(id => next.set(id, "rejected")); return next; });
    return () => setOverrides(current => { const next = new Map(current); before.forEach((state, id) => next.set(id, state)); return next; });
  };
  const reject = (ids: number[], label: string) => {
    const restore = markRejected(ids);
    void action.run(async () => {
      const result = await mutate<{ audit_id?: number }>("/faces/review", { face_ids: ids, decision: "no" });
      if (result.audit_id !== undefined) pushUndo(label, async () => {
        await undoAudit(result.audit_id!)();
        restore();   // undone: show them as before straight away
      });
      if (selectedFace !== null && ids.includes(selectedFace)) onClearFace();
      refreshData();
    }).then(ok => { if (!ok) restore(); });
  };
  const face = media?.faces.find(item => item.id === selectedFace) ?? null;
  const quickEdit = (patch: { rating?: number; label?: string | null; flag?: "pick" | "reject" | null }) => {
    if (!media) return;
    void action.run(async () => { await mutate(`/media/${media.id}/edits`, patch, "PATCH"); refreshData(); }, undefined, false);
  };

  return (
    <aside className="pv-info" aria-label="Info">
      <header className="pv-info-header">
        <button type="button" className="pv-icon" onClick={onClose} aria-label="Close info" title="Close info (Esc)">
          <Icon name="close" size={20} />
        </button>
        <h2>Info</h2>
      </header>
      {!media ? <p className="pv-info-muted" role="status">Loading details…</p> : (
        <div className="pv-info-body">
          <ErrorNotice error={action.error} />
          <div className="pv-info-badges">
            <span className="pv-info-badge">{media.kind}</span>
            <span className={`pv-info-badge${media.status === "failed" ? " pv-warn" : ""}`}>{media.status}</span>
            {media.edited && <span className="pv-info-badge">edited</span>}
            {media.missing && <span className="pv-info-badge pv-warn">missing</span>}
            {media.deleted_at && <span className="pv-info-badge pv-warn">in Deleted</span>}
          </div>

          <h3 className="pv-info-section">In this {media.kind}{people.length > 1 ? ` · ${number(people.length)} people` : ""}</h3>
          {!faces.length && <p className="pv-info-muted pv-info-flush">No indexed faces in this file.</p>}
          {faces.length > 4 && (
            <div className="pv-find">
              <div className="pv-search">
                <Icon name="search" size={18} />
                <input type="search" value={query} placeholder="Find a person…" aria-label="Find a person in this item"
                  onChange={event => { setQuery(event.target.value); setPersonFilter(null); }}
                  onKeyDown={event => { if (event.key === "Escape" && (query || personFilter !== null)) { event.stopPropagation(); setQuery(""); setPersonFilter(null); } }} />
                {filtering && <button type="button" className="pv-search-clear" aria-label="Clear person filter" onClick={() => { setQuery(""); setPersonFilter(null); }}><Icon name="close" size={16} /></button>}
              </div>
              <div className="pv-people-chips" role="group" aria-label="People in this item">
                {people.filter(p => !needle || p.name.toLowerCase().includes(needle)).map(p => (
                  <button key={String(p.key)} type="button" aria-pressed={personFilter === p.key}
                    className={`pv-person-chip${personFilter === p.key ? " on" : ""}`}
                    onClick={() => { setPersonFilter(personFilter === p.key ? null : p.key); setQuery(""); }}>
                    {p.name}<span>{number(p.count)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {focus && (
            <div className="pv-focus">
              <div><strong>{focus.name}</strong><span>{focusActive.length
                ? `${number(focusActive.length)} ${focusActive.length === 1 ? "face" : "faces"} in this ${media.kind}`
                : `all faces here rejected`}</span></div>
              <div className="pv-focus-actions">
                <Link replace={false} onClick={followProfile} className="pv-chip" to={`/people/${focus.key}`}>Profile</Link>
                {focusActive.length > 0 && <button type="button" className="pv-chip pv-chip-danger" disabled={action.busy}
                  onClick={() => setRejecting({ ids: focusActive, name: focus.name })}>
                  <Icon name="close" size={14} />Not {focus.name}</button>}
              </div>
            </div>
          )}
          {filtering && !matching.length && <p className="pv-info-muted pv-info-flush">Nobody here matches “{query}”.</p>}
          <ul className={`pv-info-faces${isVideo ? " pv-info-faces-grid" : ""}`}>
            {shownFaces.map(item => {
              const state = item.excluded ? "Excluded" : REVIEW[item.review_state] ?? item.review_state;
              return (
                <li key={item.id} className={`pv-face-item${item.review_state === "rejected" ? " pv-face-rejected" : ""}`}>
                  <button type="button" className={`pv-info-face${item.id === selectedFace ? " active" : ""}`}
                    aria-pressed={item.id === selectedFace} onClick={() => onSelectFace(item)}
                    title={item.timestamp !== null ? `Play from ${timeLabel(item.timestamp)} and inspect` : "Inspect this face"}>
                    <img src={faceThumb(item.id)} alt="" loading="lazy" />
                    <span>
                      <strong>{item.person_id ? item.display_name : "Unknown"}</strong>
                      <small>{item.timestamp !== null ? `${timeLabel(item.timestamp)} · ${state.toLowerCase()}` : state}</small>
                    </span>
                  </button>
                  {item.person_id !== null && item.review_state !== "rejected" && (
                    <button type="button" className="pv-face-reject" disabled={action.busy}
                      aria-label={`Not ${item.display_name}: reject this face`} title={`Not ${item.display_name}`}
                      onClick={() => reject([item.id], `Rejected 1 face of ${item.display_name}`)}>
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          <ConfirmDialog open={rejecting !== null} onClose={() => setRejecting(null)}
            title={`Not ${rejecting?.name}?`}
            description={`Rejects ${number(rejecting?.ids.length ?? 0)} ${rejecting?.ids.length === 1 ? "face" : "faces"} of ${rejecting?.name} in this ${media.kind}. They leave ${rejecting?.name} and are not matched to them again. You can undo this.`}
            label={`Not ${rejecting?.name}`}
            onConfirm={async () => {
              if (!rejecting) return;
              const ids = rejecting.ids;
              const restore = markRejected(ids);
              let result: { audit_id?: number };
              try {
                result = await mutate<{ audit_id?: number }>("/faces/review", { face_ids: ids, decision: "no" });
              } catch (error) {
                restore();
                throw error;
              }
              if (result.audit_id !== undefined) pushUndo(`Rejected ${number(ids.length)} faces of ${rejecting.name}`, async () => {
                await undoAudit(result.audit_id!)();
                restore();
              });
              if (selectedFace !== null && rejecting.ids.includes(selectedFace)) onClearFace();
              setPersonFilter(null); setQuery("");
              refreshData();
            }} />
          {isVideo && !filtering && faces.length > shownFaces.length && (
            <button type="button" className="pv-chip pv-chip-wide pv-info-gap" onClick={() => setAllFaces(true)}>
              Show all {number(faces.length)} faces
            </button>
          )}

          {face && (
            <section className="pv-info-inspector" aria-label={`Face ${face.id}`}>
              <div className="pv-info-inspector-head">
                <strong>Face #{face.id}</strong>
                {face.person_id && <Link replace={false} onClick={followProfile} className="pv-info-link" to={`/people/${face.person_id}`}>Profile <Icon name="arrow" size={14} /></Link>}
                <button type="button" className="pv-icon pv-icon-small" onClick={onClearFace} aria-label="Close face details"><Icon name="close" size={16} /></button>
              </div>
              <dl className="pv-info-list">
                <div><dt>Detection</dt><dd>{percent(face.detection)}</dd></div>
                <div><dt>Identity similarity</dt><dd>{percent(face.similarity)}</dd></div>
                <div><dt>Confidence</dt><dd>{face.confidence_label}</dd></div>
                <div><dt>Review</dt><dd>{face.review_state}</dd></div>
                {face.timestamp !== null && <div><dt>Video time</dt><dd>{face.timestamp.toFixed(2)} s</dd></div>}
              </dl>
              <div className="pv-info-face-actions">
                <FaceActions faces={[face]} allowPermanent />
              </div>
            </section>
          )}

          {isVideo && (
            <div className="pv-info-video">
              <VideoInsights mediaId={media.id} duration={media.duration} video={video} onSeek={onSeek}
                aspect={media.width && media.height ? media.width / media.height : null} />
            </div>
          )}

          <h3 className="pv-info-section">Details</h3>
          {caption.data?.caption && (
            <div className="pv-info-row">
              <Icon name="spark" size={20} />
              <div><span className="pv-info-caption">{caption.data.caption}</span></div>
            </div>
          )}
          <div className="pv-info-row">
            <Icon name="calendar" size={20} />
            <div>
              {date ? <>
                <strong>{date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</strong>
                <span>{date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</span>
                {media.date_source && GUESSED[media.date_source] && <span className="pv-info-note">{GUESSED[media.date_source]}</span>}
              </> : <strong>No date</strong>}
            </div>
          </div>
          <div className="pv-info-row">
            <Icon name={isVideo ? "video" : "photo"} size={20} />
            <div>
              <strong className="pv-info-name" title={media.path ?? media.name}>{media.name}</strong>
              <span>
                {[media.width && media.height ? megapixels(media.width, media.height) : null,
                  media.width && media.height ? `${number(media.width)} × ${number(media.height)}` : null,
                  isVideo && media.duration ? timeLabel(media.duration) : null,
                  bytes(media.size)].filter(Boolean).join("  ·  ")}
              </span>
            </div>
          </div>
          {(camera || media.lens) && (
            <div className="pv-info-row">
              <Icon name="eye" size={20} />
              <div>
                {camera && <strong>{camera}</strong>}
                {media.lens && <span>{media.lens}</span>}
              </div>
            </div>
          )}

          <h3 className="pv-info-section">File details</h3>
          <dl className="pv-info-list">
            <div><dt>Name</dt><dd>{media.name}</dd></div>
            <div><dt>Captured</dt><dd>{date ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—"}</dd></div>
            {media.date_source && <div><dt>Date from</dt><dd>{DATE_SOURCE[media.date_source] ?? media.date_source}</dd></div>}
            {camera && <div><dt>Camera</dt><dd>{camera}</dd></div>}
            {media.lens && <div><dt>Lens</dt><dd>{media.lens}</dd></div>}
            {hasGps && <div><dt>Location</dt><dd>{media.gps_lat!.toFixed(5)}, {media.gps_lon!.toFixed(5)}</dd></div>}
            <div><dt>Dimensions</dt><dd>{media.width && media.height ? `${number(media.width)} × ${number(media.height)}` : "Unknown"}</dd></div>
            {isVideo && <div><dt>Duration</dt><dd>{timeLabel(media.duration)}</dd></div>}
            <div><dt>Size</dt><dd>{bytes(media.size)}</dd></div>
            <div><dt>Indexed faces</dt><dd>{number(media.face_count)}</dd></div>
            <div><dt>Record</dt><dd>#{media.id}</dd></div>
            {media.deleted_at && <div><dt>Deleted</dt><dd>{new Date(media.deleted_at).toLocaleString()}</dd></div>}
            {media.has_original && <div><dt>Pre-conversion original</dt><dd title={media.original_path || undefined}>{media.original_name || "Kept on disk"}</dd></div>}
            {media.path && <div className="pv-info-wide"><dt>Location on disk</dt><dd>{media.path}</dd></div>}
          </dl>

          {media.kind === "photo" && edits ? (
            <div className="pv-info-editor">
              <EditPanel mediaId={media.id} detail={edits} cropping={cropping} draft={draft} aspect={aspect}
                frame={[media.width ?? 4, media.height ?? 3]} onCropping={onCropping} onDraft={onDraft} onAspect={onAspect} />
            </div>
          ) : isVideo && (
            <>
              <h3 className="pv-info-section">Edit</h3>
              <div className="pv-info-edit" role="group" aria-label="Rating">
                {[1, 2, 3, 4, 5].map(n => (
                  <button key={n} type="button" aria-pressed={(media.rating ?? 0) === n} disabled={action.busy}
                    className={`pv-star${(media.rating ?? 0) >= n ? " on" : ""}`} aria-label={`${n} star${n > 1 ? "s" : ""}`}
                    onClick={() => quickEdit({ rating: media.rating === n ? 0 : n })}>★</button>
                ))}
              </div>
              <div className="pv-info-edit" role="group" aria-label="Colour label">
                {LABELS.map(name => (
                  <button key={name} type="button" aria-pressed={media.label === name} disabled={action.busy}
                    className={`pv-swatch pv-swatch-${name.toLowerCase()}`} aria-label={name} title={name}
                    onClick={() => quickEdit({ label: media.label === name ? null : name })} />
                ))}
                <span className="pv-info-edit-gap" />
                <button type="button" className="pv-chip" aria-pressed={media.flag === "pick"} disabled={action.busy}
                  onClick={() => quickEdit({ flag: media.flag === "pick" ? null : "pick" })}>Pick</button>
                <button type="button" className="pv-chip" aria-pressed={media.flag === "reject"} disabled={action.busy}
                  onClick={() => quickEdit({ flag: media.flag === "reject" ? null : "reject" })}>Reject</button>
              </div>
            </>
          )}

          <div className="pv-info-quality"><QualityPanel mediaId={media.id} /></div>

          <h3 className="pv-info-section">File</h3>
          <div className="pv-info-actions">
            {isVideo && playback.needsConvert && !playback.converting && !media.missing && (
              <button type="button" className="pv-chip pv-chip-primary" onClick={onConvert}><Icon name="spark" size={16} />Convert for browser</button>
            )}
            {isVideo && playback.converting && (
              <p className="pv-info-muted pv-info-flush" role="status">
                {playback.stage}{!playback.indeterminate && playback.progress > 0 ? ` · ${Math.round(playback.progress)}%` : ""}
              </p>
            )}
            {media.has_original && (
              <a className="pv-chip" href={`/api/media/${media.id}/original`} download><Icon name="download" size={16} />Download pre-conversion original</a>
            )}
            {media.deleted_at
              ? <button type="button" className="pv-chip" disabled={action.busy} onClick={onRestore}><Icon name="restore" size={16} />Restore</button>
              : <button type="button" className="pv-chip pv-chip-danger" disabled={action.busy} onClick={onDelete}><Icon name="trash" size={16} />Delete</button>}
          </div>
          <p className="pv-info-muted pv-info-flush pv-info-small">Delete only moves items to Deleted. Originals stay on disk until removed there for good.</p>

          {media.kind === "photo" && !media.missing && <PhotoOcrSection mediaId={media.id} />}

          <h3 className="pv-info-section">Location</h3>
          {/* Square placeholder: the app is local-only, so no map tiles are fetched from a map service. */}
          <div className={`pv-info-map${hasGps ? " has-gps" : ""}`} role="img"
            aria-label={hasGps ? `Location ${media.gps_lat!.toFixed(5)}, ${media.gps_lon!.toFixed(5)}` : "No location"}>
            {hasGps ? <>
              <span className="pv-info-pin" aria-hidden="true" />
              <span className="pv-info-coords">{media.gps_lat!.toFixed(5)}, {media.gps_lon!.toFixed(5)}</span>
            </> : <span className="pv-info-coords">No location in this file</span>}
          </div>
          {hasGps && (
            <div className="pv-info-actions pv-info-actions-spaced">
              <Link className="pv-chip" to={`/map?focus=${media.id}`}><Icon name="share" size={16} />Open on Map</Link>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

function PhotoOcrSection({ mediaId }: { mediaId: number }) {
  const ocr = useResource<{ media_id: number; lines: string[]; text: string; available: boolean }>(`/media/${mediaId}/ocr`, { globalRefresh: false });
  const { notify } = useApp();
  const text = (ocr.data?.text ?? "").trim();
  if (!ocr.loading && !text) return null;
  return (
    <>
      <h3 className="pv-info-section">Text in photo</h3>
      {ocr.loading ? (
        <p className="pv-info-muted pv-info-flush pv-info-small">Reading text with on-device Vision…</p>
      ) : (
        <div className="pv-ocr-card">
          <pre className="pv-ocr-text">{text}</pre>
          <div className="pv-info-actions pv-info-actions-spaced">
            <button type="button" className="pv-chip" onClick={() => {
              void navigator.clipboard.writeText(text).then(
                () => notify("Copied text from photo."),
                () => notify("Could not copy text.", true),
              );
            }}>
              <Icon name="check" size={15} />Copy text
            </button>
          </div>
        </div>
      )}
    </>
  );
}
