import { ReviewPage } from "../components/review/ReviewPage";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { saveSettings } from "../queryClient";
import { Button } from "@/components/primitives/button";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { bytes, mutate } from "../api";
import { useAction, useApp } from "../context";
import { useResource } from "../hooks";
import type {
  Engine,
  Exclusion,
  Settings as SettingsData,
} from "../types";
import { Icon, type IconName } from "../components/Icon";
import { JobCard } from "../components/JobCard";
import { Libraries } from "../components/Libraries";
import { useViewer } from "../contexts/ViewerContext";
import { ViewerAccess } from "../components/ViewerAccess";
import {
  Badge,
  ConfirmDialog,
  Dialog,
  ErrorNotice,
  GallerySkeleton,
} from "../components/ui";
import { EngineStatus } from "./Home";
import { undoAudit } from "../audit";

type AutotuneReport = {
  threshold: number;
  suggested: number;
  f_beta: number;
  precision: number;
  recall: number;
  n_samples: number;
};

function preferenceValues(settings: SettingsData) {
  return {
    matching_threshold: settings.matching_threshold,
    review_threshold: settings.review_threshold,
    detection_size: settings.detection_size,
    video_interval: settings.video_interval,
    adaptive_video: settings.adaptive_video ?? true,
    theme: settings.theme,
    dino_similarity_threshold: settings.dino_similarity_threshold ?? 0.92,
    video_min_sharpness: settings.video_min_sharpness ?? 45,
    video_min_face_px: settings.video_min_face_px ?? 48,
  };
}

