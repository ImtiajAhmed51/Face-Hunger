import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { number } from "../api";
import { Icon, type IconName } from "../components/Icon";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { MediaCollection } from "../components/MediaGrid";
import { PhotosGridPreferences } from "../components/media/SharedMediaGrid";
import { useResource } from "../hooks";
import type { Dashboard, MediaFilters } from "../types";

type BrowserView = "all" | "photos" | "videos" | "favorites" | "no-faces";

const BROWSER_VIEWS: readonly {
  view: BrowserView;
  label: string;
  icon: IconName;
  to: string;
  emptyTitle: string;
  emptyDescription: string;
}[] = [
  {
    view: "all",
    label: "All",
    icon: "layers",
    to: "/browse",
    emptyTitle: "No matching media",
    emptyDescription: "Try another filter, or scan a folder in Settings to add media.",
  },
  {
    view: "photos",
    label: "Photos",
    icon: "photo",
    to: "/browse?view=photos",
    emptyTitle: "No matching photos",
    emptyDescription: "Try another filter, or scan a folder in Settings to add photos.",
  },
  {
    view: "videos",
    label: "Videos",
    icon: "video",
    to: "/browse?view=videos",
    emptyTitle: "No matching videos",
    emptyDescription: "Try another filter, or scan a folder in Settings to add videos.",
  },
  {
    view: "favorites",
    label: "Favorites",
    icon: "star",
    to: "/browse?view=favorites",
    emptyTitle: "No favorite media yet",
    emptyDescription: "Mark photos and videos as favorites to browse them quickly here.",
  },
  {
    view: "no-faces",
    label: "No faces",
    icon: "hidden",
    to: "/browse?view=no-faces",
    emptyTitle: "No face-free media matching filters",
    emptyDescription: "Photos and videos without detected faces appear here when they match your filters.",
  },
];

export function MediaBrowser() {
  const [params] = useSearchParams();
  const rawView = params.get("view");
  const selected = BROWSER_VIEWS.find((option) => option.view === rawView) ?? BROWSER_VIEWS[0];
  const { data: dash } = useResource<Dashboard>("/dashboard");

  const activeFilters = useMemo<MediaFilters>(() => {
    switch (selected.view) {
      case "photos":
        return { kind: "photo" };
      case "videos":
        return { kind: "video" };
      case "favorites":
        return { favorite: true };
      case "no-faces":
        return { no_faces: true };
      default:
        return {};
    }
  }, [selected.view]);

  return (
    <section className="photos-page photos-bento-page browser-bento-page">
      <div className="photos-hero-card browser-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Media browser</h1>
            {dash && (
              <div className="photos-hero-stats" aria-label="Library summary">
                <span className="photos-stat-pill">
                  <strong>{number(dash.photos)}</strong>
                  <span>Photos</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(dash.videos)}</strong>
                  <span>Videos</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(dash.people)}</strong>
                  <span>People</span>
                </span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small photos-organize" to="/photos">
              <Icon name="calendar" size={15} />
              Timeline
            </Link>
            <Link className="button small" to="/search">
              <Icon name="search" size={15} />
              Search
            </Link>
          </div>
        </header>
        <MediaFilterRail
          label="Browse media type"
          selected={selected.to}
          choices={BROWSER_VIEWS.map((option) => ({
            key: option.to,
            to: option.to,
            icon: option.icon,
            label: option.label,
          }))}
        />
      </div>
      <PhotosGridPreferences>
        <div className="photos-results photos-stage-card browser-stage-card" key={selected.view}>
          <MediaCollection
            key={selected.view}
            compact
            defaultShowFilters
            filters={activeFilters}
            emptyTitle={selected.emptyTitle}
            emptyDescription={selected.emptyDescription}
          />
        </div>
      </PhotosGridPreferences>
    </section>
  );
}

type NoFacesKind = "all" | "photo" | "video";

const NO_FACES_VIEWS: readonly {
  kind: NoFacesKind;
  label: string;
  icon: IconName;
  to: string;
  emptyTitle: string;
  emptyDescription: string;
}[] = [
  {
    kind: "all",
    label: "All",
    icon: "layers",
    to: "/no-faces",
    emptyTitle: "No matching media",
    emptyDescription: "Photos and videos with no detected faces appear here when they match your filters.",
  },
  {
    kind: "photo",
    label: "Photos",
    icon: "photo",
    to: "/no-faces?kind=photo",
    emptyTitle: "No face-free photos",
    emptyDescription: "Photos with no detected faces appear here when they match your filters.",
  },
  {
    kind: "video",
    label: "Videos",
    icon: "video",
    to: "/no-faces?kind=video",
    emptyTitle: "No face-free videos",
    emptyDescription: "Videos with no detected faces appear here when they match your filters.",
  },
];

