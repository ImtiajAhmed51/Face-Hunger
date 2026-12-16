import { ReviewPage } from "../components/review/ReviewPage";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { Button } from "@/components/primitives/button";
import { Fragment, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { batch, mutate, number } from "../api";
import { useAction, useApp } from "../context";
import { useResource, useSelection } from "../hooks";
import type { Cleanup as CleanupData, CleanupCounts, Library, Media, Person } from "../types";
import { Icon, type IconName } from "../components/Icon";
import { MediaCollection, MediaGrid } from "../components/MediaGrid";
import { useViewer } from "../contexts/ViewerContext";
import { DeletedFaces } from "../components/PersonFaces";
import {
  Badge,
  ConfirmDialog,
  Dialog,
  Empty,
  ErrorNotice,
  GallerySkeleton,
  Thumbnail,
} from "../components/ui";
import { faceThumb } from "../lib/faceThumb";
import { MergePlanDialog } from "../components/MergePreview";

function DuplicatePair({
  a,
  b,
  similarity,
  evidence,
  confidence,
  onSkipped,
}: {
  a: Person;
  b: Person;
  similarity: number;
  confidence?: "high" | "medium" | "low";
  evidence?: { a_media: number; b_media: number };
  onSkipped?: () => void;
}) {
  const [target, setTarget] = useState(b.id);
  const [merge, setMerge] = useState(false);
  const [gone, setGone] = useState(false);
  const action = useAction();
  const source = target === a.id ? b : a;
  const destination = target === a.id ? a : b;
  if (gone) return null;
  return (
    <article className="duplicate-card">
      <div className="duplicate-people">
        {[a, b].map((person, index) => (
          <Fragment key={person.id}>
            {index === 1 && (
              <span className="duplicate-link" aria-hidden="true">
                <Icon name="merge" />
              </span>
            )}
            <Link to={`/people/${person.id}`}>
              <Thumbnail
                src={
                  person.representative_face_id
                    ? faceThumb(person.representative_face_id)
                    : null
                }
                alt={person.display_name}
                icon="people"
              />
              <strong>{person.display_name}</strong>
              <span>{number(person.face_count)} faces</span>
            </Link>
          </Fragment>
        ))}
      </div>
      <div className="duplicate-details">
        <div className="duplicate-badges">
          {confidence && (
            <Badge tone={confidence === "high" ? "teal" : confidence === "medium" ? "amber" : "red"}>
              {confidence === "high" ? "Very likely same" : confidence === "medium" ? "Probably same" : "Maybe same"}
            </Badge>
          )}
          <Badge tone="amber">Cosine score {similarity.toFixed(2)}</Badge>
        </div>
        <p className="duplicate-evidence">{evidence ? `Compared using ${evidence.a_media} and ${evidence.b_media} separate appearances.` : "Could these be the same person?"}</p>
        <p className="muted small-text duplicate-disclaimer">This score is not the probability that they are the same person.</p>
        <label className="field">
          Keep this profile when merging
          <select
            value={target}
            onChange={(event) => setTarget(Number(event.target.value))}
          >
            <option value={a.id}>
              {a.display_name} (#{a.id})
            </option>
            <option value={b.id}>
              {b.display_name} (#{b.id})
            </option>
          </select>
        </label>
        <div className="inline-actions">
          <Button
            className="button primary small"
            disabled={action.busy}
            onClick={() => setMerge(true)}
          >
            <Icon name="merge" size={16} />
            Merge
          </Button>
          <Button
            className="button small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await mutate("/cleanup/separate", {
                  person_a: a.id,
                  person_b: b.id,
                });
                setGone(true);
                onSkipped?.();
              }, "Skipped — will not suggest this pair again. Fresh suggestions load next.")
            }
          >
            Skip / not the same
          </Button>
        </div>
      </div>
      {merge && (
        <MergePlanDialog merges={[{ source, target: destination }]} onClose={() => setMerge(false)}
          onDone={() => { setMerge(false); setGone(true); onSkipped?.(); }} />
      )}
    </article>
  );
}

