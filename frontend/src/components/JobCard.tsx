import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Link } from "react-router-dom";
import { mutate, number } from "../api";
import { useAction, useApp } from "../context";
import { Badge, ConfirmDialog, ErrorNotice } from "./ui";
import { useResource } from "../hooks";
import type { Job, Library } from "../types";
import { Icon } from "./Icon";

function pauseReason(phase: string) {
  if (phase === "waiting_for_power") return "Pause on battery is enabled for this library. Connect the charger to continue automatically.";
  if (phase === "paused_in_library") return "Scanning was paused in Library settings.";
  if (phase === "paused_by_user") return "The scan was paused from the job controls.";
  return "The scan is paused. This job did not record a pause reason.";
}

/** "2 h 15 min", "12 min", "under a minute". */
function duration(seconds: number) {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function TimeLeft({ job }: { job: NonNullable<ReturnType<typeof useApp>["job"]> }) {
  const extra = job.extra;
  if (job.phase !== "indexing" || extra?.eta_seconds == null) return null;
  const rough = extra.eta_estimated ? "~" : "≈";
  const parts = [];
  if (extra.eta_photos_left) parts.push(`${number(extra.eta_photos_left)} photos · ${duration(extra.eta_photo_seconds ?? 0)}`);
  if (extra.eta_videos_left)
    parts.push(`${number(extra.eta_videos_left)} videos · ${extra.eta_estimated ? "~" : ""}${duration(extra.eta_video_seconds ?? 0)}`);
  const finish = new Date(Date.now() + extra.eta_seconds * 1000);
  const sameDay = finish.toDateString() === new Date().toDateString();
  const at = finish.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div className="job-eta" title={extra.eta_estimated ? "Video time is a rough guess until a few videos are done; it updates as the scan runs." : undefined}>
      <span className="job-eta-main">
        <Icon name="clock" size={14} />
        {rough} {duration(extra.eta_seconds)} left
        <span className="muted"> · done {sameDay ? "around" : "on"} {sameDay ? at : finish.toLocaleDateString([], { weekday: "short" }) + " " + at}</span>
      </span>
      {parts.length > 0 && <span className="job-eta-parts muted">{parts.join("  ·  ")}{job.status === "paused" ? "  ·  paused, clock stopped" : ""}</span>}
    </div>
  );
}

