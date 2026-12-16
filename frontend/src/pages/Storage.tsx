import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { bytes, mutate, number } from "../api";
import { undoAudit } from "../audit";
import { useAction, useApp } from "../context";
import { refreshData, useResource } from "../hooks";
import { useT, type MessageKey } from "../i18n";
import { Icon, type IconName } from "../components/Icon";
import { ReviewPage } from "../components/review/ReviewPage";
import { useViewer } from "../contexts/ViewerContext";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";

interface Category { category: string; count: number; bytes: number; preview_ids: number[] }
interface Dashboard {
  library: { items: number; bytes: number; video_bytes: number };
  categories: Category[]; clutter: { count: number; bytes: number }; bin: { bytes: number; files: number };
}
interface Candidate { id: number; name: string; kind: string; size: number; reason: string }

function categoryIcon(category: string): IconName {
  if (category === "large") return "drive";
  if (category === "duplicates") return "layers";
  if (category === "old_video") return "video";
  if (category === "screenshots") return "monitor";
  if (category === "blurry") return "eye";
  if (category === "dark") return "moon";
  return "folder";
}

export function Storage() {
  const t = useT();
  const dash = useResource<Dashboard>("/storage");
  const [params, setParams] = useSearchParams();
  const categories = dash.data?.categories ?? [];
  const requested = params.get("cat");
  const validRequested = categories.find((c) => c.category === requested && c.count > 0)?.category ?? null;
  const fallbackCategory = categories.find((c) => c.count > 0)?.category ?? null;
  const category = validRequested ?? fallbackCategory;

  const setCategory = (nextCat: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("cat", nextCat);
        return next;
      },
      { replace: true },
    );

  const list = useResource<{ items: Candidate[] }>(category ? `/storage/${category}` : null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [free, setFree] = useState(true);
  const viewer = useViewer();
  const action = useAction();
  const { pushUndo } = useApp();
  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  // Preview first: everything in a clutter category starts selected, "large files" start unselected.
  useEffect(() => { setSelected(new Set(category === "large" ? [] : items.map((i) => i.id))); }, [items, category]);
  const chosen = items.filter((i) => selected.has(i.id));
  const saving = chosen.reduce((n, i) => n + i.size, 0);

  const totalBytes = Math.max(1, dash.data?.library.bytes ?? 1);
  const videoBytes = Math.min(dash.data?.library.video_bytes ?? 0, dash.data?.library.bytes ?? 0);
  const photoBytes = Math.max(0, (dash.data?.library.bytes ?? 0) - videoBytes);
  const photoPct = dash.data?.library.bytes ? (photoBytes / totalBytes) * 100 : 0;
  const videoPct = dash.data?.library.bytes ? (videoBytes / totalBytes) * 100 : 0;

  return (
    <ReviewPage
      className="review-hub-page storage-hub-page"
      title={t("storage.title")}
      subtitle={t("storage.description")}
      stats={
        dash.data && (
          <div className="photos-hero-stats" aria-label={t("storage.breakdown")}>
            <span className="photos-stat-pill">
              <strong>{bytes(dash.data.library.bytes)}</strong>{" "}
              {t("storage.heroItems", { count: number(dash.data.library.items) })}
            </span>
            <span className="photos-stat-pill">
              <strong>{bytes(dash.data.library.video_bytes)}</strong> {t("storage.heroVideos")}
            </span>
            <span className="photos-stat-pill">
              <strong>{bytes(dash.data.clutter.bytes)}</strong> {t("storage.heroClutter")}
            </span>
            {dash.data.bin.files > 0 && (
              <span className="photos-stat-pill">
                <strong>{bytes(dash.data.bin.bytes)}</strong> {t("storage.heroBin")}
              </span>
            )}
          </div>
        )
      }
      action={
        <>
          <Link className="button photos-organize" to="/health">
            <Icon name="shield" size={16} />
            {t("storage.navHealth")}
          </Link>
          <Link className="button photos-organize" to="/cleanup">
            <Icon name="cleanup" size={16} />
            {t("storage.navCleanup")}
          </Link>
          <Link className="button photos-organize" to="/settings">
            <Icon name="settings" size={16} />
            {t("storage.navSettings")}
          </Link>
        </>
      }
    >
      <ErrorNotice error={dash.error || list.error || action.error} retry={() => { dash.reload(); if (category) list.reload(); }} />
      {dash.loading && !dash.data ? <GallerySkeleton label={t("common.loading")} /> : dash.data && (
        <>
          <section className="storage-meter-card" aria-label={t("storage.breakdown")}>
            <div className="storage-meter-head">
              <strong className="storage-total">
                {t("storage.total", { size: bytes(dash.data.library.bytes), items: number(dash.data.library.items) })}
              </strong>
              <span className="storage-clutter-meta">
                {t("storage.clutter", { size: bytes(dash.data.clutter.bytes), count: number(dash.data.clutter.count) })}
              </span>
            </div>
            <div className="storage-segment-track" role="presentation">
              {photoPct > 0 && <span className="storage-seg-photos" style={{ width: `${photoPct}%` }} />}
              {videoPct > 0 && <span className="storage-seg-videos" style={{ width: `${videoPct}%` }} />}
            </div>
            <div className="storage-legend">
              <span className="storage-legend-item">
                <span className="storage-legend-dot is-photos" aria-hidden="true" />
                {t("storage.heroPhotos")} · <strong>{bytes(photoBytes)}</strong>
              </span>
              <span className="storage-legend-item">
                <span className="storage-legend-dot is-videos" aria-hidden="true" />
                {t("storage.heroVideos")} · <strong>{bytes(videoBytes)}</strong>
              </span>
              <span className="storage-legend-item">
                <span className="storage-legend-dot is-clutter" aria-hidden="true" />
                {t("storage.heroClutter")} · <strong>{bytes(dash.data.clutter.bytes)}</strong>
              </span>
              {dash.data.bin.files > 0 && (
                <span className="storage-legend-item">
                  <span className="storage-legend-dot is-bin" aria-hidden="true" />
                  {t("storage.heroBin")} · <strong>{bytes(dash.data.bin.bytes)}</strong>
                </span>
              )}
            </div>
          </section>

          <div className="storage-tiles" role="region" aria-label={t("storage.categoriesLabel")}>
            {dash.data.categories.map((c) => {
              const isActive = category === c.category;
              return (
                <Button
                  key={c.category}
                  className={`storage-tile${isActive ? " active" : ""}`}
                  aria-pressed={isActive}
                  onClick={() => setCategory(c.category)}
                  disabled={!c.count}
                >
                  <div className="storage-tile-head">
                    <span className="storage-tile-icon" aria-hidden="true">
                      <Icon name={categoryIcon(c.category)} size={16} />
                    </span>
                    <strong>{t(`storage.cat.${c.category}` as MessageKey)}</strong>
                  </div>
                  <div className="storage-tile-metrics">
                    <span className="storage-tile-size">{bytes(c.bytes)}</span>
                    <span className="storage-tile-count">
                      {c.count === 1 ? t("storage.oneItem") : t("library.items", { count: number(c.count) })}
                    </span>
                  </div>
                  {c.preview_ids.length > 0 && (
                    <div className="storage-tile-previews" aria-hidden="true">
                      {c.preview_ids.slice(0, 4).map((id) => (
                        <span key={id} className="storage-tile-preview-thumb">
                          <Thumbnail src={`/api/media/${id}/thumbnail`} alt="" />
                        </span>
                      ))}
                    </div>
                  )}
                </Button>
              );
            })}
          </div>
        </>
      )}
      {category && (list.loading && !list.data ? <GallerySkeleton label={t("common.loading")} /> : !list.error && !items.length ? (
        <Empty icon="cleanup" title={t("storage.none")} description={t("storage.noneDescription")} />
      ) : items.length > 0 && (
        <section className="collection storage-review-stage" aria-label={t(`storage.cat.${category}` as MessageKey)}>
          <div className="collection-bar storage-action-bar" role="region" aria-label={t("common.selectionActions")}>
            <div className="storage-saving-group">
              <span className="storage-active-cat-pill">{t(`storage.cat.${category}` as MessageKey)}</span>
              <strong>{t("storage.saving", { count: number(chosen.length), size: bytes(saving) })}</strong>
            </div>
            <div className="inline-actions">
              <label className={`check-label bento-toggle-pill${free ? " is-on" : ""}`}>
                <input type="checkbox" checked={free} onChange={(e) => setFree(e.target.checked)} />
                {t("storage.freeNow")}
              </label>
              <Button className="button small" onClick={() => setSelected(new Set(selected.size ? [] : items.map((i) => i.id)))}>
                {selected.size ? t("common.clearSelection") : t("storage.selectAll")}
              </Button>
              <Button className="button small danger" disabled={!chosen.length || action.busy} onClick={() => void action.run(async () => {
                const r = await mutate<{ audit_id: number; removed: number }>("/storage/cleanup", { media_ids: chosen.map((i) => i.id), free_space: free });
                pushUndo(t("storage.cleaned", { count: number(r.removed) }), undoAudit(r.audit_id));
                refreshData();
              }, undefined, false)}>
                <Icon name="trash" size={15} />{t("storage.cleanup")}
              </Button>
            </div>
          </div>
          <ul className="storage-grid">
            {items.map((item) => {
              const isSelected = selected.has(item.id);
              return (
                <li key={item.id} className={`storage-card-item${isSelected ? " selected" : ""}`}>
                  <div className="storage-media-wrap">
                    <Button className="storage-thumb" onClick={() => viewer.openIds(items.map((i) => i.id), item.id)} aria-label={t("storage.open", { name: item.name })}>
                      <Thumbnail src={`/api/media/${item.id}/thumbnail`} alt="" icon={item.kind === "video" ? "video" : "photo"} />
                    </Button>
                    <label className="storage-select-check">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        aria-label={t("storage.selectItem", { name: item.name })}
                        onChange={(e) => setSelected((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(item.id); else next.delete(item.id);
                          return next;
                        })}
                      />
                    </label>
                    <span className="storage-size-badge" aria-hidden="true">
                      {item.kind === "video" && <Icon name="play" size={11} />}
                      {bytes(item.size)}
                    </span>
                  </div>
                  <div className="storage-item-meta">
                    <span className="storage-name" title={item.name}>{item.name}</span>
                    {item.reason && <span className="storage-reason">{item.reason}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </ReviewPage>
  );
}

interface Option { key: string; role: string; dim: number; active: boolean; can_embed?: boolean; coverage: { filled: number; total: number } }
interface Upgrade {
  upgrade: null | { role: string; from_key: string | null; to_key: string; status: string; ready: boolean; active_key: string | null;
    coverage: { filled: number; total: number } };
  options: Option[];
}
interface Side { key: string; ids: number[] }

/** Build a new model's index beside the current one, compare, then switch or roll back. */
export function ModelUpgrade() {
  const t = useT();
  const status = useResource<Upgrade>("/models/upgrade");
  const action = useAction();
  const [compare, setCompare] = useState<{ current: Side; candidate: Side; overlap: number } | null>(null);
  const up = status.data?.upgrade;
  useEffect(() => {
    if (up?.status !== "building") return;
    const timer = setInterval(() => { if (!document.hidden) status.reload(); }, 2000);
    return () => clearInterval(timer);
  }, [up?.status, status.reload]);
  const call = (path: string, body?: unknown) => void action.run(async () => { await mutate(path, body); status.reload(); }, undefined, false);
  const candidates = (status.data?.options ?? []).filter((o) => !o.active && o.can_embed !== false);
  return (
    <section className="settings-section" aria-labelledby="upgrade-heading">
      <div className="section-heading"><div><h2 id="upgrade-heading">{t("upgrade.title")}</h2><p>{t("upgrade.help")}</p></div></div>
      <ErrorNotice error={status.error || action.error} retry={status.reload} />
      {!up && (candidates.length === 0 ? <p className="muted small-text">{t("upgrade.none")}</p> : (
        <ul className="health-backups">
          {candidates.map((o) => (
            <li key={o.key}>
              <span>{o.key} <span className="muted small-text">· {o.role} · {number(o.coverage.filled)} / {number(o.coverage.total)}</span></span>
              <Button className="button small" disabled={action.busy} onClick={() => call("/models/upgrade", { to_key: o.key })}>{t("upgrade.start")}</Button>
            </li>
          ))}
        </ul>
      ))}
      {up && (
        <>
          <p role="status">{t(`upgrade.status.${up.status}` as MessageKey, { from: up.from_key ?? "–", to: up.to_key })}</p>
          <progress max={Math.max(1, up.coverage.total)} value={up.coverage.filled} aria-label={t("upgrade.progress")} />
          <span className="small-text muted"> {number(up.coverage.filled)} / {number(up.coverage.total)} · {t("upgrade.active", { key: up.active_key ?? "–" })}</span>
          <div className="inline-actions">
            {up.from_key && <Button className="button small" disabled={action.busy || !up.coverage.filled} onClick={() => void action.run(async () => {
              const sample = await mutate<{ items: { id: number }[] }>("/search/hybrid", { limit: 20 });
              const pick = sample.items[Math.floor(Math.random() * Math.max(1, sample.items.length))];
              if (pick) setCompare(await mutate("/models/upgrade/compare", { similar_media_id: pick.id, limit: 6 }));
            }, undefined, false)}>{t("upgrade.compare")}</Button>}
            <Button className="button small primary" disabled={action.busy || !up.ready || up.active_key === up.to_key} onClick={() => call("/models/upgrade/switch")}>{t("upgrade.switch")}</Button>
            {up.from_key && <Button className="button small" disabled={action.busy || up.active_key === up.from_key} onClick={() => call("/models/upgrade/rollback")}>{t("upgrade.rollback")}</Button>}
            <Button className="button ghost small" disabled={action.busy || up.status === "building"} onClick={() => call("/models/upgrade/finish")}>{t("upgrade.finish")}</Button>
          </div>
          {compare && (
            <div className="upgrade-compare" aria-label={t("upgrade.compare")}>
              {([["current", compare.current], ["candidate", compare.candidate]] as const).map(([label, side]) => (
                <div key={label}>
                  <span className="small-text muted">{t(`upgrade.side.${label}` as MessageKey)} · {side.key}</span>
                  <div className="memory-strip">{side.ids.map((id) => <span key={id} className="upgrade-thumb"><Thumbnail src={`/api/media/${id}/thumbnail`} alt="" /></span>)}</div>
                </div>
              ))}
              <span className="small-text muted">{t("upgrade.overlap", { count: compare.overlap })}</span>
            </div>
          )}
        </>
      )}
    </section>
  );
}