function IssueMedia({ items, missing }: { items: Media[]; missing?: boolean }) {
  const viewer = useViewer();
  const [remove, setRemove] = useState(false);
  const [retry, setRetry] = useState(false);
  const [library, setLibrary] = useState("");
  const libraries = useResource<{ items: Library[] }>(
    retry ? "/libraries" : null,
  );
  const selection = useSelection(items.map((item) => item.id).join(","));
  const action = useAction();
  const { job } = useApp();
  const active = !!job && ["running", "queued", "paused"].includes(job.status);
  return (
    <section className="collection cleanup-issues">
      <div className="issue-help">
        <span className="issue-help-icon" aria-hidden="true">
          <Icon name={missing ? "folder" : "alert"} size={18} />
        </span>
        <p>
          {missing
            ? "Reconnect the drive or restore files to their original paths, then run Check library health. Removing a record only changes the local index."
            : "Load the local model, check file permissions, then retry failed files in the affected library. Open a file to inspect its metadata."}
        </p>
      </div>
      <div className="collection-bar">
        <label className="check-label">
          <input
            type="checkbox"
            ref={node => { if (node) node.indeterminate = selection.selected.size > 0 && selection.selected.size < items.length; }}
            disabled={!items.length}
            checked={
              !!items.length &&
              items.every((item) => selection.selected.has(item.id))
            }
            onChange={() => selection.all(items.map((item) => item.id))}
          />
          Select listed files
        </label>
        <span className="people-count-pill" role="status">{number(selection.selected.size)} selected · {number(items.length)} listed</span>
        <div className="inline-actions">
          {!missing && (
            <Button
              className="button small"
              disabled={active}
              title={
                active ? "Finish or cancel the active job first" : undefined
              }
              onClick={() => setRetry(true)}
            >
              <Icon name="restore" size={16} />
              Retry failed files
            </Button>
          )}
          <Button
            className="button small danger-text"
            disabled={!selection.selected.size}
            onClick={() => setRemove(true)}
          >
            Remove selected records
          </Button>
        </div>
      </div>
      {items.length ? (
        <MediaGrid
          items={items}
          selected={selection.selected}
          onSelect={selection.toggle}
          onOpen={(id: number) => viewer.openIds(items.map((item) => item.id), id)}
        />
      ) : (
        <Empty
          icon={missing ? "folder" : "check"}
          title={
            missing
              ? "Everything is where it belongs"
              : "No failed files listed"
          }
          description={
            missing
              ? "No missing files were reported. Run a health check after reconnecting drives or moving files."
              : "If a future scan encounters files it cannot process, they will appear here."
          }
        />
      )}

      <ConfirmDialog
        open={remove}
        onClose={() => setRemove(false)}
        title="Remove selected index records?"
        description="Originals are never removed. These media records will be soft-deleted and can be restored in Deleted records."
        label="Remove from index"
        onConfirm={async () => {
          await batch([...selection.selected], (id) =>
            mutate(`/media/${id}`, undefined, "DELETE"),
          );
          selection.clear();
        }}
        success="Selected index records removed."
      />
      <Dialog
        open={retry}
        onClose={() => setRetry(false)}
        title="Retry failed files"
        busy={action.busy}
      >
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!library) return;
            if (
              await action.run(
                () =>
                  mutate("/index", {
                    library_id: Number(library),
                    retry_failed: true,
                  }),
                "Retry scan started. Track progress in Settings.",
              )
            )
              setRetry(false);
          }}
        >
          <div className="dialog-body">
            <p>
              Choose the library to retry. Only one indexing job can run at a
              time.
            </p>
            <ErrorNotice
              error={libraries.error || action.error}
              retry={libraries.reload}
            />
            {libraries.loading ? (
              <GallerySkeleton label="Loading libraries" />
            ) : (
              <label className="field">
                Library
                <select
                  value={library}
                  onChange={(event) => setLibrary(event.target.value)}
                  required
                >
                  <option value="">Choose a library</option>
                  {libraries.data?.items.map((item) => (
                    <option value={item.id} key={item.id}>
                      {item.name} - {item.path}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="dialog-footer">
            <Button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() => setRetry(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="button primary"
              disabled={action.busy || !library || active}
            >
              {action.busy ? "Starting..." : "Retry failed files"}
            </Button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}


function SoftOriginalsPanel({
  items,
  onChanged,
  onPurgeAll,
}: {
  items: {
    media_id: number;
    media_name: string | null;
    original_path: string;
    original_name: string;
    size: number;
  }[];
  onChanged: () => void;
  onPurgeAll: () => void;
}) {
  const action = useAction();
  const [deletingItem, setDeletingItem] = useState<typeof items[number] | null>(null);
  const totalBytes = items.reduce((s, i) => s + (i.size || 0), 0);
  if (!items.length) {
    return (
      <Empty
        icon="photo"
        title="No kept originals"
        description="Kept originals from earlier in-place conversions appear here. New manual conversions leave the original in place and put playback copies under Conversion backups."
      />
    );
  }
  return (
    <div className="soft-originals-panel">
      <ErrorNotice error={action.error} />
      <div className="collection-bar cleanup-backups-toolbar">
        <p className="muted small-text">
          {items.length} soft-kept file{items.length === 1 ? "" : "s"} ·{" "}
          {(totalBytes / (1024 * 1024)).toFixed(1)} MB on disk. Restore puts the
          original back in place (converted MP4 is kept as *.lfs_converted backup).
        </p>
        <div className="inline-actions">
          <Button
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                const result = await mutate<{ restored: number; failed: unknown[] }>(
                  "/media/soft-originals/restore-all",
                  {},
                );
                onChanged();
                const failed = result?.failed?.length ?? 0;
                if (failed) {
                  throw new Error(
                    `Restored ${result?.restored ?? 0}; ${failed} failed. Check paths and retry.`,
                  );
                }
              }, "All originals restored to their previous paths.")
            }
          >
            <Icon name="restore" size={16} />
            Restore all
          </Button>
          <Button className="button danger" onClick={onPurgeAll} disabled={action.busy}>
            <Icon name="trash" size={16} />
            Delete all permanently
          </Button>
        </div>
      </div>
      <div className="soft-originals-list">
        {items.map((item) => (
          <article key={`${item.media_id}:${item.original_path}`} className="soft-original-row">
            <div className="soft-original-info">
              <strong title={item.original_path}>{item.original_name}</strong>
              <span className="muted small-text soft-original-meta">
                Media #{item.media_id}
                {item.media_name ? ` · ${item.media_name}` : ""} ·{" "}
                {(item.size / (1024 * 1024)).toFixed(1)} MB
              </span>
              <span className="muted small-text soft-original-path" title={item.original_path}>
                {item.original_path}
              </span>
            </div>
            <div className="inline-actions">
              <Button
                className="button small"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await mutate(`/media/${item.media_id}/soft-original/restore`, {
                      original_path: item.original_path,
                    });
                    onChanged();
                  }, "Original restored; converted file kept as backup.")
                }
              >
                <Icon name="restore" size={14} />
                Restore
              </Button>
              <a className="button small" href={`/api/media/${item.media_id}/original`} download>
                Download
              </a>
              <Button
                className="button small danger"
                disabled={action.busy}
                onClick={() => setDeletingItem(item)}
              >
                Delete forever
              </Button>
            </div>
          </article>
        ))}
      </div>
      <ConfirmDialog
        open={deletingItem !== null}
        onClose={() => setDeletingItem(null)}
        title="Delete original forever?"
        description={`Permanently delete ${deletingItem?.original_name ?? deletingItem?.media_name ?? "this original"} from disk. This cannot be undone.`}
        label="Delete forever"
        onConfirm={async () => {
          if (!deletingItem) return;
          await mutate(`/media/${deletingItem.media_id}/soft-original`, undefined, "DELETE");
          onChanged();
        }}
        success="Original permanently deleted."
      />
    </div>
  );
}



