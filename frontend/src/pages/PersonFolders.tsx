import { Button } from "@/components/primitives/button";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { mutate } from "../api";
import { useResource } from "../hooks";
import { ConfirmDialog, Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { useViewer } from "../contexts/ViewerContext";
import { Icon } from "../components/Icon";
import { PersonFolderHistory } from "./PersonFolderHistory";

interface Group {
  samples: { id: number; name: string; kind: "photo" | "video" }[];
  person_id: number; library_id: number; library: string; name: string;
  named: boolean; destination: string; photos: number; videos: number; token: string;
}
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

interface Result { moved: number; failed: { file: string; reason: string }[] }

export default function PersonFolders() {
  const viewer = useViewer();
  const preview = useResource<{ items: Group[] }>("/person-folders");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("photos");
  const [namedOnly, setNamedOnly] = useState(false);
  const [limit, setLimit] = useState(40);
  const [selected, setSelected] = useState<Group | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  const stats = useMemo(() => {
    const all = preview.data?.items ?? [];
    let photos = 0;
    let videos = 0;
    for (const group of all) {
      photos += group.photos;
      videos += group.videos;
    }
    return { folders: all.length, photos, videos };
  }, [preview.data]);

  const items = useMemo(() => {
    const query = search.trim().toLowerCase();
    const matches = (preview.data?.items ?? []).filter(group =>
      (!namedOnly || group.named) && group.name.toLowerCase().includes(query));
    return matches.sort((a, b) => {
      const difference = sort === "photos" ? b.photos - a.photos : sort === "videos" ? b.videos - a.videos : 0;
      return difference || names.compare(a.name, b.name) || a.person_id - b.person_id || a.library_id - b.library_id;
    });
  }, [preview.data, search, namedOnly, sort]);

  const hasFilter = search.trim().length > 0 || namedOnly;

  return (
    <section className="photos-page photos-bento-page person-folders-page">
      <div className="photos-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Person folders</h1>
            {preview.data && (
              <div className="photos-hero-stats" aria-label="Summary">
                <span className="photos-stat-pill">
                  <strong>{stats.folders.toLocaleString()}</strong>
                  <span>{stats.folders === 1 ? "Folder" : "Folders"}</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{stats.photos.toLocaleString()}</strong>
                  <span>{stats.photos === 1 ? "Photo" : "Photos"}</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{stats.videos.toLocaleString()}</strong>
                  <span>{stats.videos === 1 ? "Video" : "Videos"}</span>
                </span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small" to="/people">
              <Icon name="people" size={15} />People
            </Link>
            <Link className="button small" to="/settings">
              <Icon name="settings" size={15} />Settings
            </Link>
          </div>
          <p className="review-hero-desc">
            Organize originals by person. Shared photos and videos move once and stay visible in every tagged profile.
          </p>
        </header>

        <div className="pf-toolbar" role="search" aria-label="Filter person folders">
          <label className="pf-search-pill">
            <Icon name="search" size={16} />
            <input
              type="search"
              aria-label="Find a person"
              placeholder="Search by name…"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setLimit(40); }}
            />
            {search && (
              <Button
                type="button"
                className="icon-button pf-search-clear"
                aria-label="Clear search"
                onClick={() => { setSearch(""); setLimit(40); }}
              >
                <Icon name="close" size={14} />
              </Button>
            )}
          </label>

          <label className="bento-select-pill pf-sort-pill">
            <Icon name="filter" size={14} />
            <select aria-label="Sort by" value={sort} onChange={(e) => { setSort(e.target.value); setLimit(40); }}>
              <option value="photos">Most photos first</option>
              <option value="videos">Most videos first</option>
              <option value="name">Name (A–Z)</option>
            </select>
          </label>

          <Button
            type="button"
            className="button small pf-named-toggle"
            aria-pressed={namedOnly}
            onClick={() => { setNamedOnly((v) => !v); setLimit(40); }}
          >
            <Icon name="people" size={14} />Named people only
          </Button>
        </div>
      </div>

      <div className="photos-results photos-stage-card pf-stage">
        <div className="folder-workspace">
          <PersonFolderHistory />

          <ErrorNotice error={preview.error} retry={preview.reload} />

          {result && (
            <div className="folder-result" role="status">
              <p className="folder-result-head">
                <Icon name="check" size={16} />
                <span>Moved {result.moved.toLocaleString()} {result.moved === 1 ? "file" : "files"}. Skipped {result.failed.length.toLocaleString()}.</span>
              </p>
              {!!result.failed.length && (
                <details>
                  <summary>Skipped files</summary>
                  {result.failed.map((f, i) => <p key={i}>{f.file} — {f.reason}</p>)}
                </details>
              )}
            </div>
          )}

          {preview.loading && !preview.data && <GallerySkeleton label="Checking indexed files" />}

          {preview.data && !preview.error && !items.length && (
            <Empty
              icon="folder"
              title={hasFilter ? "No matching people" : "No eligible files to move"}
              description={hasFilter ? "Try clearing the search or filter to see more folders." : "Tagged originals ready to organize into person folders will appear here."}
            />
          )}

          {preview.data && items.length > 0 && (
            <div className="pf-results-bar">
              <p className="folder-count" role="status">
                {items.length.toLocaleString()} {items.length === 1 ? "folder" : "folders"} available
              </p>
              {hasFilter && (
                <Button
                  type="button"
                  className="button small"
                  onClick={() => { setSearch(""); setNamedOnly(false); setLimit(40); }}
                >
                  Clear filters
                </Button>
              )}
            </div>
          )}

          {items.length > 0 && (
            <div className="person-folder-grid">
              {items.slice(0, limit).map((group) => (
                <article className="person-folder-card" key={`${group.person_id}-${group.library_id}`}>
                  <div className="person-folder-samples" data-count={group.samples.length}>
                    {group.samples?.map((sample) => (
                      <button
                        key={sample.id}
                        type="button"
                        title={sample.name}
                        aria-label={`Open ${sample.kind}: ${sample.name}`}
                        onClick={() => viewer.openIds(group.samples.map((item) => item.id), sample.id)}
                      >
                        <Thumbnail src={`/api/media/${sample.id}/thumbnail?size=384`} alt="" icon={sample.kind} />
                        {sample.kind === "video" && (
                          <span className="folder-play" aria-hidden="true">
                            <Icon name="play" size={12} />
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                  <div className="folder-body">
                    <div className="folder-head">
                      <h2>{group.name}</h2>
                      <span className="folder-total-pill">{(group.photos + group.videos).toLocaleString()}</span>
                    </div>
                    <div className="folder-counts">
                      <span><Icon name="photo" size={14} />{group.photos.toLocaleString()} {group.photos === 1 ? "photo" : "photos"}</span>
                      <span><Icon name="video" size={14} />{group.videos.toLocaleString()} {group.videos === 1 ? "video" : "videos"}</span>
                    </div>
                    <div className="folder-footer">
                      <span className="folder-library" title={group.destination}>
                        <Icon name="drive" size={14} />
                        <span>{group.library}</span>
                      </span>
                      <Button className="button small pf-review-btn" onClick={() => setSelected(group)}>
                        Review move <Icon name="arrow" size={14} />
                      </Button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}

          {limit < items.length && (
            <div className="pf-more-wrap">
              <Button className="button" onClick={() => setLimit((n) => n + 40)}>
                Show more people ({(items.length - limit).toLocaleString()} more)
              </Button>
            </div>
          )}

          {selected && (
            <ConfirmDialog
              open
              title={`Move files for ${selected.name}?`}
              description={`Move ${(selected.photos + selected.videos).toLocaleString()} original files on disk to ${selected.destination}. Existing filenames at the destination will be skipped.`}
              label="Move originals"
              onClose={() => setSelected(null)}
              onConfirm={async () => {
                try {
                  setResult(await mutate<Result>("/person-folders/move", {
                    person_id: selected.person_id,
                    library_id: selected.library_id,
                    token: selected.token,
                  }));
                } finally {
                  preview.reload();
                }
              }}
            />
          )}
        </div>
      </div>
    </section>
  );
}
