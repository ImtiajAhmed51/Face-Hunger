import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { dateLabel, mutate, number } from "../api";
import { useAction, useApp } from "../context";
import { useResource } from "../hooks";
import type { Dashboard, Engine } from "../types";
import { Icon } from "../components/Icon";
import { Memories } from "../components/Memories";
import type { IconName } from "../components/Icon";
import { JobCard } from "../components/JobCard";
import { useViewer } from "../contexts/ViewerContext";
import {
  Badge,
  ErrorNotice,
  GallerySkeleton,
  Empty,
  Thumbnail,
} from "../components/ui";
import { PersonCard } from "../components/PersonCard";
import { PhotosGridPreferences, SharedMediaGrid } from "../components/media/SharedMediaGrid";
import type { Media } from "../types";

export function EngineStatus({ engine }: { engine: Engine }) {
  const action = useAction();
  return (
    <div className="engine-status">
      <div className="inline-actions">
        <span
          className={`status-dot ${engine.state === "ready" ? "active" : ""}`}
        />
        <strong>Local face engine</strong>
        <Badge
          tone={
            engine.state === "ready"
              ? "teal"
              : engine.state === "error"
                ? "red"
                : ""
          }
        >
          {engine.state}
        </Badge>
      </div>
      <p>
        {engine.provider ?? "No provider loaded"} · {engine.model}
      </p>
      <ErrorNotice error={action.error} />
      {engine.error && <ErrorNotice error={engine.error} />}
      {engine.state !== "ready" && (
        <Button
          className="button small"
          disabled={action.busy || engine.state === "loading"}
          onClick={() =>
            void action.run(() => mutate("/engine/load"), "Local model loaded.")
          }
        >
          <Icon name="spark" size={16} />
          {action.busy || engine.state === "loading"
            ? "Loading local model..."
            : "Load local model"}
        </Button>
      )}
    </div>
  );
}

function greetingLabel() {
  const hour = new Date().getHours();
  if (hour < 5) return "Late night memories";
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  if (hour < 21) return "Good evening";
  return "Tonight in your library";
}