function ConvertedBackupsPanel({
  items,
  onChanged,
  onPurgeAll,
}: {
  items: {
    path: string;
    name: string;
    size: number;
    media_id: number | null;
    media_name: string | null;
    kind?: "playback_cache" | "unverified_backup";
  }[];
  onChanged: () => void;
  onPurgeAll: () => void;
}) {
  const action = useAction();
  const [deletingBackup, setDeletingBackup] = useState<typeof items[number] | null>(null);
  const totalBytes = items.reduce((s, i) => s + (i.size || 0), 0);
  const hasPlaybackCopies = items.some(item => item.kind === "playback_cache");
  if (!items.length) {
    return (
      <Empty
        icon="photo"
        title="No conversion backups"
        description="Manual conversion playback copies and older *.lfs_converted backups appear here. No generated copies are on disk right now."
      />
    );
  }
  return (
    <div className="soft-originals-panel">
      <ErrorNotice error={action.error} />
      <div className="collection-bar cleanup-backups-toolbar">
        <p className="muted small-text">
          {items.length} converted backup{items.length === 1 ? "" : "s"} ·{" "}
          {(totalBytes / (1024 * 1024)).toFixed(1)} MB. Older backups without a verified conversion record are kept for manual review.
        </p>
        <div className="inline-actions">
          <Button className="button danger" onClick={onPurgeAll} disabled={action.busy || !hasPlaybackCopies}>
            <Icon name="trash" size={16} />
            Delete playback copies
          </Button>
        </div>
      </div>
      <div className="soft-originals-list">
        {items.map((item) => (
          <article key={item.path} className="soft-original-row">
            <div className="soft-original-info">
              <strong title={item.path}>{item.name}</strong>
              <span className="muted small-text soft-original-meta">
                {item.media_id != null ? `Media #${item.media_id}` : "Unlinked"}
                {item.media_name ? ` · ${item.media_name}` : ""} ·{" "}
                {(item.size / (1024 * 1024)).toFixed(1)} MB
              </span>
              <span className="muted small-text soft-original-path" title={item.path}>
                {item.path}
              </span>
            </div>
            <div className="inline-actions">
              {item.kind === "playback_cache" ? <Button
                className="button small danger"
                disabled={action.busy}
                onClick={() => setDeletingBackup(item)}
              >
                Delete forever
              </Button> : <span className="muted small-text">Review manually</span>}
            </div>
          </article>
        ))}
      </div>
      <ConfirmDialog
        open={deletingBackup !== null}
        onClose={() => setDeletingBackup(null)}
        title="Delete converted backup forever?"
        description={`Permanently delete ${deletingBackup?.name ?? "this backup"} from disk. Your original file stays unchanged.`}
        label="Delete forever"
        onConfirm={async () => {
          if (!deletingBackup) return;
          await mutate("/media/converted-backups/delete", { path: deletingBackup.path });
          onChanged();
        }}
        success="Converted backup deleted."
      />
    </div>
  );
}