function Preferences({ settings }: { settings: SettingsData }) {
  const saved = preferenceValues(settings);
  const [changes, setChanges] = useState<Partial<ReturnType<typeof preferenceValues>>>({});
  const draft = { ...saved, ...changes };
  const action = useAction();
  const autotune = useAction();
  const { setTheme, notify } = useApp();
  const dirty = Object.entries(changes).some(([key, value]) => saved[key as keyof typeof saved] !== value);
  function setPreference<K extends keyof typeof saved>(key: K, value: (typeof saved)[K]) {
    setChanges(current => {
      const next = { ...current };
      if (saved[key] === value) delete next[key];
      else next[key] = value;
      return next;
    });
  }
  return (
    <form className="settings-section settings-preferences"
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty) return;
        void action.run(async () => {
          const updated = await saveSettings(changes);
          if (changes.theme !== undefined) setTheme(updated.theme);
          setChanges({});
        }, "Preferences saved.");
      }}>
      <div className="section-heading">
        <h2 tabIndex={-1} id="recognition-heading">Preferences</h2>
        <Button
          type="submit"
          className="button primary small"
          disabled={!dirty || action.busy}
        >
          {action.busy ? "Saving..." : "Save changes"}
        </Button>
      </div>
      <fieldset className="settings-fields preference-controls" disabled={action.busy}>
        <fieldset className="theme-fieldset">
          <legend>Appearance</legend>
          <div className="theme-options">
            {([
              ["light", "Light", "sun"],
              ["dark", "Dark", "moon"],
              ["system", "System", "monitor"],
            ] as const).map(([theme, label, icon]) => (
              <label key={theme} className={`theme-option${draft.theme === theme ? " active" : ""}`}>
                <input type="radio" name="theme" value={theme} checked={draft.theme === theme}
                  onChange={() => setPreference("theme", theme)} />
                <Icon name={icon} size={16} />
                {label}
              </label>
            ))}
          </div>
          <p className="muted small-text">System follows your device. Save changes to apply your appearance.</p>
        </fieldset>
        <div className="setting-row">
          <div>
            <label htmlFor="matching-threshold">Matching threshold</label>
            <p>
              Minimum similarity used for identity matching. A higher value is
              more conservative.
            </p>
          </div>
          <div className="setting-controls">
            <div className="range-control">
              <input
                id="matching-threshold"
                type="range"
                min="0.3"
                max="0.8"
                step="0.01"
                value={draft.matching_threshold}
                onChange={(event) =>
                  setPreference("matching_threshold", Number(event.target.value))
                }
              />
              <output htmlFor="matching-threshold">
                {draft.matching_threshold.toFixed(2)}
              </output>
            </div>
            <Button
              type="button"
              className="button small"
              disabled={autotune.busy}
              onClick={() =>
                void autotune.run(async () => {
                  const report = await mutate<AutotuneReport>(
                    "/settings/autotune",
                    {},
                    "POST",
                  );
                  notify(
                    `Threshold tuned to ${report.threshold.toFixed(2)} from ${report.n_samples} reviewed faces (precision ${(report.precision * 100).toFixed(0)}%, recall ${(report.recall * 100).toFixed(0)}%).`,
                  );
                })
              }
            >
              {autotune.busy ? "Tuning..." : "Auto-tune from reviews"}
            </Button>
          </div>
          <ErrorNotice error={autotune.error} />
        </div>
        <details className="settings-advanced">
          <summary>Advanced recognition & video tuning</summary>
          <div className="settings-fields">
            <div className="setting-row">
              <div>
                <label htmlFor="review-threshold">Review threshold</label>
                <p>Matches below this confidence need a human check.</p>
              </div>
              <div className="range-control">
                <input
                  id="review-threshold"
                  type="range"
                  min="0.4"
                  max="0.95"
                  step="0.01"
                  value={draft.review_threshold}
                  onChange={(event) =>
                    setPreference("review_threshold", Number(event.target.value))
                  }
                />
                <output htmlFor="review-threshold">
                  {draft.review_threshold.toFixed(2)}
                </output>
              </div>
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="dino-threshold">Duplicate similarity</label>
                <p>
                  DINOv2 cosine similarity for near-duplicate media. Higher is
                  stricter (fewer groups). Default 0.92.
                </p>
              </div>
              <div className="range-control">
                <input
                  id="dino-threshold"
                  type="range"
                  min="0.7"
                  max="0.99"
                  step="0.01"
                  value={draft.dino_similarity_threshold}
                  onChange={(event) =>
                    setPreference("dino_similarity_threshold", Number(event.target.value))
                  }
                />
                <output htmlFor="dino-threshold">
                  {draft.dino_similarity_threshold.toFixed(2)}
                </output>
              </div>
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="detection-size">Detection size</label>
                <p>
                  Larger images can find smaller faces, but take more processing
                  time.
                </p>
              </div>
              <select
                id="detection-size"
                value={draft.detection_size}
                onChange={(event) =>
                  setPreference("detection_size", Number(event.target.value) as 320 | 640 | 960)
                }
              >
                <option value="320">320 px · faster</option>
                <option value="640">640 px · balanced</option>
                <option value="960">960 px · more detail</option>
              </select>
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="video-interval">Video sampling interval</label>
                <p>
                  Seconds between sampled frames. A shorter interval finds more
                  moments.
                </p>
              </div>
              <div className="suffix-input">
                <input
                  id="video-interval"
                  type="number"
                  min="1"
                  max="30"
                  step="1"
                  required
                  value={draft.video_interval}
                  onChange={(event) =>
                    setPreference("video_interval", Number(event.target.value))
                  }
                />
                <span>seconds</span>
              </div>
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="adaptive-video">Adaptive video sampling</label>
                <p>Sample more often during motion on videos without direct keyframe extraction.</p>
              </div>
              <input id="adaptive-video" type="checkbox" checked={draft.adaptive_video}
                onChange={event => setPreference("adaptive_video", event.target.checked)} />
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="video-sharpness">Skip blurred video faces</label>
                <p>Faces from blurred or shaky video frames are skipped so they do not pull wrong people together.</p>
              </div>
              <div className="range-control">
                <input id="video-sharpness" type="range" min="0" max="120" step="5" value={draft.video_min_sharpness}
                  onChange={event => setPreference("video_min_sharpness", Number(event.target.value))} />
                <output htmlFor="video-sharpness">{draft.video_min_sharpness === 0 ? "Off" : draft.video_min_sharpness}</output>
              </div>
            </div>
            <div className="setting-row">
              <div>
                <label htmlFor="video-face-px">Smallest video face</label>
                <p>Faces smaller than this in a video frame are skipped.</p>
              </div>
              <div className="suffix-input">
                <input id="video-face-px" type="number" min="24" max="200" step="4" required value={draft.video_min_face_px}
                  onChange={event => setPreference("video_min_face_px", Number(event.target.value))} />
                <span>px</span>
              </div>
            </div>
          </div>
        </details>
      </fieldset>
      <p className="small-text muted">
        Recognition settings apply to subsequent processing. Existing
        corrections are not changed by saving preferences.
      </p>
      <ErrorNotice error={action.error} />
    </form>
  );
}

