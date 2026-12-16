import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { number } from "../api";
import { Icon, type IconName } from "../components/Icon";
import { GalleryHero, type HeroStat } from "../components/GalleryHero";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { Empty, ErrorNotice, GallerySkeleton, Thumbnail } from "../components/ui";
import { useViewer } from "../contexts/ViewerContext";
import { useResource } from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import type { Dashboard, Media } from "../types";

function Feature({ title, description, to, icon, countLabel, images }: {
  title: string;
  description: string;
  to: string;
  icon: IconName;
  countLabel?: string;
  images: string[];
}) {
  return (
    <Link className="gallery-feature" to={to}>
      <div className="feature-copy">
        <div className="gh-feature-head">
          <span className="gh-feature-icon" aria-hidden="true">
            <Icon name={icon} size={18} />
          </span>
          {countLabel && <span className="gh-feature-badge">{countLabel}</span>}
        </div>
        <h2>{title}</h2>
        <p>{description}</p>
        <span className="feature-link">
          Explore {title.toLowerCase()} <Icon name="chevronRight" size={15} />
        </span>
      </div>
      <div className="feature-art" aria-hidden="true">
        {images.length ? (
          images.map((src) => <Thumbnail key={src} src={src} alt="" />)
        ) : (
          <span className="gh-feature-placeholder">
            <Icon name={icon} size={28} />
          </span>
        )}
      </div>
    </Link>
  );
}

function QuickTile({
  to,
  icon,
  tone,
  title,
  subtitle,
}: {
  to: string;
  icon: IconName;
  tone: "amber" | "sky" | "emerald" | "violet";
  title: string;
  subtitle: string;
}) {
  return (
    <Link to={to} className={`gh-quick-tile gh-tone-${tone}`}>
      <span className="gh-quick-icon" aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <span className="gh-quick-copy">
        <strong>{title}</strong>
        <small>{subtitle}</small>
      </span>
      <Icon name="chevronRight" size={15} />
    </Link>
  );
}

function RecentMediaCarousel({ items }: { items: Media[] }) {
  const viewer = useViewer();
  const rail = useRef<HTMLDivElement>(null);
  const [stops, setStops] = useState<number[]>([]);
  const [active, setActive] = useState(0);

  useLayoutEffect(() => {
    const node = rail.current;
    if (!node) return;
    const measure = () => {
      const end = node.scrollWidth - node.clientWidth;
      const next = [
        ...new Set(
          Array.from(node.children, (child) => Math.min(end, Math.round((child as HTMLElement).offsetLeft))),
        ),
      ];
      setStops(next);
      setActive(
        next.reduce(
          (closest, stop, index) =>
            Math.abs(node.scrollLeft - stop) < Math.abs(node.scrollLeft - next[closest]) ? index : closest,
          0,
        ),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [items]);

  const goTo = (index: number) => {
    const target = stops[index];
    if (target === undefined) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    rail.current?.scrollTo({ left: target, behavior: reduceMotion ? "instant" : "smooth" });
  };

  return (
    <>
      <div
        className="gallery-wall"
        ref={rail}
        role="region"
        aria-label="Recent media carousel"
        onScroll={(event) => {
          const left = event.currentTarget.scrollLeft;
          setActive(
            stops.reduce(
              (closest, stop, index) => (Math.abs(left - stop) < Math.abs(left - stops[closest]) ? index : closest),
              0,
            ),
          );
        }}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="gh-recent-card"
            aria-label={`Open ${item.kind}: ${item.name}`}
            onClick={() => viewer.openIds(items.map((media) => media.id), item.id)}
          >
            <Thumbnail src={`/api/media/${item.id}/thumbnail?size=480`} alt="" icon={item.kind} />
            {item.kind === "video" && (
              <span className="gh-video-pill" aria-hidden="true">
                <Icon name="play" size={14} /> Video
              </span>
            )}
          </button>
        ))}
      </div>
      {stops.length > 1 && (
        <div className="gallery-carousel-controls">
          <button
            type="button"
            className="icon-button"
            aria-label="Previous photos"
            disabled={active <= 0}
            onClick={() => goTo(active - 1)}
          >
            <Icon name="chevronLeft" size={18} />
          </button>
          <div className="gallery-carousel-dots" role="group" aria-label="Carousel position">
            {stops.map((stop, index) => (
              <button
                key={stop}
                type="button"
                aria-label={`Go to position ${index + 1}`}
                aria-current={index === active ? "true" : undefined}
                onClick={() => goTo(index)}
              />
            ))}
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Next photos"
            disabled={active >= stops.length - 1}
            onClick={() => goTo(active + 1)}
          >
            <Icon name="chevronRight" size={18} />
          </button>
        </div>
      )}
    </>
  );
}

