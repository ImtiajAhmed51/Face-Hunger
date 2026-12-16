import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { bytes, mutate, number } from "../api";
import { useAction, useApp } from "../context";
import { refreshData, useResource } from "../hooks";
import type { Job } from "../types";
import { Icon, type IconName } from "../components/Icon";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { ActivityLog } from "../components/Memories";
import { PackagesPanel } from "../components/Packages";
import { ModelUpgrade } from "./Storage";
import { ReviewPage } from "../components/review/ReviewPage";
import { Badge, ConfirmDialog, Empty, ErrorNotice, GallerySkeleton } from "../components/ui";

interface Problem { severity: "error" | "warning" | "info"; kind: string; message: string; count: number; sample: (number | string)[] }
interface HealthSummary {
  status: "ok" | "degraded" | "down";
  degraded: string[];
  uptime_s: number;
  checks: Record<string, { ok: boolean; [key: string]: unknown }>;
  config_warnings: string[];
}
interface Usage { bytes: number; files: number }
interface LibraryHealth {
  counts: Record<string, number>;
  storage: Record<string, Usage> & { total_bytes: number; disk: { total: number; free: number } };
  integrity: { ok: boolean; finished_at: string; problems: Problem[]; files: Record<string, number> } | null;
  embeddings: { key: string; role: string; coverage: { filled: number; total: number; ratio: number }; index_size: number | null }[];
  restored: { restored_files: number; previous_data: string } | null;
}
interface BackupList { items: { name: string; bytes: number; created_at: string }[] }

const STORAGE_LABELS: Record<string, string> = {
  database: "Database", face_embeddings: "Face embeddings", media_embeddings: "Legacy visual embeddings",
  vector_stores: "Embedding stores", thumbnails: "Thumbnails", video_previews: "Video previews", backups: "Backups",
};
const TONE = { error: "red", warning: "amber", info: "" } as const;

function useJob(kind: string): Job | undefined {
  const { jobs } = useApp();
  return jobs.find((job) => job.kind === kind && ["queued", "running", "paused"].includes(job.status));
}

function progressText(job?: Job): string {
  if (!job) return "";
  const p = job.progress ?? {};
  const phase = (p.phase as string) || job.phase;
  const pct = job.total ? ` · ${Math.round((job.processed / job.total) * 100)}%` : "";
  return `${phase}${pct}`;
}

type HealthTab = "overview" | "embeddings" | "backups" | "activity";

const HEALTH_TABS: { key: HealthTab; label: string; icon: IconName }[] = [
  { key: "overview", label: "Overview", icon: "shield" },
  { key: "embeddings", label: "Models & AI", icon: "spark" },
  { key: "backups", label: "Backups & Packages", icon: "download" },
  { key: "activity", label: "Activity", icon: "clock" },
];