export function JobCard({ compact = false }: { compact?: boolean }) {
  const { job, jobError } = useApp();
  const action = useAction();
  const [cancel, setCancel] = useState(false);
  const recoverable = job?.kind !== "ingest" && job?.library_id != null && (
    job.status === "offline" || job.status === "failed" || job.status === "interrupted" ||
    job.status === "cancelled" || (job.status === "completed" && (job.failed > 0 || !!job.extra?.errors?.length))
  );
  const libraries = useResource<{ items: Library[] }>(!compact && recoverable ? "/libraries" : null);
  const library = libraries.data?.items.find(item => item.id === job?.library_id);
  const [reconnectedJob, setReconnectedJob] = useState<number | null>(null);
  if (!job)
    return compact ? (
      <div className="local-status">
        <Icon name="shield" size={16} />
        <span>
          {jobError ? "Local server unavailable" : "Private. On this device."}
        </span>
      </div>
    ) : (
      <ErrorNotice error={jobError} />
    );
  const active = ["queued", "running", "paused"].includes(job.status);
  const newFiles = job.kind === "ingest";   // files added while the app runs, scanned on their own
  const progress = job.total
    ? Math.min(100, Math.round((job.processed / job.total) * 100))
    : 0;
  if (compact)
    return (
      <Link className="sidebar-job" to="/settings" aria-label={active ? `${job.status === "paused" ? (job.phase === "waiting_for_power" ? "Paused on battery" : "Paused") : "Indexing"} ${progress}%` : `Scan ${job.status}`}>
        <span className={`status-dot${active ? " active" : job.status === "completed" ? " is-done" : job.status === "failed" || job.status === "offline" ? " is-error" : ""}`} />
        <span>
          {active
            ? `${job.status === "paused" ? (job.phase === "waiting_for_power" ? "Paused on battery" : "Paused") : newFiles ? "New files" : "Indexing"} · ${progress}%`
            : `Scan ${job.status}`}
        </span>
        <Icon name="arrow" size={14} />
      </Link>
    );
  const offline = library?.status === "offline" || (job.status === "offline" && !library && job.id !== reconnectedJob);
  const hasFailedFiles = job.failed > 0 || (library?.failed_count ?? 0) > 0;
  const disabled = action.busy || job.phase === "cancelling";
  const startScan = (retryFailed: boolean) => mutate("/index", { library_id: job.library_id, retry_failed: retryFailed });
  const reconnect = async () => {
    const result = await mutate<{ online: boolean; library: Library; error?: { message: string; next_step?: string } }>(
      `/libraries/${job.library_id}/reconnect`
    );
    if (!result.online) {
      const detail = result.error ? [result.error.message, result.error.next_step].filter(Boolean).join(" ") : result.library.status_reason;
      throw new Error(detail || "The library is still offline.");
    }
    setReconnectedJob(job.id);
  };
  const control = async (operation: "pause" | "resume") => {
    const changed = await mutate<Job>(`/index/${job.id}/${operation}`);
    if (changed.status !== (operation === "pause" ? "paused" : "running")) {
      throw new Error(`The scan is now ${changed.status}. Check its latest status before trying again.`);
    }
  };
  return (
    <section className="job-card" aria-label="Indexing job">
      <div className="job-top">
        <div className="job-icon">
          <Icon name="spark" />
        </div>
        <div>
          <p className="eyebrow">{newFiles ? "NEW FILES" : "LOCAL INDEX"} · JOB {job.id}</p>
          <h3>
            {active
              ? job.status === "paused"
                ? job.phase === "waiting_for_power" ? "Waiting for the charger" : "Taking a pause"
                : newFiles ? `Scanning ${number(job.total)} new ${job.total === 1 ? "file" : "files"}` : "Finding the familiar"
              : newFiles ? `New files ${job.status}` : `Indexing ${job.status}`}
          </h3>
        </div>
        <Badge tone={job.status === "failed" ? "red" : offline || job.failed ? "amber" : active ? "teal" : ""}>
          {job.status}
        </Badge>
      </div>
      <div className="job-progress">
        <progress
          max={Math.max(1, job.total)}
          value={Math.min(job.processed, Math.max(1, job.total))}
          aria-label="Indexing progress"
        />
        <span>
          {number(job.processed)} / {number(job.total)}
        </span>
      </div>
      {active && <TimeLeft job={job} />}
      <div className="job-stats">
        <span>{job.phase}</span>
        <span>{number(job.faces)} faces</span>
        <span>{number(job.people)} people</span>
        <span>{number(job.skipped)} skipped</span>
        <span>{number(job.failed)} failed</span>
      </div>
      {job.current_file && (
        <p className="current-file" title={job.current_file}>
          {job.current_file}
        </p>
      )}
      {job.status === "paused" && <p className="scan-reason" role="status">{pauseReason(job.phase)}</p>}
      {offline && <p className="scan-reason" role="status">
        Library offline{library?.status_reason ? ` · ${library.status_reason}` : ""}
      </p>}
      {job.status === "completed" && job.failed > 0 && <p className="scan-reason" role="status">
        {number(job.failed)} {job.failed === 1 ? "file could" : "files could"} not be indexed. Retry only those files.
      </p>}
      <ErrorNotice error={job.error || jobError} />
      {!!job.extra?.errors?.length && (
        <details className="scan-reason">
          <summary>Folder read errors ({number(job.extra.errors.length)})</summary>
          <ul>{job.extra.errors.map(({ path, reason }, index) => <li key={index}>{path || "Library folder"} · {reason}</li>)}</ul>
        </details>
      )}
      <ErrorNotice error={action.error} />
      {!newFiles && <div className="job-actions">
        {active ? (
          <>
            <Button className="button small" disabled={disabled}
              onClick={() => void action.run(() => control(job.status === "paused" ? "resume" : "pause"))}>
              <Icon name={job.status === "paused" ? "play" : "pause"} size={14} />
              {job.status === "paused" ? "Resume scan" : "Pause"}
            </Button>
            <Button className="button ghost small" onClick={() => setCancel(true)} disabled={disabled}>
              Cancel scan
            </Button>
          </>
        ) : recoverable && offline ? (
          <Button className="button small" disabled={disabled}
            onClick={() => void action.run(reconnect, "Library is back online.")}>Reconnect library</Button>
        ) : recoverable ? (
          <>
            {hasFailedFiles && <Button className="button small" disabled={disabled}
              onClick={() => void action.run(() => startScan(true))}>Retry failed files</Button>}
            {(job.status !== "completed" || !!job.extra?.errors?.length) && <Button className="button small" disabled={disabled}
              onClick={() => void action.run(() => startScan(false))}>Resume scan</Button>}
          </>
        ) : job.status === "failed" && (
          <Link className="text-link" to="/libraries">Open Libraries <Icon name="arrow" size={14} /></Link>
        )}
      </div>}
      <ConfirmDialog
        open={cancel}
        onClose={() => setCancel(false)}
        title="Cancel this scan?"
        description="Work already indexed is kept. You can start another scan from Libraries at any time."
        label="Cancel scan"
        onConfirm={() => mutate(`/index/${job.id}/cancel`)}
        success="Cancellation requested."
      />
    </section>
  );
}