function Exclusions() {
  const resource = useResource<{ items: Exclusion[] }>("/exclusions");
  const action = useAction();
  const viewer = useViewer();
  return (
    <section className="settings-section" aria-labelledby="exclusions-heading">
      <div className="section-heading">
        <div>
          <h2 tabIndex={-1} id="exclusions-heading">Excluded matches</h2>
          <p className="muted">
            Hide a person-media match from default results without deleting faces or files.
          </p>
        </div>
        <Badge>{resource.data?.items.length ?? 0}</Badge>
      </div>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data ? (
        <GallerySkeleton label="Loading exclusions" />
      ) : resource.data && !resource.data.items.length ? (
        <p className="settings-empty">
          No excluded matches. Exclude a match from a face's actions or a
          person's media selection.
        </p>
      ) : (
        <div className="exclusions-list">
          {resource.data?.items.map((item) => (
            <div
              className="exclusion-row"
              key={`${item.person_id}:${item.media_id}`}
            >
              <div>
                <Link to={`/people/${item.person_id}`}>
                  {item.display_name}
                </Link>
                <Button
                  className="text-link filename-link"
                  onClick={() => viewer.openIds(null, item.media_id)}
                >
                  {item.name}
                </Button>
              </div>
              <Button
                className="button small"
                disabled={action.busy}
                onClick={() =>
                  void action.run(
                    () =>
                      mutate(
                        "/exclusions",
                        { person_id: item.person_id, media_id: item.media_id },
                        "DELETE",
                      ),
                    "Match included in default results again.",
                  )
                }
              >
                <Icon name="eye" size={15} />
                Include again
              </Button>
            </div>
          ))}
        </div>
      )}

    </section>
  );
}

const maintenance = {
  thumbnails: {
    title: "Clear thumbnails",
    confirm: "CLEAR THUMBNAILS",
    description:
      "Clear cached media and face thumbnails. Original files stay. After clearing, use Rebuild thumbnails (or open People/Photos) to regenerate previews.",
    label: "Clear thumbnails",
  },
  rebuild_thumbnails: {
    title: "Rebuild thumbnails",
    confirm: "REBUILD THUMBNAILS",
    description:
      "Regenerate person face tiles (photos preferred) and a batch of media previews from the original files. Safe; originals are not modified.",
    label: "Rebuild thumbnails",
  },
  index: {
    title: "Clear AI index",
    confirm: "CLEAR AI INDEX",
    description:
      "Remove the AI face index and its identity data. You will need to run indexing again. Original photos and videos are not removed.",
    label: "Clear AI index",
  },
  reset: {
    title: "Reset database",
    confirm: "RESET DATABASE",
    description:
      "Prepare an empty library for the next app restart. Face Hunger keeps the previous local database and recovery files in its backups folder. Your originals stay where they are.",
    label: "Reset database",
  },
} as const;

type SectionKey = "general" | "indexing" | "access" | "exclusions" | "maintenance";

const SECTIONS: { key: SectionKey; label: string; icon: IconName }[] = [
  { key: "general", label: "General", icon: "settings" },
  { key: "indexing", label: "Indexing & AI", icon: "spark" },
  { key: "access", label: "Access & LAN", icon: "shield" },
  { key: "exclusions", label: "Exclusions", icon: "eye" },
  { key: "maintenance", label: "Maintenance", icon: "cleanup" },
];