type TabKey = "failed" | "missing" | "deleted" | "people" | "originals" | "converted";
const TABS: { key: TabKey; label: string; icon: IconName }[] = [
  { key: "failed", label: "Failed files", icon: "alert" },
  { key: "missing", label: "Missing files", icon: "folder" },
  { key: "deleted", label: "Deleted records", icon: "trash" },
  { key: "people", label: "Duplicate people", icon: "people" },
  { key: "originals", label: "Kept originals", icon: "restore" },
  { key: "converted", label: "Conversion backups", icon: "layers" },
];
type PossiblePeople = CleanupData["possible_people"];
type SoftOriginalItem = Parameters<typeof SoftOriginalsPanel>[0]["items"][number];
type ConvertedItem = Parameters<typeof ConvertedBackupsPanel>[0]["items"][number];

/**
 * Cleanup, one tab at a time. The page opens with quick counts only; each tab loads its own data when you
 * open it (the face comparison and the folder scans take seconds, so they never hold up the page).
 * The open tab is kept in the address (#/cleanup?tab=…), so each tab can be linked and reloaded.
 */
export function Cleanup() {
  const [params, setParams] = useSearchParams();
  const tab: TabKey = TABS.find((t) => t.key === params.get("tab"))?.key ?? "failed";
  const setTab = (key: TabKey) => setParams((p) => { const next = new URLSearchParams(p); next.set("tab", key); return next; }, { replace: true });
  // Tabs opened once stay counted: their (cached) results feed the counts at the top.
  const [visited, setVisited] = useState<Set<TabKey>>(() => new Set([tab]));
  useEffect(() => { setVisited((v) => (v.has(tab) ? v : new Set(v).add(tab))); }, [tab]);
  const summary = useResource<CleanupCounts>("/cleanup/summary");
  const people = useResource<{ items: PossiblePeople }>(visited.has("people") ? "/cleanup/people" : null);
  const originals = useResource<{ items: SoftOriginalItem[] }>(visited.has("originals") ? "/cleanup/originals" : null);
  const converted = useResource<{ items: ConvertedItem[] }>(visited.has("converted") ? "/cleanup/converted" : null);
  const action = useAction();
  const counts = summary.data;
  const count = (key: TabKey): number | null => {
    if (key === "people") return people.data ? people.data.items.length : null;
    if (key === "originals") return originals.data ? originals.data.items.length : null;
    if (key === "converted") return converted.data ? converted.data.items.length : null;
    if (!counts) return null;
    return key === "failed" ? counts.failed : key === "missing" ? counts.missing : counts.deleted_faces;
  };
  return (
    <ReviewPage
      className="review-hub-page cleanup-hub-page"
      title="Cleanup"
      stats={
        counts && (
          <div className="photos-hero-stats" aria-label="Cleanup summary">
            <span className="photos-stat-pill">
              <strong>{number(counts.failed)}</strong> Failed
            </span>
            <span className="photos-stat-pill">
              <strong>{number(counts.missing)}</strong> Missing
            </span>
            <span className="photos-stat-pill">
              <strong>{number(counts.deleted_faces)}</strong> Deleted faces
            </span>
            <span className="photos-stat-pill">
              <strong>{number(counts.low_confidence)}</strong> Low confidence
            </span>
          </div>
        )
      }
      action={
        <>
          <Button
            className="button primary cleanup-health-btn"
            disabled={action.busy}
            onClick={() => void action.run(() => mutate("/cleanup/check"), "Library health check completed.")}
          >
            <Icon name="shield" size={16} />
            {action.busy ? "Checking…" : "Check library health"}
          </Button>
          <Link className="button photos-organize" to="/duplicates">
            <Icon name="merge" size={16} />
            Duplicates
          </Link>
          <Link className="button photos-organize" to="/review">
            <Icon name="review" size={16} />
            Face review
            {counts && counts.unreviewed > 0 ? (
              <span className="cleanup-action-count">{number(counts.unreviewed)}</span>
            ) : null}
          </Link>
        </>
      }
      rail={
        <MediaFilterRail
          label="Cleanup category"
          selected={tab}
          choices={TABS.map(({ key, label, icon }) => {
            const total = count(key);
            return { key, icon, label: total == null ? label : `${label} · ${number(total)}`, accessibleLabel: label };
          })}
          onSelect={key => {
            const next = TABS.find(item => item.key === key);
            if (next) setTab(next.key);
          }}
        />
      }
    >
      <ErrorNotice error={action.error} />
      <ErrorNotice error={summary.error} retry={summary.reload} />
      <section className="cleanup-panel" aria-label={TABS.find(item => item.key === tab)?.label}>
        {tab === "failed" && <FilesTab key="failed" kind="failed" />}
        {tab === "missing" && <FilesTab key="missing" kind="missing" />}
        {tab === "deleted" && <DeletedTab />}
        {tab === "people" && <PeopleTab resource={people} />}
        {tab === "originals" && <OriginalsTab resource={originals} />}
        {tab === "converted" && <ConvertedTab resource={converted} />}
      </section>
    </ReviewPage>
  );
}

