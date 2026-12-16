import { PhotosGridPreferences, SharedMediaGrid } from "../components/media/SharedMediaGrid";
import { useResultAspects } from "../components/HybridResults";
import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { mutate, number, request } from "../api";
import { undoAudit, type Audited } from "../audit";
import { useAction, useApp } from "../context";
import { useResource, useSelection } from "../hooks";
import { useT } from "../i18n";
import type { HybridMedia, HybridResult, Media, MediaFilters } from "../types";
import { Icon, type IconName } from "../components/Icon";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { MediaCollection, SelectLoaded, VirtualMediaGrid } from "../components/MediaGrid";
import { SelectionBar } from "../components/SelectionBar";
import { ConfirmDialog, Dialog, Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { useWindowedPages } from "../virtual/useWindowedPages";

interface Album { id: number; name: string; cover_media_id: number | null; item_count: number }
interface Collection {
  id: number;
  name: string;
  query?: Record<string, unknown>;
  item_count: number;
  preview_ids: number[];
}

function Tile({
  to,
  cover,
  title,
  meta,
  icon = "photo",
  onRemove,
  removeLabel,
}: {
  to: string;
  cover: number | null;
  title: string;
  meta: string;
  icon?: IconName;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const link = (
    <Link to={to} className="album-tile">
      <span className={`album-cover${cover ? "" : " is-empty"}`}>
        <span className="tile-media">
          <Thumbnail src={cover ? `/api/media/${cover}/thumbnail` : null} alt="" icon={icon} />
        </span>
      </span>
      <span className="album-tile-meta">
        <strong>{title}</strong>
        <span className="album-tile-count">{meta}</span>
      </span>
    </Link>
  );
  if (!onRemove) return link;
  return (
    <div className="album-tile-card">
      {link}
      <Button
        type="button"
        className="icon-button album-tile-remove"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={onRemove}
      >
        <Icon name="trash" size={14} />
      </Button>
    </div>
  );
}

export function Albums() {
  const t = useT();
  const albums = useResource<{ items: Album[] }>("/albums");
  const collections = useResource<{ items: Collection[] }>("/collections");
  const favorites = useResource<{ total: number; items: Media[] }>("/media?favorite=true&limit=1");
  const action = useAction();
  const { pushUndo, notify } = useApp();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [removingSmart, setRemovingSmart] = useState<Collection | null>(null);

  return (
    <section className="photos-page photos-bento-page albums-bento-page">
      <div className="photos-hero-card albums-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{t("library.albums")}</h1>
            {(albums.data || collections.data || favorites.data) && (
              <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                {albums.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(albums.data.items.length)}</strong>
                    <span>{t("library.albums")}</span>
                  </span>
                )}
                {collections.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(collections.data.items.length)}</strong>
                    <span>{t("library.smart")}</span>
                  </span>
                )}
                {favorites.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(favorites.data.total)}</strong>
                    <span>{t("library.favorites")}</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Button className="button primary albums-new-btn" onClick={() => setCreating(true)}>
              <Icon name="plus" size={16} />{t("library.newAlbum")}
            </Button>
            <Link className="button photos-organize" to="/search">
              <Icon name="search" size={15} />
              {t("photos.search")}
            </Link>
          </div>
          <p className="review-hero-desc">{t("library.albumsDescription")}</p>
        </header>
        <GenerateAlbum />
      </div>

      <div className="photos-results photos-stage-card albums-stage-card">
        <div className="collection">
          {creating && (
            <Dialog open onClose={() => setCreating(false)} title={t("library.newAlbum")} busy={action.busy}>
              <form onSubmit={(e) => {
                e.preventDefault();
                if (!name.trim()) return;
                void action.run(async () => {
                  const r = await mutate<Audited & { album_id: number }>("/albums", { name: name.trim() });
                  pushUndo(t("library.created", { name: name.trim() }), undoAudit(r.audit_id));
                  setName("");
                  navigate(`/albums/${r.album_id}`);
                });
              }}>
                <div className="dialog-body">
                  <label className="field">
                    {t("library.albumName")}
                    <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("library.albumName")} />
                  </label>
                  <ErrorNotice error={action.error} />
                </div>
                <div className="dialog-footer">
                  <Button type="button" className="button" disabled={action.busy} onClick={() => setCreating(false)}>{t("common.close")}</Button>
                  <Button type="submit" className="button primary" disabled={!name.trim() || action.busy}>
                    <Icon name="plus" size={16} />{t("library.create")}
                  </Button>
                </div>
              </form>
            </Dialog>
          )}

          <ErrorNotice error={albums.error} retry={albums.reload} />
          <ErrorNotice error={favorites.error} retry={favorites.reload} />

          <section className="albums-section" aria-label={t("library.albums")}>
            {albums.loading && !albums.data ? <GallerySkeleton /> : !albums.error && (
              <div className="album-grid">
                <Tile
                  to="/favorites"
                  cover={favorites.data?.items[0]?.id ?? null}
                  title={t("library.favorites")}
                  icon="star"
                  meta={favorites.data ? t("library.items", { count: number(favorites.data.total) }) : ""}
                />
                {(albums.data?.items ?? []).map((a) => (
                  <Tile
                    key={a.id}
                    to={`/albums/${a.id}`}
                    cover={a.cover_media_id}
                    title={a.name}
                    meta={t("library.items", { count: number(a.item_count) })}
                  />
                ))}
                {albums.data && (
                  <Button type="button" className="album-tile album-tile-create" onClick={() => setCreating(true)}>
                    <span className="album-cover album-cover-create" aria-hidden="true">
                      <span className="album-create-plus"><Icon name="plus" size={22} /></span>
                    </span>
                    <span className="album-tile-meta">
                      <strong>{t("library.newAlbum")}</strong>
                      <span className="album-tile-count">{t("library.create")}</span>
                    </span>
                  </Button>
                )}
              </div>
            )}
            {!albums.error && albums.data && !albums.data.items.length && (
              <Empty icon="photo" title={t("library.emptyAlbums")} description={t("library.emptyAlbumsDescription")} />
            )}
          </section>

          <section className="albums-section albums-smart-section" aria-labelledby="smart-heading">
            <div className="albums-section-head">
              <div>
                <h2 id="smart-heading">{t("library.smart")}</h2>
                <p>{t("library.smartHelp")}</p>
              </div>
              <Link className="button small" to="/search">
                <Icon name="search" size={14} />{t("library.createSmart")}
              </Link>
            </div>
            <ErrorNotice error={collections.error} retry={collections.reload} />
            {collections.loading && !collections.data && <GallerySkeleton />}
            {!collections.error && collections.data && !collections.data.items.length && (
              <Empty icon="search" title={t("library.emptySmart")} description={t("library.smartHelp")} />
            )}
            {!!collections.data?.items.length && (
              <div className="album-grid">
                {collections.data.items.map((c) => (
                  <Tile
                    key={c.id}
                    to={`/collections/${c.id}`}
                    cover={c.preview_ids[0] ?? null}
                    title={c.name}
                    icon="search"
                    meta={t("library.items", { count: number(c.item_count) })}
                    onRemove={() => setRemovingSmart(c)}
                    removeLabel={t("library.removeSmartNamed", { name: c.name })}
                  />
                ))}
              </div>
            )}
            <ConfirmDialog
              open={removingSmart !== null}
              onClose={() => setRemovingSmart(null)}
              title={t("library.removeSmart")}
              description={t("library.removeSmartHelp")}
              label={t("library.removeSmart")}
              onConfirm={async () => {
                if (!removingSmart) return;
                const target = removingSmart;
                await mutate(`/collections/${target.id}`, undefined, "DELETE");
                setRemovingSmart(null);
                collections.reload();
                if (target.query) {
                  pushUndo(t("library.removedSmart", { name: target.name }), async () => {
                    await mutate("/collections", { name: target.name, query: target.query });
                    collections.reload();
                  });
                } else {
                  notify(t("library.removedSmart", { name: target.name }));
                }
              }}
            />
          </section>
        </div>
      </div>
    </section>
  );
}

