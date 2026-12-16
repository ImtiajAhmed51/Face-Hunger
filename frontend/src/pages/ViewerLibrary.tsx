import { useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { Icon } from "../components/Icon";
import { LiquidGlass } from "../components/LiquidGlass";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { SharedMediaGrid } from "../components/media/SharedMediaGrid";
import { useMediaAspects } from "../components/media/useMediaAspects";
import { Empty, ErrorNotice, GallerySkeleton, Pagination, Thumbnail } from "../components/ui";
import { faceThumb } from "../lib/faceThumb";
import { number, queryString } from "../api";
import { useResource } from "../hooks";
import type { Media, Page, Person } from "../types";
import { useWindowedPages } from "../virtual/useWindowedPages";

type Album = { id: number; name: string; item_count: number; cover_media_id?: number | null };
const views = [
  { key: "media", to: "/photos", label: "Photos", icon: "photo" },
  { key: "people", to: "/people", label: "People", icon: "people" },
  { key: "albums", to: "/albums", label: "Albums", icon: "folder" },
] as const;
const kinds = [
  { key: "", label: "All media", icon: "layers" },
  { key: "photo", label: "Photos", icon: "photo" },
  { key: "video", label: "Videos", icon: "video" },
] as const;

export function ViewerLibrary({ sessionBanner }: { sessionBanner: ReactNode }) {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const query = params.get("q") ?? "";
  const person = pathname.match(/^\/people\/([1-9]\d*)$/)?.[1];
  const album = pathname.match(/^\/albums\/([1-9]\d*)$/)?.[1];
  const view = pathname === "/people" || person ? "people" : pathname === "/albums" || album ? "albums" : "media";
  const showPeople = view === "people" && !person;
  const showAlbums = view === "albums" && !album;
  return <>
    <LiquidGlass home={false} />
    <a className="skip-link" href="#main-content">Skip to content</a>
    <div className="shell-mesh" aria-hidden="true" />
    <main id="main-content" className="viewer-library" tabIndex={-1}>
      {sessionBanner}
      <div className="page-content">
        <section className="photos-page">
          <header className="photos-heading"><h1>Viewer library</h1></header>
          <MediaFilterRail label="Viewer library views" selected={view} choices={[...views]} />
          <div className="photos-results">
            <div className="collection">
              <ViewerSearch key={query} query={query} />
              {showPeople ? <ViewerPeople /> : showAlbums ? <ViewerAlbums /> :
                <ViewerMedia key={pathname + (params.get("view") ?? "")} person={person} album={album} query={query} initialView={params.get("view")} />}
            </div>
          </div>
        </section>
      </div>
    </main>
  </>;
}

function ViewerSearch({ query }: { query: string }) {
  const [input, setInput] = useState(query);
  const navigate = useNavigate();
  return <form role="search" className="viewer-library-search" onSubmit={event => {
    event.preventDefault();
    const q = input.trim();
    navigate(q ? `/search?${queryString({ q })}` : "/photos");
  }}>
    <label className="input-icon">
      <Icon name="search" size={18} />
      <input type="search" aria-label="Search by filename" placeholder="Search by filename" value={input} onChange={event => setInput(event.target.value)} />
    </label>
    <Button type="submit" className="button primary">Search</Button>
  </form>;
}

function ViewerMedia({ person, album, query, initialView }: { person?: string; album?: string; query: string; initialView: string | null }) {
  const [kind, setKind] = useState(initialView === "videos" ? "video" : initialView === "photos" ? "photo" : "");
  const profile = useResource<Person>(person ? `/people/${person}` : null);
  const albumInfo = useResource<Album>(album ? `/albums/${album}` : null);
  const path = `/media?${queryString({ kind, q: query, people: person, album, sort: album ? "album" : initialView === "recently-added" ? "indexed" : "date" })}`;
  const windowed = useWindowedPages<Media>(path);
  const geometry = useMediaAspects(path);
  const label = profile.data?.display_name ?? albumInfo.data?.name ?? (query ? "Search results" : "Library media");
  return <div className="viewer-media">
    {(person || album || query) && <h2>{label}</h2>}
    <MediaFilterRail label="Media type" selected={kind} choices={[...kinds]} onSelect={setKind} />
    <ErrorNotice error={windowed.error || profile.error || albumInfo.error} retry={() => {
      windowed.reload();
      if (person) profile.reload();
      if (album) albumInfo.reload();
    }} />
    {windowed.loading || windowed.count > 0
      ? <>
        {!windowed.loading && <p className="photos-summary timeline-summary muted small-text" role="status">{number(windowed.count)} items</p>}
        <SharedMediaGrid compact source={windowed} aspects={geometry.aspects} label={label}
          loading={windowed.loading} layoutPending={geometry.loading} />
      </>
      : !windowed.error ? <Empty icon="photo" title="No media found" description={query ? "Try another filename." : "There are no items in this view."} /> : null}
  </div>;
}

function ViewerPeople() {
  const [page, setPage] = useState(1);
  const people = useResource<Page<Person>>(`/people?page=${page}&limit=48`);
  return <section aria-label="People">
    <ErrorNotice error={people.error} retry={people.reload} />
    {people.loading && !people.data ? <GallerySkeleton label="Loading people" /> : !people.error && people.data && !people.data.items.length
      ? <Empty icon="people" title="No people yet" description="People appear here as the library is indexed." />
      : <div className="viewer-directory">
        {people.data?.items.map(person => <Link className="viewer-directory-card" key={person.id} to={`/people/${person.id}`}>
          <Thumbnail src={person.representative_face_id ? faceThumb(person.representative_face_id) : null} alt="" icon="people" />
          <strong>{person.display_name}</strong>
          <small>{number(person.photo_count + person.video_count)} items</small>
        </Link>)}
      </div>}
    <Pagination page={page} limit={48} total={people.data?.total ?? 0} onPage={setPage} />
  </section>;
}

function ViewerAlbums() {
  const albums = useResource<{ items: Album[] }>("/albums");
  return <section aria-label="Albums">
    <ErrorNotice error={albums.error} retry={albums.reload} />
    {albums.loading && !albums.data ? <GallerySkeleton label="Loading albums" /> : !albums.error && albums.data && !albums.data.items.length
      ? <Empty icon="folder" title="No albums yet" description="Albums created by the admin appear here." />
      : <div className="viewer-directory">
        {albums.data?.items.map(album => <Link className="viewer-directory-card" key={album.id} to={`/albums/${album.id}`}>
          <Thumbnail src={album.cover_media_id ? `/api/media/${album.cover_media_id}/thumbnail?size=192` : null} alt="" icon="folder" />
          <strong>{album.name}</strong><small>{number(album.item_count)} items</small>
        </Link>)}
      </div>}
  </section>;
}