export function Home() {
  const resource = useResource<Dashboard>("/dashboard");
  const { job } = useApp();
  const viewer = useViewer();
  const navigate = useNavigate();
  const [searchText, setSearchText] = useState("");
  const [heroIdx, setHeroIdx] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);

  useEffect(() => {
    if (job?.status !== "running") return;
    const timer = setInterval(() => {
      if (!document.hidden) resource.reload();
    }, 8000);
    return () => clearInterval(timer);
  }, [job?.status, resource.reload]);

  const data = resource.data;
  const heroPool = (data?.recent_media ?? []).filter((m) => m.kind === "photo").slice(0, 6);
  const heroLen = heroPool.length;

  useEffect(() => {
    if (heroLen <= 1 || heroPaused) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setHeroIdx((i) => (i + 1) % heroLen);
    }, 5200);
    return () => window.clearInterval(timer);
  }, [heroLen, heroPaused]);

  const activeIdx = heroLen ? heroIdx % heroLen : 0;
  const heroCards = heroLen
    ? [0, 1, 2].slice(0, heroLen).map((offset) => heroPool[(activeIdx + offset) % heroLen])
    : [];


  const featuredPeople = [...(data?.recent_people ?? [])].sort(
    (a, b) => Number(Boolean(b.name?.trim())) - Number(Boolean(a.name?.trim())) || b.face_count - a.face_count,
  );
  const todayText = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  const submitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    const q = searchText.trim();
    navigate(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
  };

  const counts: [string, number, IconName, string][] = data ? [
    ["Photos", data.photos, "photo", "/photos"],
    ["Videos", data.videos, "video", "/photos?view=videos"],
    ["People", data.people, "people", "/people"],
    ["Faces", data.faces, "spark", "/review"],
  ] : [];
  const destinations: [string, string, IconName, string, "emerald" | "amber" | "sky" | "violet" | "rose"][] = data ? [
    ["Places Map", "Geotagged shots", "share", "/map", "emerald"],
    ["Favorites", "Your best picks", "star", "/favorites", "amber"],
    ["Events", "Trips & days", "calendar", "/events", "sky"],
    ["Face Review", data.review_count ? `${number(data.review_count)} waiting` : "All caught up", "review", "/review", "violet"],
    ["Duplicates", data.cleanup.duplicates ? `${number(data.cleanup.duplicates)} groups` : "Library tidy", "merge", "/duplicates", "rose"],
  ] : [];
  const cleanupCount = data ? data.cleanup.duplicates + data.cleanup.failed + data.cleanup.missing : 0;
  const recentIds = useMemo(() => (data?.recent_media ?? []).map((m) => m.id), [data?.recent_media]);

  return (
    <section className="photos-page photos-bento-page overview-bento-page">
      <header className="photos-hero-card overview-hero-card">
        <div className="photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Overview</h1>
            <span className="overview-greeting">{greetingLabel()} · {todayText}</span>
          </div>
          <div className="photos-hero-actions">
            <Link className="button primary small" to="/photos">
              <Icon name="photo" size={15} />
              Open photos
            </Link>
            <Link className="button small" to="/settings">
              <Icon name="settings" size={15} />
              Settings
            </Link>
          </div>
        </div>
        {data && (
          <nav className="photos-hero-stats overview-stat-nav" aria-label="Library counts">
            {counts.map(([label, value, icon, to]) => (
              <Link className="photos-stat-pill overview-stat-pill" to={to} key={to}>
                <Icon name={icon} size={14} />
                <strong>{number(value)}</strong>
                <span>{label}</span>
              </Link>
            ))}
          </nav>
        )}
        <form
          className="search-hero-form overview-search-form"
          role="search"
          aria-label="Search your library"
          onSubmit={submitSearch}
        >
          <Icon name="search" size={18} />
          <input
            type="search"
            aria-label="Search your collection"
            autoComplete="off"
            placeholder="Search people, dates, or filenames..."
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
          {searchText && (
            <Button
              type="button"
              className="icon-button search-hero-clear"
              aria-label="Clear search"
              onClick={() => setSearchText("")}
            >
              <Icon name="close" size={16} />
            </Button>
          )}
          <Button className="button primary search-hero-submit" type="submit">
            <span>Search</span>
            <Icon name="arrow" size={15} />
          </Button>
        </form>
      </header>

      <div className="photos-results photos-stage-card overview-stage-card">
        <ErrorNotice error={resource.error} retry={resource.reload} />
        {resource.loading && !data && <GallerySkeleton label="Loading overview" />}
        {data && (
          <>
            <nav className="overview-quick-grid" aria-label="Quick destinations">
              {destinations.map(([label, detail, icon, to, tone]) => (
                <Link className={`overview-quick-tile overview-tone-${tone}`} to={to} key={to} title={detail}>
                  <span className="overview-quick-icon" aria-hidden="true">
                    <Icon name={icon} size={18} />
                  </span>
                  <span className="overview-quick-copy">
                    <strong>{label}</strong>
                    <small>{detail}</small>
                  </span>
                  <Icon name="chevronRight" size={15} />
                </Link>
              ))}
            </nav>

            {!data.photos && !data.videos ? (
              <Empty
                icon="photo"
                title="Your library is empty"
                description="Connect a folder to index photos and videos on this device."
              >
                <Link className="button primary" to="/settings">Connect your first library</Link>
              </Empty>
            ) : (
              <>
                {heroCards.length > 0 && (
                  <section
                    className="overview-section overview-highlights"
                    aria-label="Recent highlights"
                    onMouseEnter={() => setHeroPaused(true)}
                    onMouseLeave={() => setHeroPaused(false)}
                    onFocus={() => setHeroPaused(true)}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) setHeroPaused(false);
                    }}
                  >
                    <header className="overview-section-head">
                      <div>
                        <h2>Highlights</h2>
                        <p className="overview-section-sub">Featured moments from your library</p>
                      </div>
                      {heroLen > 1 && (
                        <div className="overview-highlights-controls">
                          <Button
                            type="button"
                            className="icon-button small"
                            aria-label="Previous highlight"
                            onClick={() => setHeroIdx((i) => (i - 1 + heroLen) % heroLen)}
                          >
                            <Icon name="chevronLeft" size={16} />
                          </Button>
                          <div className="overview-carousel-dots" role="group" aria-label="Featured highlights">
                            {heroPool.map((item, i) => (
                              <button
                                key={item.id}
                                type="button"
                                aria-label={`Highlight ${i + 1}`}
                                aria-current={i === activeIdx ? "true" : undefined}
                                onClick={() => setHeroIdx(i)}
                              />
                            ))}
                          </div>
                          <Button
                            type="button"
                            className="icon-button small"
                            aria-label="Next highlight"
                            onClick={() => setHeroIdx((i) => (i + 1) % heroLen)}
                          >
                            <Icon name="chevronRight" size={16} />
                          </Button>
                        </div>
                      )}
                    </header>
                    <div className="overview-highlights-grid">
                      {heroCards.map((item) => {
                        const label = item.people.slice(0, 2).map((p) => p.display_name).join(", ") || item.name;
                        const captured = item.captured_at ? dateLabel(item.captured_at) : "";
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className="overview-highlight-card"
                            aria-label={`Open ${label}`}
                            onClick={() => viewer.openIds(recentIds, item.id)}
                          >
                            <Thumbnail src={`/api/media/${item.id}/thumbnail?size=480`} alt="" icon={item.kind} eager />
                            <span className="overview-highlight-scrim" aria-hidden="true" />
                            <span className="overview-highlight-meta">
                              <strong>{label}</strong>
                              {captured && <span>{captured}</span>}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                <Memories />

                <section className="overview-section overview-people" aria-labelledby="overview-people-heading">
                  <header className="overview-section-head">
                    <div>
                      <h2 id="overview-people-heading">People</h2>
                      <p className="overview-section-sub">Familiar faces across your photos and videos</p>
                    </div>
                    <Link className="gh-view-all" to="/people">
                      See all <Icon name="chevronRight" size={15} />
                    </Link>
                  </header>
                  {featuredPeople.length ? (
                    <div className="overview-people-grid people-virtual">
                      {featuredPeople.map((person) => (
                        <PersonCard key={person.id} person={person} tabIndex={0} />
                      ))}
                    </div>
                  ) : (
                    <Empty icon="people" title="No people indexed yet" description="People appear here as faces are grouped." />
                  )}
                </section>

                <section className="overview-section overview-recent" aria-labelledby="overview-recent-heading">
                  <header className="overview-section-head">
                    <div>
                      <h2 id="overview-recent-heading">Recent moments</h2>
                      <p className="overview-section-sub">Most recently indexed photos and videos</p>
                    </div>
                    <Link className="gh-view-all" to="/photos">
                      View all <Icon name="chevronRight" size={15} />
                    </Link>
                  </header>
                  {data.recent_media.length ? (
                    <PhotosGridPreferences>
                      <PreviewGrid items={data.recent_media} label="Recent moments" />
                    </PhotosGridPreferences>
                  ) : (
                    <Empty icon="photo" title="No recent moments" description="Indexed photos and videos appear here." />
                  )}
                </section>
              </>
            )}

            <section className="overview-section overview-system" aria-label="Library status">
              <JobCard />
              <div className="overview-status-grid">
                <div className="overview-status-card">
                  <div className="overview-status-head">
                    <div className="overview-status-title">
                      <span className="overview-status-icon overview-tone-violet" aria-hidden="true">
                        <Icon name="review" size={18} />
                      </span>
                      <div>
                        <h2>Face review</h2>
                        <p className="overview-section-sub">
                          {data.review_count
                            ? `${number(data.review_count)} faces ready for a quick check`
                            : "Face recognition is up to date"}
                        </p>
                      </div>
                    </div>
                    <Badge tone={data.review_count ? "amber" : "teal"}>
                      {data.review_count ? `${number(data.review_count)} waiting` : "Up to date"}
                    </Badge>
                  </div>
                  <div className="overview-status-actions">
                    <Link className={`button small ${data.review_count ? "primary" : ""}`} to="/review">
                      <Icon name="review" size={15} />
                      {data.review_count ? "Review now" : "Open review"}
                    </Link>
                    {cleanupCount > 0 && (
                      <Link className="button small" to="/cleanup">
                        <Icon name="cleanup" size={15} />
                        Cleanup ({number(cleanupCount)})
                      </Link>
                    )}
                  </div>
                </div>

                <div className="overview-status-card">
                  <div className="overview-status-head">
                    <div className="overview-status-title">
                      <span className="overview-status-icon overview-tone-sky" aria-hidden="true">
                        <Icon name="spark" size={18} />
                      </span>
                      <div>
                        <h2>On-device processing</h2>
                        <p className="overview-section-sub">Private face recognition &amp; indexing</p>
                      </div>
                    </div>
                    <Link className="gh-view-all" to="/settings">
                      Settings <Icon name="chevronRight" size={14} />
                    </Link>
                  </div>
                  <EngineStatus engine={data.engine} />
                </div>
              </div>
            </section>
          </>
        )}
      </div>
    </section>
  );
}

function PreviewGrid({ items, label, onOpen, previewRow = false }: { previewRow?: boolean; items: Media[]; label: string; onOpen?: (item: Media) => void }) {
  const source = useMemo(() => ({
    count: items.length,
    getItem: (index: number) => items[index],
    getItemAt: async (index: number) => items[index],
    onRange: () => {},
  }), [items]);
  const aspects = useMemo(() => items.map(item => item.width && item.height ? item.width / item.height : 1), [items]);
  return <SharedMediaGrid compact previewRow={previewRow} source={source} aspects={aspects} label={label}
    onOpen={onOpen && ((_index, item) => onOpen(item))}
    describe={item => [item.people.slice(0, 2).map(person => person.display_name).join(", "),
      item.captured_at && dateLabel(item.captured_at)].filter(Boolean).join(" · ")} />;
}