function StorageCards({ settings }: { settings?: SettingsData }) {
  return (
    <>
      {settings && (
        <section className="storage-card">
          <h2>Storage &amp; diagnostics</h2>
          <dl className="metadata">
            <div>
              <dt>Database</dt>
              <dd>{bytes(settings.storage_bytes?.database ?? NaN)}</dd>
            </div>
            <div>
              <dt>Embeddings</dt>
              <dd>{bytes(settings.storage_bytes?.embeddings ?? NaN)}</dd>
            </div>
            <div>
              <dt>Thumbnails</dt>
              <dd>{bytes(settings.storage_bytes?.thumbnails ?? NaN)}</dd>
            </div>
          </dl>
          <div className="inline-actions settings-actions-row">
            <Link className="button small" to="/storage"><Icon name="drive" size={15} />Storage details</Link>
            <Link className="button small" to="/health"><Icon name="shield" size={15} />Health &amp; backups</Link>
          </div>
        </section>
      )}
      <section className="storage-card">
        <h2>Export &amp; tools</h2>
        <p className="small-text muted">
          Organize media into per-person folders or export curated face datasets.
        </p>
        <div className="inline-actions settings-actions-row">
          <Link className="button small" to="/person-folders"><Icon name="folder" size={15} />Person folders</Link>
          <Link className="button small" to="/dataset"><Icon name="download" size={15} />Face dataset</Link>
        </div>
      </section>
    </>
  );
}

