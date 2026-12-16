import { MediaFilterRail } from "../components/MediaFilterRail";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { number } from "../api";
import { useResource, useSelection } from "../hooks";
import { useT } from "../i18n";
import type { Dashboard, Media } from "../types";
import { Icon } from "../components/Icon";
import { MediaCollection } from "../components/MediaGrid";
import { SelectionBar } from "../components/SelectionBar";
import { PhotosGridPreferences, SharedMediaGrid } from "../components/media/SharedMediaGrid";
import { Empty, ErrorNotice } from "../components/ui";
import { useWindowedPages } from "../virtual/useWindowedPages";
import type { DayCount } from "../timeline/sections";

interface TimelineData { days: DayCount[]; total: number; undated: number; guessed: number; aspects?: number[] }



const photoFilters = [
  { view: null, label: "common.all", icon: "layers", to: "/photos" },
  { view: "photos", label: "common.photos", icon: "photo", to: "/photos?view=photos" },
  { view: "videos", label: "common.videos", icon: "video", to: "/photos?view=videos" },
  { view: "recently-added", label: "photos.recent", icon: "calendar", to: "/photos?view=recently-added" },
] as const;

export function Photos({ legacyView }: { legacyView?: "videos" | "recently-added" }) {
  const [params] = useSearchParams();
  const view = legacyView ?? params.get("view");
  const selected = photoFilters.find(option => option.view === view) ?? photoFilters[0];
  const { data: dash } = useResource<Dashboard>("/dashboard");
  const t = useT();
  return (
    <section className="photos-page photos-bento-page">
      <div className="photos-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>{t("common.photos")}</h1>
            {dash && (
              <div className="photos-hero-stats" aria-label={t("photos.summaryLabel")}>
                <span className="photos-stat-pill">
                  <strong>{number(dash.photos)}</strong>
                  <span>{t("common.photos")}</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(dash.videos)}</strong>
                  <span>{t("common.videos")}</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(dash.people)}</strong>
                  <span>{t("photos.people")}</span>
                </span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <Link className="button small photos-organize" to="/browse">
              <Icon name="folder" size={15} />{t("photos.organize")}
            </Link>
          </div>
        </header>
        <MediaFilterRail label={t("photos.view")} selected={selected.to}
          choices={photoFilters.map(option => ({ key: option.to, to: option.to, icon: option.icon, label: t(option.label) }))} />
      </div>
      <PhotosGridPreferences>
      <div className="photos-results photos-stage-card" key={selected.to}>
        {selected.view === "videos" ? <MediaCollection compact filters={{ kind: "video" }}
          emptyTitle={t("photos.noVideos")} emptyDescription={t("photos.noVideosDescription")} />
          : selected.view === "recently-added" ? <MediaCollection compact initialSort="indexed" />
            : <Timeline filterKind={selected.view === "photos" ? "photo" : ""} />}
      </div>
      </PhotosGridPreferences>
    </section>
  );
}

/** Photos tab: every item by capture day, newest first. Grid, selection and viewer are the shared ones. */
export function Timeline({ filterKind }: { filterKind?: "" | "photo" }) {
  const t = useT();
  const [localKind, setKind] = useState<"" | "photo" | "video">("");
  const kind = filterKind ?? localKind;
  const data = useResource<TimelineData>(`/timeline?aspects=1${kind ? `&kind=${kind}` : ""}`);
  const windowed = useWindowedPages<Media>(`/media?sort=date${kind ? `&kind=${kind}` : ""}`, 120);
  const selection = useSelection(`timeline:${kind}`);
  const days = useMemo<DayCount[]>(() => [...(data.data?.days ?? []),
    ...(data.data?.undated ? [["", data.data.undated] as DayCount] : [])], [data.data]);

  const content = (
    <>
      <div className="photos-summary timeline-summary">
        {data.data && (
          <span className="muted small-text" role="status">
            {t("timeline.count", { count: number(data.data.total) })}
            {data.data.guessed > 0 && ` · ${t("timeline.guessed", { count: number(data.data.guessed) })}`}
          </span>
        )}
      </div>
      <ErrorNotice error={data.error || windowed.error} retry={() => { data.reload(); windowed.reload(); }} />
      {!data.error && !windowed.error && !data.loading && !data.data?.total ? (
        <Empty icon="photo" title={t("timeline.emptyTitle")} description={t("timeline.emptyDescription")} />
      ) : (
        <SharedMediaGrid compact={filterKind !== undefined} source={windowed} aspects={data.data?.aspects} days={days} selection={selection}
          label={t("timeline.title")} loading={windowed.loading} layoutPending={data.loading} scrubber />
      )}
      <SelectionBar ids={[...selection.selected]} onClear={selection.clear}
        onDeleted={() => { data.reload(); windowed.reload(); }} />
    </>
  );

  if (filterKind !== undefined) return content;

  return (
    <section className="photos-page">
      <header className="photos-heading">
        <h1>{t("timeline.title")}</h1>
        <Link className="button photos-organize" to="/browse">
          <Icon name="folder" size={16} />{t("photos.organize")}
        </Link>
      </header>
      <MediaFilterRail label={t("timeline.kind")} selected={kind || "all"}
        choices={[
          { key: "all", icon: "layers", label: t("common.all") },
          { key: "photo", icon: "photo", label: t("common.photos") },
          { key: "video", icon: "video", label: t("common.videos") },
        ]}
        onSelect={(key) => setKind(key === "all" ? "" : key as "photo" | "video")} />
      <div className="photos-results">{content}</div>
    </section>
  );
}