type Loaded<T> = { data?: T; loading: boolean; error: string; reload: () => void };

function FilesTab({ kind }: { kind: "failed" | "missing" }) {
  const list = useResource<{ items: Media[] }>(`/cleanup/files?kind=${kind}`);
  return (
    <>
      <ErrorNotice error={list.error} retry={list.reload} />
      {list.loading && !list.data && <GallerySkeleton label={kind === "failed" ? "Finding files that failed" : "Finding missing files"} />}
      {list.data && <IssueMedia items={list.data.items} missing={kind === "missing"} />}
    </>
  );
}

function PeopleTab({ resource }: { resource: Loaded<{ items: PossiblePeople }> }) {
  const pairs = resource.data?.items ?? [];
  return (
    <>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data && <GallerySkeleton label="Comparing faces between people — this takes a few seconds" />}
      {resource.data && (pairs.length ? (
        <>
          <div className="issue-help cleanup-people-note">
            <span className="issue-help-icon" aria-hidden="true">
              <Icon name="people" size={18} />
            </span>
            <p>
              Pairs are ranked by how alike their best face crops are. Use{" "}
              <strong>Skip / not the same</strong> to hide a pair forever
              and load fresher suggestions. Merge only when you are sure.
              For photo/video file duplicates, open the{" "}
              <Link to="/duplicates">Duplicates</Link> tab.
            </p>
          </div>
          <div className="duplicate-grid">
            {pairs.map((pair) => (
              <DuplicatePair
                key={`${pair.a.id}:${pair.b.id}`}
                {...pair}
                onSkipped={() => resource.reload()}
              />
            ))}
          </div>
        </>
      ) : (
        <Empty
          icon="people"
          title="Every connection has its own place"
          description="No strong duplicate suggestions right now. After you skip noisy pairs or run a new scan, better matches can appear here. Photo and video duplicates are in the Duplicates tab."
        />
      ))}
    </>
  );
}

