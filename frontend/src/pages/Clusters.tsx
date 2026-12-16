import { Button } from "@/components/primitives/button";
import { useState } from "react";
import { Link } from "react-router-dom";
import { number, queryString } from "../api";
import { useAnimatedList, useDebounced, useResource } from "../hooks";
import type { Page, Person } from "../types";
import { Icon } from "../components/Icon";
import {
  Badge,
  Empty,
  ErrorNotice,
  GallerySkeleton,
  Pagination,
  Thumbnail,
} from "../components/ui";
import { faceThumb } from "../lib/faceThumb";

export function Clusters() {
  const [q, setQ] = useState("");
  const query = useDebounced(q);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const resource = useResource<Page<Person>>(
    `/clusters?${queryString({ q: query, page, limit: 36, samples: 12 })}`,
  );
  const items = resource.data?.items ?? [];
  const animated = useAnimatedList(items, (person) => person.id);

  const zoomOut = () =>
    setZoom((z) => Math.max(0.55, Math.round((z - 0.15) * 100) / 100));
  const zoomIn = () =>
    setZoom((z) => Math.min(1.85, Math.round((z + 0.15) * 100) / 100));
  const zoomReset = () => setZoom(1);

  return (
    <section className="photos-page photos-bento-page people-bento-page clusters-bento-page">
      <div className="photos-hero-card people-hero-card">
        <div className="photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Face clusters</h1>
            {resource.data && (
              <div className="photos-hero-stats">
                <span className="photos-stat-pill">
                  <strong>{number(resource.data.total)}</strong> Clusters
                </span>
              </div>
            )}
          </div>
          <div className="photos-hero-actions">
            <div className="cluster-zoom-controls" role="group" aria-label="Zoom">
              <Button
                className="button small"
                type="button"
                onClick={zoomOut}
                aria-label="Zoom out"
                disabled={zoom <= 0.55}
              >
                <Icon name="minus" size={14} />
              </Button>
              <Button
                className="button small"
                type="button"
                onClick={zoomReset}
                aria-label="Reset zoom"
              >
                {Math.round(zoom * 100)}%
              </Button>
              <Button
                className="button small"
                type="button"
                onClick={zoomIn}
                aria-label="Zoom in"
                disabled={zoom >= 1.85}
              >
                <Icon name="plus" size={14} />
              </Button>
            </div>
          </div>
        </div>

        <div className="people-hero-toolbar">
          <label className="search-hero-form people-hero-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              aria-label="Search clusters by name"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              placeholder="Find a cluster..."
            />
            {q && (
              <Button
                type="button"
                className="icon-button search-hero-clear"
                aria-label="Clear search"
                onClick={() => {
                  setQ("");
                  setPage(1);
                }}
              >
                <Icon name="close" size={15} />
              </Button>
            )}
          </label>
          <span className="people-count-pill" role="status">
            {resource.data
              ? `${number(resource.data.total)} clusters`
              : "Local face groups"}
          </span>
        </div>
      </div>

      <div className="photos-results photos-stage-card clusters-stage-card">
        <ErrorNotice error={resource.error} retry={resource.reload} />
        {resource.loading && !resource.data ? (
          <GallerySkeleton label="Loading clusters" />
        ) : !resource.error && resource.data && !items.length ? (
          <Empty
            icon="people"
            title={q ? "No cluster by that name" : "No clusters yet"}
            description={
              q
                ? "Try another name, or clear the search."
                : "Connect a library and run a scan. Faces will group into clusters here."
            }
          >
            {q ? (
              <Button
                className="button"
                type="button"
                onClick={() => {
                  setQ("");
                  setPage(1);
                }}
              >
                Clear search
              </Button>
            ) : (
              <Link to="/settings" className="button primary">
                <Icon name="folder" size={16} />
                Connect a library
              </Link>
            )}
          </Empty>
        ) : (
          <div className="cluster-viewport">
            <div
              className="cluster-scale"
              style={{ "--cluster-zoom": zoom } as React.CSSProperties}
            >
              <div className="cluster-board cluster-grid">
                {animated.map(({ item: person, key, phase }) => {
                  const samples =
                    person.sample_face_ids && person.sample_face_ids.length
                      ? person.sample_face_ids
                      : person.representative_face_id
                        ? [person.representative_face_id]
                        : [];
                  return (
                    <Link
                      key={key}
                      className={`cluster-card anim-item anim-${phase}`}
                      to={`/people/${person.id}`}
                      title={person.display_name}
                    >
                      <div className="cluster-card-head">
                        <strong>{person.display_name}</strong>
                        <Badge>{number(person.face_count)} faces</Badge>
                      </div>
                      <div className="cluster-face-mosaic" aria-hidden="true">
                        {samples.length ? (
                          samples.map((fid) => (
                            <span className="cluster-face-tile" key={fid}>
                              <Thumbnail
                                src={faceThumb(fid)}
                                alt=""
                                icon="people"
                              />
                            </span>
                          ))
                        ) : (
                          <span className="cluster-face-tile empty">
                            <Thumbnail src={null} alt="" icon="people" />
                          </span>
                        )}
                      </div>
                      <div className="cluster-card-meta">
                        <span>
                          <Icon name="photo" size={12} />
                          {number(person.photo_count)}
                        </span>
                        <span>
                          <Icon name="video" size={12} />
                          {number(person.video_count)}
                        </span>
                        {!!person.unreviewed_count && (
                          <Badge tone="amber">
                            {number(person.unreviewed_count)} review
                          </Badge>
                        )}
                      </div>
                    </Link>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        {resource.data && (
          <Pagination
            page={page}
            limit={36}
            total={resource.data.total}
            onPage={setPage}
          />
        )}
      </div>
    </section>
  );
}