export function Settings() {
  const resource = useResource<SettingsData>("/settings");
  const engine = useResource<Engine>("/engine");
  const [operation, setOperation] = useState<keyof typeof maintenance | null>(
    null,
  );
  const { job } = useApp();
  const [params, setParams] = useSearchParams();
  const section: SectionKey =
    SECTIONS.find((s) => s.key === params.get("section"))?.key ?? "general";
  const setSection = (key: SectionKey) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.set("section", key);
        return next;
      },
      { replace: true },
    );
  const access = section === "access";
  useEffect(() => {
    if (!access) return;
    const frame = requestAnimationFrame(() => {
      const heading = document.getElementById("viewer-access-heading");
      heading?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [access, resource.loading, engine.loading]);
  const active = !!job && ["running", "queued", "paused"].includes(job.status);
  useEffect(() => {
    if (engine.data?.state !== "loading") return;
    const timer = setTimeout(engine.reload, 2000);
    return () => clearTimeout(timer);
  }, [engine.data]);
  const storageTotal = resource.data?.storage_bytes
    ? (resource.data.storage_bytes.database ?? 0) +
      (resource.data.storage_bytes.embeddings ?? 0) +
      (resource.data.storage_bytes.thumbnails ?? 0)
    : null;
  const activeSectionMeta = SECTIONS.find((s) => s.key === section);

  return (
    <ReviewPage
      className="review-hub-page settings-hub-page"
      title="Settings"
      stats={
        (engine.data || storageTotal !== null || active) && (
          <div className="photos-hero-stats" aria-label="Settings summary">
            {engine.data && (
              <span className="photos-stat-pill">
                <strong>{engine.data.state === "ready" ? "Ready" : engine.data.state}</strong> Engine
              </span>
            )}
            {storageTotal !== null && (
              <span className="photos-stat-pill">
                <strong>{bytes(storageTotal)}</strong> Local index
              </span>
            )}
            {active && job && (
              <span className="photos-stat-pill">
                <strong>{job.status}</strong> Scan
              </span>
            )}
          </div>
        )
      }
      action={
        <>
          <Link className="button photos-organize" to="/storage">
            <Icon name="drive" size={16} />
            Storage
          </Link>
          <Link className="button photos-organize" to="/health">
            <Icon name="shield" size={16} />
            Health
          </Link>
        </>
      }
      rail={
        <MediaFilterRail
          label="Settings sections"
          selected={section}
          choices={SECTIONS.map(({ key, label, icon }) => ({ key, label, icon }))}
          onSelect={(key) => {
            const next = SECTIONS.find((item) => item.key === key);
            if (next) setSection(next.key);
          }}
        />
      }
    >
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data && (
        <GallerySkeleton label="Loading local settings" />
      )}
      <section className="settings-panel" aria-label={activeSectionMeta?.label}>
        {section === "general" && (
          <>
            {active && <JobCard />}
            <div className="settings-layout">
              <div className="settings-primary">
                {resource.data && <Preferences settings={resource.data} />}
                <Libraries />
              </div>
              <aside className="settings-secondary">
                <StorageCards settings={resource.data} />
              </aside>
            </div>
          </>
        )}

        {section === "indexing" && (
          <div className="settings-layout">
            <div className="settings-primary">
              <section className="settings-section">
                <div className="section-heading">
                  <div>
                    <h2 tabIndex={-1} id="local-engine-heading">Indexing &amp; local engine</h2>
                    <p className="muted">Background scanning and local ONNX face matching.</p>
                  </div>
                </div>
                <JobCard />
                {!job && (
                  <p className="settings-empty">
                    No indexing jobs yet. Add a library, load the local model, and
                    start a scan.
                  </p>
                )}
                {active && (
                  <p className="small-text muted">
                    Only one job runs at a time. Progress streams live from the local
                    server.
                  </p>
                )}
                <ErrorNotice error={engine.error} retry={engine.reload} />
                {engine.data && (
                  <>
                    <EngineStatus engine={engine.data} />
                    <dl className="metadata provider-metadata">
                      <div>
                        <dt>Active provider</dt>
                        <dd>{engine.data.provider ?? "Not loaded"}</dd>
                      </div>
                      <div>
                        <dt>Available providers</dt>
                        <dd>
                          {engine.data.available_providers.length
                            ? engine.data.available_providers.join(", ")
                            : "None reported"}
                        </dd>
                      </div>
                      <div>
                        <dt>Model</dt>
                        <dd>{engine.data.model}</dd>
                      </div>
                    </dl>
                    <p className="small-text muted">
                      Provider selection is managed by the local engine. Models must
                      be installed locally; loading never sends your photos to a
                      service.
                    </p>
                  </>
                )}
                <div className="reconcile-row">
                  <div>
                    <h3>Fix people</h3>
                    <p>Open a person and use <strong>Check this person</strong> to split or merge faces with full undo history.</p>
                  </div>
                  <Link className="button small" to="/people"><Icon name="people" size={16} />People</Link>
                </div>
                <ReIdentify />
              </section>
            </div>
            <aside className="settings-secondary">
              <OcrIndexCard />
            </aside>
          </div>
        )}

        {section === "access" && <LanSecurityCard />}

        {section === "exclusions" && <Exclusions />}

        {section === "maintenance" && (
          <div className="settings-layout">
            <div className="settings-primary">
              <section className="maintenance-card">
                <h2 tabIndex={-1} id="maintenance-heading">Maintenance</h2>
                <p className="small-text muted">
                  These actions affect the local index, never your original files.
                  Finish any running scan first.
                </p>
                {Object.entries(maintenance).filter(([key]) => key !== "reset").map(([key, item]) => (
                  <Button
                    key={key}
                    className={`button ${key === "index" ? "danger-text" : ""}`}
                    disabled={active}
                    onClick={() => setOperation(key as keyof typeof maintenance)}
                  >
                    {item.title}
                    <Icon name="arrow" size={14} />
                  </Button>
                ))}
                <details className="advanced-maintenance">
                  <summary>Advanced maintenance</summary>
                  <p className="small-text muted">Reset removes saved libraries, identities and corrections from Face Hunger.</p>
                  <Button className="button danger-text" disabled={active} onClick={() => setOperation("reset")}>
                    Reset database <Icon name="arrow" size={14} />
                  </Button>
                </details>
              </section>
            </div>
            <aside className="settings-secondary">
              <StorageCards settings={resource.data} />
            </aside>
          </div>
        )}
      </section>
      {operation && (
        <ConfirmDialog
          open
          onClose={() => setOperation(null)}
          title={maintenance[operation].title}
          description={maintenance[operation].description}
          confirmation={maintenance[operation].confirm}
          label={maintenance[operation].label}
          onConfirm={async () => {
            await mutate("/maintenance", {
              action: operation,
              confirm: maintenance[operation].confirm,
            });
          }}
          success={operation === "reset" ? "Reset staged. Restart Face Hunger to open the empty library." : "Maintenance completed."}
        />
      )}
    </ReviewPage>
  );
}

type ReIdentifyStats = {
  faces: number; kept_as_decided: number; anchors: number; threshold: number;
  joined_track_of_confirmed?: number; matched_to_confirmed_people?: number;
  new_people: number; faces_in_new_people: number; unassigned: number;
  changed_faces: number; moved_to_another_person: number;
  created_people?: number; audit_id?: number; dry_run: boolean;
};

/**
 * Re-identify: place every face nobody decided on again, from the stored embeddings, at the current
 * matching threshold. Opens with a preview (nothing changes) and applies on a second click; one
 * undoable history entry.
 */
function ReIdentify() {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ReIdentifyStats | null>(null);
  const check = useAction();
  const apply = useAction();
  const { pushUndo } = useApp();
  const n = (value?: number) => (value ?? 0).toLocaleString();

  const start = () => {
    setPreview(null);
    setOpen(true);
    void check.run(async () => setPreview(await mutate<ReIdentifyStats>("/review/reidentify?dry_run=true", {})), undefined, false);
  };
  const confirm = async () => {
    let audit = 0;
    const ok = await apply.run(async () => {
      const done = await mutate<ReIdentifyStats>("/review/reidentify?dry_run=false", {});
      audit = done.audit_id ?? 0;
    }, "Re-identified. Every face you decided on stayed as it was.");
    if (ok) {
      if (audit) pushUndo("Re-identify", undoAudit(audit), { silent: true });
      setOpen(false);
    }
  };
  const busy = check.busy || apply.busy;

  return (
    <div className="reconcile-row">
      <div>
        <h3>Re-identify</h3>
        <p>After every scan, new faces are placed into people automatically, all together and as suggestions (nothing
          already in a person moves). Re-identify does it again for every face nobody decided on, at the current matching
          threshold: faces you confirmed or rejected, names and rejections stay exactly as they are. Use it after you
          confirmed some faces of a person, so the rest of their faces follow. Shows a preview first; can be undone from History.</p>
      </div>
      <Button className="button small" onClick={start} disabled={busy}><Icon name="people" size={16} />Re-identify…</Button>
      <Dialog open={open} onClose={() => !apply.busy && setOpen(false)} title="Re-identify people" busy={apply.busy}>
        <div className="dialog-body">
          {!preview && check.busy && <GallerySkeleton label="Working out the new placement (about 20 seconds)" />}
          <ErrorNotice error={check.error} />
          {preview && (
            <>
              <p>At matching threshold <strong>{preview.threshold.toFixed(2)}</strong>, using the faces you confirmed for{" "}
                <strong>{n(preview.anchors)}</strong> people:</p>
              <dl className="metadata reid-stats">
                <div><dt>Stay as you decided</dt><dd>{n(preview.kept_as_decided)}</dd></div>
                <div><dt>Go to people you confirmed</dt><dd>{n((preview.joined_track_of_confirmed ?? 0) + (preview.matched_to_confirmed_people ?? 0))}</dd></div>
                <div><dt>New people</dt><dd>{n(preview.new_people)} ({n(preview.faces_in_new_people)} faces)</dd></div>
                <div><dt>Unknown</dt><dd>{n(preview.unassigned)}</dd></div>
                <div><dt>Change person</dt><dd>{n(preview.moved_to_another_person)} of {n(preview.faces)}</dd></div>
              </dl>
              <p className="small-text muted">Placed faces become suggestions, not confirmations. Confirm a few faces of a
                person to make them an anchor for the next run.</p>
            </>
          )}
          <ErrorNotice error={apply.error} />
        </div>
        <div className="dialog-footer">
          <Button type="button" className="button" disabled={apply.busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button className="button primary" disabled={!preview || busy || !preview.moved_to_another_person} onClick={() => void confirm()}>
            {apply.busy ? "Re-identifying…" : preview && !preview.moved_to_another_person ? "Already up to date"
              : `Re-identify (${n(preview?.moved_to_another_person)} faces change person)`}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

interface LanAuthStatus {
  pin_enabled: boolean;
  guest_enabled: boolean;
  is_local_host: boolean;
  authenticated: boolean;
  role: "admin" | "guest" | null;
}

function LanSecurityCard() {
  const status = useResource<LanAuthStatus>("/auth/status");
  const action = useAction();
  const [pinInput, setPinInput] = useState("");
  const s = status.data;
  const savePin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pinInput.trim()) return;
    const ok = await action.run(
      () => mutate("/settings/lan-security", { pin: pinInput.trim() }),
      "Network passphrase enabled for LAN devices.",
    );
    if (ok) {
      setPinInput("");
      status.reload();
    }
  };
  return (
    <div className="settings-layout settings-two-col">
      <section className="settings-section" aria-labelledby="lan-sec-heading">
        <div className="section-heading">
          <div>
            <h2 id="lan-sec-heading" tabIndex={-1}>Network passphrase &amp; Guest mode</h2>
            <p className="muted">Protect access from phones and other devices on your network while keeping this Mac unlocked automatically.</p>
          </div>
          {s && <Badge tone={s.pin_enabled ? "teal" : ""}>{s.pin_enabled ? "Passphrase set" : "LAN locked"}</Badge>}
        </div>
        <ErrorNotice error={status.error || action.error} retry={status.reload} />
        {s && (
          <>
            <form onSubmit={savePin} className="inline-actions lan-pin-form">
              <input
                type="password"
                maxLength={128}
                autoComplete="new-password"
                placeholder={s.pin_enabled ? "New network passphrase" : "At least 12 characters"}
                aria-label="Network passphrase"
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                className="lan-pin-input"
              />
              <Button type="submit" className="button primary small" disabled={action.busy || pinInput.trim().length < 12}>
                {s.pin_enabled ? "Update passphrase" : "Set passphrase"}
              </Button>
              {s.pin_enabled && (
                <Button type="button" className="button small" disabled={action.busy} onClick={() => void action.run(async () => {
                  await mutate("/settings/lan-security", { pin: "" });
                  status.reload();
                }, "Network passphrase removed.")}>
                  Remove passphrase
                </Button>
              )}
            </form>
            <label className="check-label">
              <input
                type="checkbox"
                checked={s.guest_enabled}
                disabled={action.busy || !s.pin_enabled}
                onChange={(e) => void action.run(async () => {
                  await mutate("/settings/lan-security", { guest_enabled: e.target.checked });
                  status.reload();
                }, e.target.checked ? "Read-only Guest mode enabled." : "Guest mode disabled.")}
              />
              Allow Read-only Guest browsing on the sign-in screen (visitors can view &amp; search, never edit or delete)
            </label>
          </>
        )}
      </section>
      <ViewerAccess enabled={!!s?.pin_enabled} />
    </div>
  );
}

interface OcrStats {
  available: boolean;
  running: boolean;
  indexed: number;
  with_text: number;
  total_photos: number;
  processed: number;
  batch_total: number;
}

function OcrIndexCard() {
  const status = useResource<OcrStats>("/ocr/status");
  const action = useAction();
  const s = status.data;
  useEffect(() => {
    if (!s?.running) return;
    const timer = window.setTimeout(status.reload, 1500);
    return () => window.clearTimeout(timer);
  }, [s?.running, s?.processed, status.reload]);

  return (
    <section className="settings-section" aria-labelledby="ocr-heading">
      <div className="section-heading">
        <div>
          <h2 id="ocr-heading">Text in photos</h2>
          <p className="muted">Recognize printed and handwritten text inside photos (signs, IDs, covers, screenshots) so Search finds them instantly.</p>
        </div>
        {s && <Badge tone={s.running ? "amber" : s.indexed > 0 ? "teal" : ""}>
          {s.running ? `Scanning ${s.processed}/${s.batch_total}` : `${s.indexed} / ${s.total_photos} indexed`}
        </Badge>}
      </div>
      <ErrorNotice error={status.error || action.error} retry={status.reload} />
      {s && (
        <>
          <dl className="metadata provider-metadata">
            <div><dt>Photos scanned</dt><dd>{s.indexed.toLocaleString()} of {s.total_photos.toLocaleString()}</dd></div>
            <div><dt>Photos with text</dt><dd>{s.with_text.toLocaleString()}</dd></div>
            <div><dt>Engine</dt><dd>{s.available ? "macOS Vision (Accurate)" : "Unavailable"}</dd></div>
          </dl>
          {s.available && (
            <div className="inline-actions">
              {!s.running ? (
                <Button type="button" className="button primary small" disabled={action.busy || s.indexed >= s.total_photos}
                  onClick={() => void action.run(async () => { await mutate("/ocr/scan", {}); status.reload(); }, "Started background OCR scan.")}>
                  {s.indexed >= s.total_photos && s.total_photos > 0 ? "All photos scanned" : "Scan photos for text"}
                </Button>
              ) : (
                <Button type="button" className="button small" disabled={action.busy}
                  onClick={() => void action.run(async () => { await mutate("/ocr/stop", {}); status.reload(); }, "Stopping OCR scan.")}>
                  Pause OCR scan
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