export function NoFaces() {
  const [params] = useSearchParams();
  const kindParam = params.get("kind");
  const selected = NO_FACES_VIEWS.find((option) => option.kind === kindParam) ?? NO_FACES_VIEWS[0];
  const allCount = useResource<{ total: number }>("/media?no_faces=true&limit=1");
  const photoCount = useResource<{ total: number }>("/media?no_faces=true&kind=photo&limit=1");
  const videoCount = useResource<{ total: number }>("/media?no_faces=true&kind=video&limit=1");

  const activeFilters = useMemo<MediaFilters>(
    () => (selected.kind === "all" ? { no_faces: true } : { no_faces: true, kind: selected.kind }),
    [selected.kind],
  );

  return (
    <section className="photos-page photos-bento-page browser-bento-page">
      <div className="photos-hero-card browser-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>No faces</h1>
            {(allCount.data || photoCount.data || videoCount.data) && (
              <div className="photos-hero-stats" aria-label="No faces summary">
                {allCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(allCount.data.total)}</strong>
                    <span>items</span>
                  </span>
                )}
                {photoCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(photoCount.data.total)}</strong>
                    <span>Photos</span>
                  </span>
                )}
                {videoCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(videoCount.data.total)}</strong>
                    <span>Videos</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small photos-organize" to="/browse">
              <Icon name="folder" size={15} />
              Media browser
            </Link>
            <Link className="button small" to="/photos">
              <Icon name="photo" size={15} />
              Photos
            </Link>
          </div>
        </header>
        <MediaFilterRail
          label="Filter face-free media"
          selected={selected.to}
          choices={NO_FACES_VIEWS.map((option) => ({
            key: option.to,
            to: option.to,
            icon: option.icon,
            label: option.label,
          }))}
        />
      </div>
      <PhotosGridPreferences>
        <div className="photos-results photos-stage-card browser-stage-card" key={selected.kind}>
          <MediaCollection
            key={`no-faces:${selected.kind}`}
            compact
            defaultShowFilters
            filters={activeFilters}
            emptyTitle={selected.emptyTitle}
            emptyDescription={selected.emptyDescription}
          />
        </div>
      </PhotosGridPreferences>
    </section>
  );
}

type DeletedKind = "all" | "photo" | "video";

const DELETED_VIEWS: readonly {
  kind: DeletedKind;
  label: string;
  icon: IconName;
  to: string;
  emptyTitle: string;
  emptyDescription: string;
}[] = [
  {
    kind: "all",
    label: "All",
    icon: "layers",
    to: "/deleted",
    emptyTitle: "No deleted media in this view",
    emptyDescription: "Items removed from your library appear here until you restore or permanently delete them.",
  },
  {
    kind: "photo",
    label: "Photos",
    icon: "photo",
    to: "/deleted?kind=photo",
    emptyTitle: "No deleted photos in this view",
    emptyDescription: "Photos removed from your library appear here until you restore or permanently delete them.",
  },
  {
    kind: "video",
    label: "Videos",
    icon: "video",
    to: "/deleted?kind=video",
    emptyTitle: "No deleted videos in this view",
    emptyDescription: "Videos removed from your library appear here until you restore or permanently delete them.",
  },
];

export function DeletedMedia() {
  const [params] = useSearchParams();
  const kindParam = params.get("kind");
  const selected = DELETED_VIEWS.find((option) => option.kind === kindParam) ?? DELETED_VIEWS[0];
  const allCount = useResource<{ total: number }>("/media?deleted=true&limit=1");
  const photoCount = useResource<{ total: number }>("/media?deleted=true&kind=photo&limit=1");
  const videoCount = useResource<{ total: number }>("/media?deleted=true&kind=video&limit=1");

  const activeFilters = useMemo<MediaFilters>(
    () => (selected.kind === "all" ? {} : { kind: selected.kind }),
    [selected.kind],
  );

  return (
    <section className="photos-page photos-bento-page browser-bento-page">
      <div className="photos-hero-card browser-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Deleted</h1>
            {(allCount.data || photoCount.data || videoCount.data) && (
              <div className="photos-hero-stats" aria-label="Deleted media summary">
                {allCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(allCount.data.total)}</strong>
                    <span>items</span>
                  </span>
                )}
                {photoCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(photoCount.data.total)}</strong>
                    <span>Photos</span>
                  </span>
                )}
                {videoCount.data && (
                  <span className="photos-stat-pill">
                    <strong>{number(videoCount.data.total)}</strong>
                    <span>Videos</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small photos-organize" to="/browse">
              <Icon name="folder" size={15} />
              Media browser
            </Link>
            <Link className="button small" to="/photos">
              <Icon name="photo" size={15} />
              Photos
            </Link>
          </div>
        </header>
        <MediaFilterRail
          label="Filter deleted media"
          selected={selected.to}
          choices={DELETED_VIEWS.map((option) => ({
            key: option.to,
            to: option.to,
            icon: option.icon,
            label: option.label,
          }))}
        />
      </div>
      <PhotosGridPreferences>
        <div className="photos-results photos-stage-card browser-stage-card" key={selected.kind}>
          <MediaCollection
            key={`deleted:${selected.kind}`}
            compact
            defaultShowFilters
            deletedOnly
            filters={activeFilters}
            emptyTitle={selected.emptyTitle}
            emptyDescription={selected.emptyDescription}
          />
        </div>
      </PhotosGridPreferences>
    </section>
  );
}