/** "Best moments with my family last summer" -> an ordinary album (uses the local VLM only if enabled). */
function GenerateAlbum() {
  const t = useT();
  const { jobs, pushUndo } = useApp();
  const action = useAction();
  const navigate = useNavigate();
  const [prompt, setPrompt] = useState("");
  const [jobId, setJobId] = useState<number | null>(null);
  const [handled, setHandled] = useState<number | null>(null);
  const job = jobId === null ? undefined : jobs.find((j) => j.id === jobId);
  const result = (job?.progress ?? {}) as { album_id?: number; audit_id?: number; title?: string; phase?: string };
  useEffect(() => {
    if (job?.status === "completed" && result.album_id && handled !== job.id) {
      setHandled(job.id);
      if (result.audit_id) pushUndo(t("library.created", { name: result.title ?? "" }), undoAudit(result.audit_id));
      navigate(`/albums/${result.album_id}`);
    }
  }, [job, result.album_id, result.audit_id, result.title, handled, navigate, pushUndo, t]);
  const running = !!job && !["completed", "failed", "cancelled"].includes(job.status);
  return (
    <div className="albums-generate-wrap">
      <form className="albums-generate-form" onSubmit={(e) => {
        e.preventDefault();
        if (!prompt.trim()) return;
        void action.run(async () => { setJobId((await mutate<{ id: number }>("/albums/generate", { prompt: prompt.trim() })).id); }, undefined, false);
      }}>
        <label className="albums-generate-input">
          <Icon name="spark" size={17} />
          <span className="sr-only">{t("vlm.generate")}</span>
          <input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={t("vlm.generatePlaceholder")} />
        </label>
        <Button type="submit" className="button small albums-generate-btn" disabled={!prompt.trim() || action.busy || running}>
          <Icon name="spark" size={15} />{t("vlm.generateButton")}
        </Button>
      </form>
      <ErrorNotice error={action.error} />
      {job && (job.status === "failed" || running) && (
        <p role="status" className="small-text muted albums-generate-status">
          {job.status === "failed" ? job.error : t("vlm.generating", { phase: result.phase ?? "" })}
        </p>
      )}
    </div>
  );
}