function OriginalsTab({ resource }: { resource: Loaded<{ items: SoftOriginalItem[] }> }) {
  const [purgeOpen, setPurgeOpen] = useState(false);
  return (
    <>
      <ConfirmDialog
        open={purgeOpen}
        onClose={() => setPurgeOpen(false)}
        title="Delete all kept originals?"
        description="This permanently deletes every soft-kept pre-conversion file (*.lfs_original) from disk. Converted MP4 files stay. This cannot be undone."
        label="Delete all forever"
        confirmation="DELETE"
        onConfirm={async () => {
          await mutate("/media/soft-originals/purge", {});
          resource.reload();
        }}
        success="All kept originals permanently deleted."
      />
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data && <GallerySkeleton label="Looking through your library folders — this takes a few seconds" />}
      {resource.data && (
        <SoftOriginalsPanel items={resource.data.items} onChanged={() => resource.reload()} onPurgeAll={() => setPurgeOpen(true)} />
      )}
    </>
  );
}

function ConvertedTab({ resource }: { resource: Loaded<{ items: ConvertedItem[] }> }) {
  const [purgeOpen, setPurgeOpen] = useState(false);
  return (
    <>
      <ConfirmDialog
        open={purgeOpen}
        onClose={() => setPurgeOpen(false)}
        title="Delete generated playback copies?"
        description="This clears generated playback copies. Older restore backups and library files stay on disk. You can generate a new playback copy when needed."
        label="Delete playback copies"
        confirmation="DELETE"
        onConfirm={async () => {
          await mutate("/media/converted-backups/purge", {});
          resource.reload();
        }}
        success="All conversion backups permanently deleted."
      />
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data && <GallerySkeleton label="Looking for conversion backups" />}
      {resource.data && (
        <ConvertedBackupsPanel items={resource.data.items} onChanged={() => resource.reload()} onPurgeAll={() => setPurgeOpen(true)} />
      )}
    </>
  );
}

function DeletedTab() {
  const [deletedTab, setDeletedTab] = useState<"faces" | "media">("faces");
  return (
    <div className="cleanup-deleted-stack">
      <MediaFilterRail label="Deleted record type" selected={deletedTab}
        choices={[
          { key: "faces", label: "Face records", icon: "people" },
          { key: "media", label: "Media records", icon: "photo" },
        ]}
        onSelect={key => setDeletedTab(key === "media" ? "media" : "faces")} />
      {deletedTab === "faces" ? (
        <DeletedFaces />
      ) : (
        <MediaCollection
          compact
          tools={false}
          filters={{ deleted: true, excluded: true }}
          emptyTitle="No deleted media"
          emptyDescription="Soft-deleted media records will appear here for restoration."
        />
      )}
    </div>
  );
}