export function Health() {
  const [params, setParams] = useSearchParams();
  const tab: HealthTab =
    HEALTH_TABS.find((t) => t.key === params.get("tab"))?.key ?? "overview";
  const setTab = (key: HealthTab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.set("tab", key);
        return next;
      },
      { replace: true },
    );
  const summary = useResource<HealthSummary>("/health");
  const library = useResource<LibraryHealth>("/health/library");
  const backups = useResource<BackupList>("/backup");
  const action = useAction();
  const checking = useJob("integrity_check");
  const exporting = useJob("backup_export");
  const restoring = useJob("backup_restore");
  const [restore, setRestore] = useState<string | null>(null);
  const data = library.data;
  const storageMax = data ? Math.max(1, ...Object.keys(STORAGE_LABELS).map((k) => data.storage[k]?.bytes ?? 0)) : 1;
  const activeTabMeta = HEALTH_TABS.find((t) => t.key === tab);

  return (
    <ReviewPage
      className="review-hub-page health-hub-page"
      title="Library health"
      stats={
        (summary.data || data) && (
          <div className="photos-hero-stats" aria-label="Library health summary">
            {summary.data && (
              <span className="photos-stat-pill">
                <strong>
                  {summary.data.status === "ok"
                    ? "Healthy"
                    : summary.data.status}
                </strong>{" "}
                {Math.round(summary.data.uptime_s / 60)}m up
              </span>
            )}
            {data && (
              <>
                <span className="photos-stat-pill">
                  <strong>{bytes(data.storage.disk.free)}</strong> Free disk
                </span>
                <span className="photos-stat-pill">
                  <strong>{bytes(data.storage.total_bytes)}</strong> Index
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(data.counts.media)}</strong> Media
                </span>
              </>
            )}
          </div>
        )
      }
      action={
        <>
          <Button
            className="button primary health-check-btn"
            disabled={!!checking || action.busy}
            onClick={() => void action.run(() => mutate("/health/check", {}), "Integrity check started.")}
          >
            <Icon name="shield" size={16} />
            {checking ? `Checking… ${progressText(checking)}` : "Run integrity check"}
          </Button>
          <Link className="button photos-organize" to="/storage">
            <Icon name="drive" size={16} />
            Storage
          </Link>
          <Link className="button photos-organize" to="/settings">
            <Icon name="settings" size={16} />
            Settings
          </Link>
        </>
      }
      rail={
        <MediaFilterRail
          label="Health section"
          selected={tab}
          choices={HEALTH_TABS.map(({ key, label, icon }) => ({ key, label, icon }))}
          onSelect={(key) => {
            const next = HEALTH_TABS.find((item) => item.key === key);
            if (next) setTab(next.key);
          }}
        />
      }
    >
      <ErrorNotice error={summary.error || library.error || backups.error || action.error}
        retry={() => { summary.reload(); library.reload(); backups.reload(); }} />
      {(summary.loading || library.loading) && !summary.data && !data ? <GallerySkeleton label="Checking your library" /> : null}
      {data?.restored && (
        <p className="health-restored-note" role="status">
          <Icon name="restore" size={16} />
          <span>
            A backup was restored at startup ({data.restored.restored_files} files). Your previous data is kept in{" "}
            <code>{data.restored.previous_data}</code>.
          </span>
        </p>
      )}
      <section className="health-panel" aria-label={activeTabMeta?.label}>
        {tab === "overview" && (
          <div className="health-layout">
            <div className="health-primary">
              {summary.data && (
                <section className="settings-section" aria-labelledby="status-heading">
                  <div className="section-heading">
                    <div>
                      <h2 id="status-heading">System status</h2>
                      <p>Up for {Math.round(summary.data.uptime_s / 60)} min · Checks never alter originals</p>
                    </div>
                    <Badge tone={summary.data.status === "ok" ? "teal" : summary.data.status === "down" ? "red" : "amber"}>
                      {summary.data.status === "ok" ? "All systems normal" : `Degraded: ${summary.data.degraded.join(", ")}`}
                    </Badge>
                  </div>
                  <div className="health-checks-grid">
                    {Object.entries(summary.data.checks).map(([name, check]) => (
                      <div key={name} className="health-check-tile">
                        <span className="health-check-name">
                          <span className={`health-check-dot ${check.ok ? "is-ok" : "is-bad"}`} aria-hidden="true" />
                          {name}
                        </span>
                        <span className="health-check-val">
                          {check.ok ? "OK" : "Needs attention"}
                          {name === "disk" ? ` · ${bytes(Number(check.free_bytes))} free` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                  {summary.data.config_warnings.map((warning) => (
                    <p key={warning} className="health-warning-note" role="note">
                      <Icon name="alert" size={16} />
                      <span>{warning}</span>
                    </p>
                  ))}
                </section>
              )}

              {data && (
                <section className="settings-section" aria-labelledby="integrity-heading">
                  <div className="section-heading">
                    <div>
                      <h2 id="integrity-heading">Integrity</h2>
                      <p>{data.integrity ? `Last checked ${new Date(data.integrity.finished_at).toLocaleString()}` : "Verify originals, checksums, and database structure"}</p>
                    </div>
                    {data.integrity && <Badge tone={data.integrity.ok ? "teal" : "red"}>{data.integrity.ok ? "No errors" : "Errors found"}</Badge>}
                  </div>
                  {!data.integrity ? (
                    <Empty icon="shield" title="No integrity report yet"
                      description="Run an integrity check above to verify originals on disk, embedding checksums, vector indexes and database structure." />
                  ) : data.integrity.problems.length === 0 ? (
                    <p className="health-ok-note">
                      Everything checked out: {number(data.integrity.files.checked)} originals, every embedding store and index.
                    </p>
                  ) : (
                    <ul className="health-problems" aria-label="Problems found">
                      {data.integrity.problems.map((problem) => (
                        <li key={problem.kind}>
                          <Badge tone={TONE[problem.severity]}>{problem.severity}</Badge>
                          <span>{problem.message}</span>
                          {problem.sample.length > 0 && <span className="muted small-text">e.g. {problem.sample.slice(0, 5).join(", ")}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </div>

            {data && (
              <aside className="health-secondary">
                <section className="settings-section" aria-labelledby="storage-heading">
                  <div className="section-heading">
                    <div>
                      <h2 id="storage-heading">Storage</h2>
                      <p>{bytes(data.storage.total_bytes)} used by Face Hunger · {bytes(data.storage.disk.free)} free</p>
                    </div>
                  </div>
                  <ul className="health-bars health-bars-stacked">
                    {Object.entries(STORAGE_LABELS).map(([key, label]) => (
                      <li key={key}>
                        <div className="health-bar-head">
                          <span className="health-bar-title">{label}</span>
                          <span className="health-bar-value">{bytes(data.storage[key]?.bytes ?? 0)}</span>
                        </div>
                        <meter min={0} max={storageMax} value={data.storage[key]?.bytes ?? 0} aria-label={`${label} size`} />
                      </li>
                    ))}
                  </ul>
                  <div className="health-counts-grid">
                    <div><span>Media</span><strong>{number(data.counts.media)}</strong></div>
                    <div><span>Missing</span><strong>{number(data.counts.missing)}</strong></div>
                    <div><span>Failed</span><strong>{number(data.counts.failed)}</strong></div>
                    <div><span>People</span><strong>{number(data.counts.people)}</strong></div>
                    <div><span>Originals</span><strong>{bytes(data.counts.original_bytes)}</strong></div>
                  </div>
                </section>
              </aside>
            )}
          </div>
        )}

        {tab === "embeddings" && data && (
          <div className="health-layout">
            <div className="health-primary">
              <section className="settings-section" aria-labelledby="embeddings-heading">
                <div className="section-heading">
                  <div>
                    <h2 id="embeddings-heading">Embeddings</h2>
                    <p>Vector index coverage across installed models</p>
                  </div>
                  <Button className="button small" disabled={action.busy}
                    onClick={() => void action.run(() => mutate("/jobs", { kind: "embed_backfill", priority: 80 }), "Embedding job queued.")}>
                    <Icon name="spark" size={16} />Compute missing
                  </Button>
                </div>
                <ul className="health-bars health-bars-stacked">
                  {data.embeddings.map((space) => (
                    <li key={space.key}>
                      <div className="health-bar-head">
                        <span className="health-bar-title">
                          {space.key}
                          <span className="health-role-pill">{space.role}</span>
                        </span>
                        <span className="health-bar-value">{number(space.coverage.filled)} / {number(space.coverage.total)}</span>
                      </div>
                      <progress max={Math.max(1, space.coverage.total)} value={space.coverage.filled}
                        aria-label={`${space.key} coverage`} />
                    </li>
                  ))}
                </ul>
              </section>
            </div>
            <aside className="health-secondary">
              <ModelUpgrade />
            </aside>
          </div>
        )}

        {tab === "backups" && (
          <div className="health-layout health-two-col">
            <section className="settings-section" aria-labelledby="backup-heading">
              <div className="section-heading">
                <div>
                  <h2 id="backup-heading">Backups</h2>
                  <p>Index, embeddings and people. Originals are never included.</p>
                </div>
                <Button className="button primary small" disabled={!!exporting || action.busy}
                  onClick={() => void action.run(() => mutate("/backup/export", {}), "Backup started.")}>
                  <Icon name="download" size={16} />
                  {exporting ? `Backing up… ${progressText(exporting)}` : "Create backup"}
                </Button>
              </div>
              {restoring && <p className="small-text muted" role="status">Verifying backup… {progressText(restoring)}</p>}
              {!backups.data?.items.length ? (
                <p className="health-empty-note">No backups yet. They are written to your data folder under exports/.</p>
              ) : (
                <ul className="health-backups">
                  {backups.data.items.map((item) => (
                    <li key={item.name}>
                      <span>{new Date(item.created_at).toLocaleString()} · {bytes(item.bytes)}</span>
                      <a className="text-link" href={`/api/backup/files/${item.name}`} download>Download</a>
                      <Button className="text-link" disabled={!!restoring || action.busy} onClick={() => setRestore(item.name)}>Restore…</Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <PackagesPanel />
          </div>
        )}

        {tab === "activity" && <ActivityLog />}
      </section>
      <ConfirmDialog
        open={restore !== null}
        onClose={() => setRestore(null)}
        title="Restore this backup?"
        description="The backup is verified and applied the next time Face Hunger starts. Your current index is moved aside to data/backups/, not deleted. Type RESTORE to continue."
        label="Restore on restart"
        confirmation="RESTORE"
        onConfirm={async () => { if (restore) await mutate("/backup/restore", { name: restore }); refreshData(); }}
        success="Backup verified in the background. Restart Face Hunger to apply it."
      />
    </ReviewPage>
  );
}