export function AlbumDetail() {
  const t = useT();
  const id = Number(useParams().id);
  const validId = Number.isSafeInteger(id) && id > 0;
  const navigate = useNavigate();
  const album = useResource<Album>(validId ? `/albums/${id}` : null);
  const windowed = useWindowedPages<Media>(validId ? `/media?album=${id}` : "", 120);
  const selection = useSelection(`album-${id}`);
  const [rename, setRename] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const action = useAction();
  const { pushUndo } = useApp();
  const ids = Array.from(selection.selected);
  return (
    <section className="photos-page photos-bento-page albums-bento-page album-detail-page">
      <div className="photos-hero-card albums-detail-hero">
        <Link className="back-link" to="/albums"><Icon name="back" size={15} />{t("library.back")}</Link>
        {album.data && (
          <header className="photos-heading photos-hero-top">
            <div className="photos-hero-title-group">
              <h1>{album.data.name}</h1>
              <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                <span className="photos-stat-pill">
                  <span>{t("library.items", { count: number(album.data.item_count) })}</span>
                </span>
              </div>
            </div>
            <div className="photos-hero-actions">
              <Button className="button small" onClick={() => setRename(album.data!.name)}><Icon name="edit" size={15} />{t("library.rename")}</Button>
              <Button className="button small danger-text" onClick={() => setConfirm(true)}><Icon name="trash" size={15} />{t("library.delete")}</Button>
            </div>
          </header>
        )}
      </div>

      <div className="photos-results photos-stage-card albums-stage-card">
        <div className="collection">
          {!validId ? <Empty icon="photo" title={t("library.emptyAlbum")} description={t("library.emptyAlbumDescription")} /> : (
            <>
              <ErrorNotice error={album.error} retry={album.reload} />
              {album.loading && !album.data && <GallerySkeleton />}
              {rename !== null && (
                <Dialog open title={t("library.rename")} onClose={() => setRename(null)} busy={action.busy}>
                  <form onSubmit={(e) => {
                    e.preventDefault();
                    void action.run(async () => {
                      const r = await mutate<Audited>(`/albums/${id}`, { name: rename }, "PATCH");
                      pushUndo(t("library.renamed"), undoAudit(r.audit_id));
                      setRename(null);
                    });
                  }}>
                    <div className="dialog-body">
                      <label className="field">
                        {t("library.albumName")}
                        <input autoFocus value={rename} onChange={(e) => setRename(e.target.value)} />
                      </label>
                      <ErrorNotice error={action.error} />
                    </div>
                    <div className="dialog-footer">
                      <Button className="button" type="button" disabled={action.busy} onClick={() => setRename(null)}>{t("common.close")}</Button>
                      <Button type="submit" className="button primary" disabled={action.busy || !rename.trim()}>{t("events.save")}</Button>
                    </div>
                  </form>
                </Dialog>
              )}
              {album.data && (
                <div className="collection-bar photos-summary">
                  <div className="inline-actions">
                    <SelectLoaded compact items={windowed.loaded} selection={selection} pending={windowed.loading} />
                    <span role="status" className="muted small-text">{t("library.items", { count: number(album.data.item_count) })}</span>
                  </div>
                </div>
              )}
              <SelectionBar ids={ids} onClear={selection.clear} onDeleted={() => { windowed.reload(); album.reload(); }}
                actions={[{ key: "remove-from-album", label: t("library.remove"), icon: "minus",
                  run: async (target: number[]) => {
                    const r = await mutate<Audited & { removed: number }>(`/albums/${id}/items/remove`, { media_ids: target });
                    pushUndo(t("library.removed", { count: r.removed }), undoAudit(r.audit_id));
                    windowed.reload(); album.reload();
                  } }]} />
              <ErrorNotice error={windowed.error} retry={windowed.reload} />
              {(album.error && !album.data) || (windowed.error && !windowed.count) ? null : !windowed.loading && !album.loading && !windowed.count ? (
                <Empty icon="photo" title={t("library.emptyAlbum")} description={t("library.emptyAlbumDescription")} />
              ) : (
                <PhotosGridPreferences>
                  <VirtualMediaGrid compact windowed={windowed} selection={selection} listPath={`/media?album=${id}`}
                    label={album.data?.name ?? t("library.albums")} />
                </PhotosGridPreferences>
              )}
              <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} title={t("library.delete")} description={t("library.deleteHelp")}
                label={t("library.delete")} onConfirm={async () => {
                  const r = await mutate<Audited>(`/albums/${id}`, undefined, "DELETE");
                  pushUndo(t("library.deleted"), undoAudit(r.audit_id));
                  navigate("/albums");
                }} />
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export function CollectionDetail() {
  const t = useT();
  const navigate = useNavigate();
  const { pushUndo, notify } = useApp();
  const id = Number(useParams().id);
  const validId = Number.isSafeInteger(id) && id > 0;
  const collections = useResource<{ items: Collection[] }>(validId ? "/collections" : null);
  const meta = collections.data?.items.find((c) => c.id === id);
  const windowed = useWindowedPages<HybridMedia>(validId ? `collection:${id}` : "", 120, (page, limit, signal) =>
    validId ? request<HybridResult>(`/collections/${id}/items?page=${page}&limit=${limit}`, { signal }) : Promise.resolve({ items: [], total: 0, page: 1, limit }));
  const selection = useSelection(`collection-${id}`);
  const aspects = useResultAspects(windowed, `collection:${id}`);
  const [confirm, setConfirm] = useState(false);
  return (
    <section className="photos-page photos-bento-page albums-bento-page album-detail-page">
      <div className="photos-hero-card albums-detail-hero">
        <Link className="back-link" to="/albums"><Icon name="back" size={15} />{t("library.back")}</Link>
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{meta?.name ?? t("library.smart")}</h1>
            {!windowed.loading && (
              <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                <span className="photos-stat-pill">
                  <span>{t("library.items", { count: number(windowed.count) })}</span>
                </span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Button className="button small danger-text" disabled={!validId} onClick={() => setConfirm(true)}>
              <Icon name="trash" size={15} />{t("library.removeSmart")}
            </Button>
          </div>
        </header>
      </div>

      <div className="photos-results photos-stage-card albums-stage-card">
        <div className="collection">
          <ErrorNotice error={collections.error} retry={collections.reload} />
          <ErrorNotice error={windowed.error} retry={windowed.reload} />
          {windowed.error && !windowed.count ? null : !windowed.loading && !windowed.count ? (
            <Empty icon="search" title={t("library.noCollectionResults")} description={t("library.smartHelp")} />
          ) : (
            <>
              <div className="collection-bar photos-summary">
                <div className="inline-actions">
                  <SelectLoaded compact items={windowed.loaded} selection={selection} pending={windowed.loading} />
                  <span className="muted small-text" role="status">{t("library.items", { count: number(windowed.count) })}</span>
                </div>
              </div>
              <PhotosGridPreferences>
                <SharedMediaGrid compact source={windowed} aspects={aspects} loading={windowed.loading}
                  selection={selection} label={meta?.name ?? t("library.smart")} />
              </PhotosGridPreferences>
            </>
          )}
          <SelectionBar ids={[...selection.selected]} onClear={selection.clear} onDeleted={windowed.reload} />
          <ConfirmDialog
            open={confirm}
            onClose={() => setConfirm(false)}
            title={t("library.removeSmart")}
            description={t("library.removeSmartHelp")}
            label={t("library.removeSmart")}
            onConfirm={async () => {
              const snapshot = meta;
              await mutate(`/collections/${id}`, undefined, "DELETE");
              setConfirm(false);
              if (snapshot?.query) {
                pushUndo(t("library.removedSmart", { name: snapshot.name }), async () => {
                  await mutate("/collections", { name: snapshot.name, query: snapshot.query });
                });
              } else {
                notify(t("library.removedSmart", { name: snapshot?.name ?? t("library.smart") }));
              }
              navigate("/albums");
            }}
          />
        </div>
      </div>
    </section>
  );
}

const FAVORITE_FILTERS = [
  { kind: "all", labelKey: "common.all", icon: "layers", to: "/favorites" },
  { kind: "photo", labelKey: "common.photos", icon: "photo", to: "/favorites?kind=photo" },
  { kind: "video", labelKey: "common.videos", icon: "video", to: "/favorites?kind=video" },
] as const;

export function Favorites() {
  const t = useT();
  const [params] = useSearchParams();
  const kindParam = params.get("kind");
  const selected = FAVORITE_FILTERS.find((option) => option.kind === kindParam) ?? FAVORITE_FILTERS[0];
  const favAll = useResource<{ total: number }>("/media?favorite=true&limit=1");
  const favPhotos = useResource<{ total: number }>("/media?favorite=true&kind=photo&limit=1");
  const favVideos = useResource<{ total: number }>("/media?favorite=true&kind=video&limit=1");
  const activeFilters = useMemo<MediaFilters>(
    () => (selected.kind === "all" ? { favorite: true } : { favorite: true, kind: selected.kind }),
    [selected.kind],
  );
  return (
    <section className="photos-page photos-bento-page browser-bento-page">
      <div className="photos-hero-card browser-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{t("library.favorites")}</h1>
            {(favAll.data || favPhotos.data || favVideos.data) && (
              <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                {favAll.data && (
                  <span className="photos-stat-pill">
                    <span>{t("library.items", { count: number(favAll.data.total) })}</span>
                  </span>
                )}
                {favPhotos.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(favPhotos.data.total)}</strong>
                    <span>{t("common.photos")}</span>
                  </span>
                )}
                {favVideos.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(favVideos.data.total)}</strong>
                    <span>{t("common.videos")}</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small photos-organize" to="/browse">
              <Icon name="folder" size={15} />
              {t("photos.organize")}
            </Link>
            <Link className="button small" to="/search">
              <Icon name="search" size={15} />
              {t("photos.search")}
            </Link>
          </div>
        </header>
        <MediaFilterRail
          label={t("photos.view")}
          selected={selected.to}
          choices={FAVORITE_FILTERS.map((option) => ({
            key: option.to,
            to: option.to,
            icon: option.icon,
            label: t(option.labelKey),
          }))}
        />
      </div>
      <PhotosGridPreferences>
        <div className="photos-results photos-stage-card browser-stage-card" key={selected.kind}>
          <MediaCollection
            key={selected.kind}
            compact
            defaultShowFilters
            filters={activeFilters}
            emptyTitle={t("library.favorites")}
            emptyDescription={t("library.favoritesDescription")}
          />
        </div>
      </PhotosGridPreferences>
    </section>
  );
}