export default function GalleryHome() {
  const [kind, setKind] = useState("");
  const recent = useResource<{ items: Media[] }>(
    `/media?sort=indexed&page=1&limit=12${kind ? "&kind=" + kind : ""}`,
  );
  const { data } = useResource<Dashboard>("/dashboard");
  const items = recent.data?.items ?? [];
  const peopleList = (data?.recent_people ?? []).filter((p) => p.representative_face_id);

  const heroStats: HeroStat[] = data
    ? [
        { value: number(data.photos), label: "Photos" },
        { value: number(data.videos), label: "Videos" },
        { value: number(data.people), label: "People" },
      ]
    : [];

  return (
    <div className="gallery-home">
      <GalleryHero
        title="Your photo gallery"
        description="Find familiar faces and rediscover moments in your private library."
        stats={heroStats}
        mosaicIds={(data?.recent_media ?? []).slice(0, 4).map((m) => m.id)}
      >
        <Link className="gallery-action-primary" to="/photos">
          <Icon name="photo" size={16} />
          Open photos
        </Link>
        <Link to="/search">
          <Icon name="search" size={15} />
          Search library <Icon name="chevronRight" size={15} />
        </Link>
      </GalleryHero>

      <nav className="gh-quick-grid" aria-label="Quick collections">
        <QuickTile to="/favorites" icon="star" tone="amber" title="Favorites" subtitle="Starred moments" />
        <QuickTile to="/events" icon="calendar" tone="sky" title="Events" subtitle="Trips & occasions" />
        <QuickTile to="/map" icon="share" tone="emerald" title="Places" subtitle="Photo world map" />
        <QuickTile
          to="/review"
          icon="review"
          tone="violet"
          title="Face review"
          subtitle={data?.review_count ? `${number(data.review_count)} to confirm` : "All caught up"}
        />
      </nav>

      <div className="gallery-features">
        <Feature
          title="People"
          description="Browse recognized faces and moments shared together."
          to="/people"
          icon="people"
          countLabel={data ? `${number(data.people)} people` : undefined}
          images={peopleList.slice(0, 3).map((p) => faceThumb(p.representative_face_id!))}
        />
        <Feature
          title="Albums"
          description="Curate collections, favorites, and smart searches."
          to="/albums"
          icon="folder"
          countLabel={data ? `${number(data.photos + data.videos)} items` : undefined}
          images={(data?.recent_media ?? []).slice(0, 3).map((m) => `/api/media/${m.id}/thumbnail?size=384`)}
        />
      </div>

      {peopleList.length > 0 && (
        <section className="gh-people-section" aria-labelledby="gh-people-heading">
          <header className="gallery-recent-heading">
            <div>
              <h2 id="gh-people-heading">People &amp; Faces</h2>
              <p className="gh-section-sub">Tap any face to explore every photo and video together</p>
            </div>
            <Link className="gh-view-all" to="/people">
              See all <Icon name="chevronRight" size={15} />
            </Link>
          </header>
          <div className="gh-people-rail">
            {peopleList.slice(0, 10).map((person) => (
              <Link key={person.id} to={`/people/${person.id}`} className="gh-person-pill">
                <span className="gh-person-avatar">
                  <Thumbnail src={faceThumb(person.representative_face_id!)} alt="" />
                </span>
                <strong>{person.display_name}</strong>
                <small>{number(person.face_count)} faces</small>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section className="gallery-recent" aria-labelledby="recent-heading">
        <header className="gallery-recent-heading gh-recent-toolbar">
          <div>
            <h2 id="recent-heading">Recently added</h2>
            <p className="gh-section-sub">Latest photos and videos indexed on this device</p>
          </div>
          <div className="gh-recent-actions">
            <MediaFilterRail
              label="Filter recent media"
              selected={kind || "all"}
              choices={[
                { key: "all", label: "All", icon: "layers" },
                { key: "photo", label: "Photos", icon: "photo" },
                { key: "video", label: "Videos", icon: "video" },
              ]}
              onSelect={(value) => setKind(value === "all" ? "" : value)}
            />
            <Link className="gh-view-all" to="/photos?view=recently-added">
              View all <Icon name="chevronRight" size={15} />
            </Link>
          </div>
        </header>
        <ErrorNotice error={recent.error} retry={recent.reload} />
        {recent.loading && !recent.data && <GallerySkeleton label="Loading recent media" />}
        {!recent.error && recent.data && !items.length && (
          <Empty
            icon={kind === "video" ? "video" : "photo"}
            title={`No ${kind ? `${kind}s` : "media"} indexed yet`}
            description="Connect a folder in Settings to index your photos and videos on this device."
          >
            <Link className="button primary" to="/settings">
              Open settings
            </Link>
          </Empty>
        )}
        {items.length > 0 && <RecentMediaCarousel items={items} key={kind} />}
      </section>
    </div>
  );
}
