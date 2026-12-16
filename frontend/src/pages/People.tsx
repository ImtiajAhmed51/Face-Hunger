import { PersonCard } from "../components/PersonCard";
import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { mutate, number, queryString } from "../api";
import { useAction, useApp } from "../context";
import { useDebounced, useResource, useSelection } from "../hooks";
import { VirtualGrid } from "../virtual/VirtualGrid";
import { useWindowedPages } from "../virtual/useWindowedPages";
import { MediaFilterRail } from "../components/MediaFilterRail";
import { PhotosGridPreferences } from "../components/media/SharedMediaGrid";
import type { Dashboard, Person } from "../types";
import { Icon } from "../components/Icon";
import { useViewer } from "../contexts/ViewerContext";
import { MediaCollection } from "../components/MediaGrid";
import { MergeDialog, RenameDialog } from "../components/PersonDialogs";
import { MergePlanDialog, type PlannedMerge } from "../components/MergePreview";
import { PersonFaces } from "../components/PersonFaces";
import { PeopleAttention } from "../components/PeopleAttention";
import { PersonCleanup } from "../components/PersonCleanup";
import { PersonTimeline } from "../components/PersonTimeline";
import { OftenSeenWith } from "../components/Together";
import { PersonVideoMoments } from "../components/VideoMoments";
import {
  ConfirmDialog,
  Dialog,
  Empty,
  ErrorNotice,
  GallerySkeleton,
  Thumbnail,
} from "../components/ui";
import { faceThumb } from "../lib/faceThumb";

const PEOPLE_SORT_OPTIONS = [
  { value: "faces", label: "Most faces" },
  { value: "photos", label: "Most photos" },
  { value: "videos", label: "Most videos" },
  { value: "name", label: "Name A–Z" },
] as const;

export function People() {
  const [params, setParams] = useSearchParams();
  const attention = params.get("view") === "attention";
  const { data: dash } = useResource<Dashboard>("/dashboard");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<(typeof PEOPLE_SORT_OPTIONS)[number]["value"]>("faces");
  const [selecting, setSelecting] = useState(false);
  const picks = useSelection("people-merge");
  const picked = useRef(new Map<number, Person>());
  const mergeAction = useAction();
  const [mergePlan, setMergePlan] = useState<PlannedMerge[] | null>(null);
  const [gridTotal, setGridTotal] = useState<number | null>(null);

  const countText = attention
    ? (dash ? `${number(dash.people)} ${dash.people === 1 ? "person" : "people"}` : "Possible duplicates")
    : selecting && picks.selected.size > 0
      ? `${number(picks.selected.size)} selected`
      : gridTotal !== null
        ? `${number(gridTotal)} ${gridTotal === 1 ? "person" : "people"}`
        : dash
          ? `${number(dash.people)} ${dash.people === 1 ? "person" : "people"}`
          : "Local face groups";

  return (
    <section className="photos-page photos-bento-page people-bento-page">
      <div className="photos-hero-card people-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>People</h1>
            {dash && (
              <div className="photos-hero-stats" aria-label="People summary">
                <span className="photos-stat-pill">
                  <strong>{number(dash.people)}</strong>
                  <span>People</span>
                </span>
                <span className="photos-stat-pill">
                  <strong>{number(dash.faces)}</strong>
                  <span>Faces</span>
                </span>
                {dash.review_count > 0 && (
                  <span className="photos-stat-pill">
                    <strong>{number(dash.review_count)}</strong>
                    <span>To review</span>
                  </span>
                )}
              </div>
            )}
          </div>
          {!attention && (
            <div className="photos-hero-actions">
              <Button
                className={`button small photos-organize${selecting ? " is-active" : ""}`}
                aria-pressed={selecting}
                onClick={() => {
                  setSelecting(!selecting);
                  picks.clear();
                  picked.current.clear();
                }}
              >
                <Icon name={selecting ? "close" : "merge"} size={15} aria-hidden="true" />
                {selecting ? "Cancel select" : "Select to merge"}
              </Button>
              {selecting && picks.selected.size >= 2 && (
                <Button
                  className="button small primary"
                  disabled={mergeAction.busy}
                  onClick={() => {
                    const people = [...picks.selected].map((id) => picked.current.get(id)!).filter(Boolean);
                    // Keep the named profile, otherwise the one with the most faces.
                    const keep = [...people].sort(
                      (x, y) => Number(!!y.name) - Number(!!x.name) || y.face_count - x.face_count,
                    )[0];
                    setMergePlan(people.filter((p) => p.id !== keep.id).map((p) => ({ source: p, target: keep })));
                  }}
                >
                  Merge {picks.selected.size} selected
                </Button>
              )}
            </div>
          )}
        </header>
        {!attention && (
          <div className="people-hero-toolbar">
            <div className="search-hero-form people-hero-search">
              <Icon name="search" size={18} />
              <input
                type="search"
                aria-label="Search people by name"
                value={q}
                onChange={(event) => setQ(event.target.value)}
                placeholder="Search names…"
                autoComplete="off"
              />
              {q && (
                <Button
                  type="button"
                  className="icon-button search-hero-clear"
                  aria-label="Clear search"
                  onClick={() => setQ("")}
                >
                  <Icon name="close" size={14} />
                </Button>
              )}
            </div>
            <label className="bento-select-pill people-sort-field">
              <span className="sr-only">Sort people</span>
              <select
                aria-label="Sort people"
                value={sort}
                onChange={(event) => {
                  setSort(event.target.value as typeof sort);
                }}
              >
                {PEOPLE_SORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        <div className="people-hero-controls">
          <MediaFilterRail label="People view" selected={attention ? "attention" : "all"}
            choices={[
              { key: "all", label: "All people", icon: "people" },
              { key: "attention", label: "Needs attention", icon: "review" },
            ]}
            onSelect={key => setParams(key === "attention" ? { view: key } : {})} />
          <span className="people-count-pill" role="status">
            {countText}
          </span>
        </div>
      </div>
      <div className="photos-results photos-stage-card people-stage-card">
        {attention ? (
          <PeopleAttention />
        ) : (
          <PeopleGrid
            q={q}
            onClearSearch={() => setQ("")}
            sort={sort}
            selecting={selecting}
            picks={picks}
            picked={picked}
            mergePlan={mergePlan}
            onCloseMerge={() => setMergePlan(null)}
            onDoneMerge={() => {
              setMergePlan(null);
              picks.clear();
              picked.current.clear();
              setSelecting(false);
            }}
            onTotalChange={setGridTotal}
          />
        )}
      </div>
    </section>
  );
}

function PeopleGrid({
  q,
  onClearSearch,
  sort,
  selecting,
  picks,
  picked,
  mergePlan,
  onCloseMerge,
  onDoneMerge,
  onTotalChange,
}: {
  q: string;
  onClearSearch: () => void;
  sort: (typeof PEOPLE_SORT_OPTIONS)[number]["value"];
  selecting: boolean;
  picks: ReturnType<typeof useSelection>;
  picked: { current: Map<number, Person> };
  mergePlan: PlannedMerge[] | null;
  onCloseMerge: () => void;
  onDoneMerge: () => void;
  onTotalChange: (total: number | null) => void;
}) {
  const query = useDebounced(q);
  const navigate = useNavigate();
  const togglePerson = (person: Person) => {
    if (picks.selected.has(person.id)) picked.current.delete(person.id);
    else picked.current.set(person.id, person);
    picks.toggle(person.id);
  };
  const windowed = useWindowedPages<Person>(`/people?${queryString({ q: query, sort })}`, 96);
  const resource = {
    data: windowed.count || !windowed.loading ? { items: windowed.loaded, total: windowed.count } : undefined,
    loading: windowed.loading, error: windowed.error, reload: windowed.reload,
  };
  useEffect(() => {
    onTotalChange(resource.data ? resource.data.total : null);
  }, [resource.data?.total, resource.data, onTotalChange]);
  return (
    <section className="collection">
      {mergePlan && (
        <MergePlanDialog merges={mergePlan} title={`Merge ${mergePlan.length + 1} people into one?`}
          onClose={onCloseMerge}
          onDone={() => {
            onDoneMerge();
            resource.reload();
          }} />
      )}
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !resource.data ? (
        <GallerySkeleton label="Finding familiar faces" />
      ) : resource.error && !windowed.count ? null : resource.data && !resource.data.items.length ? (
        <Empty
          icon="people"
          title={q ? "No one by that name" : "Every face has a story"}
          description={
            q
              ? "Try another name, or browse the unnamed faces in your collection."
              : "Connect a folder and run your first scan. The people in your photos and videos will find a home here."
          }
        >
          {q ? (
            <Button
              className="button"
              onClick={onClearSearch}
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
        <VirtualGrid<Person>
          label="People"
          className="people-virtual"
          count={windowed.count}
          getItem={windowed.getItem}
          onRange={windowed.onRange}
          minCell={122}
          minColumns={3}
          gap={14}
          aspect={1}
          extra={54}
          onOpen={(_, person) => (selecting ? togglePerson(person) : navigate(`/people/${person.id}`))}
          renderCell={(person) => person ? (
            <PersonCard
              person={person}
              selecting={selecting}
              selected={picks.selected.has(person.id)}
              onToggle={() => togglePerson(person)}
            />
          ) : <div className="cell-skeleton" aria-hidden="true" />}
        />
      )}
    </section>
  );
}

function MoveMediaDialog({
  person,
  onClose,
  onDone,
}: {
  person: Person;
  onClose: () => void;
  onDone: () => void;
}) {
  const action = useAction();
  const { notify } = useApp();
  const [destination, setDestination] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Move media of ${person.display_name}`}
      busy={action.busy}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const dest = destination.trim();
          if (!dest) return;
          const ok = await action.run(async () => {
            const result = await mutate<{
              moved: number;
              failed: { path: string; error: string }[];
              destination: string;
              removed_from_index: number;
            }>(`/people/${person.id}/move-media`, { destination: dest });
            notify(
              `Moved ${result.moved} file(s) to ${result.destination}. Removed ${result.removed_from_index} from the index.${
                result.failed?.length ? ` ${result.failed.length} failed.` : ""
              }`,
            );
          });
          if (ok) {
            onDone();
            onClose();
          }
        }}
      >
        <div className="dialog-body">
          <p>
            Original photos and videos that contain this person will be{" "}
            <strong>physically moved</strong> to the folder you choose. After
            the move they are removed from the face index and database — only
            media that was not moved stays searchable. Clustering for any
            remaining faces of this person is kept.
          </p>
          <label className="field">
            Destination folder path
            <input
              autoFocus
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              placeholder="/path/to/your/folder"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
          <p className="muted small-text">
            The folder will be created if it does not exist. Path must be under
            your allowed library roots.
          </p>
          <ErrorNotice error={action.error} />
        </div>
        <div className="dialog-footer">
          <Button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            className="button primary"
            disabled={action.busy || !destination.trim()}
          >
            {action.busy ? "Moving..." : "Move media & remove from index"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function PersonProfile() {
  const { id } = useParams();
  const personId = Number(id);
  const resource = useResource<Person>(
    Number.isSafeInteger(personId) && personId > 0
      ? `/people/${personId}`
      : null,
  );
  const navigate = useNavigate();
  const actionsMenuRef = useRef<HTMLDetailsElement>(null);
  const openActionDialog = (next: "rename" | "merge" | "delete" | "restore" | "move") => {
    if (actionsMenuRef.current) actionsMenuRef.current.open = false;
    setDialog(next);
  };
  const [dialog, setDialog] = useState<
    "rename" | "merge" | "delete" | "restore" | "move" | null
  >(null);
  const [tab, setTab] = useState<"all" | "photo" | "video" | "faces" | "timeline">("all");
  const person = resource.data;
  if (!Number.isSafeInteger(personId) || personId <= 0)
    return (
      <section className="photos-page photos-bento-page person-profile">
        <div className="photos-results photos-stage-card profile-stage-card">
          <Empty
            icon="people"
            title="Person not found"
            description="This profile link is not valid."
          >
            <Link className="button" to="/people">
              Browse people
            </Link>
          </Empty>
        </div>
      </section>
    );
  return (
    <section className="photos-page photos-bento-page person-profile">
      <Link className="back-link profile-back-pill" to="/people">
        <Icon name="back" size={16} />
        All people
      </Link>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.loading && !person && <GallerySkeleton label="Opening profile" />}
      {person && (
        <>
          <div className="photos-hero-card profile-hero-card">
            <header className="photos-heading profile-hero-top">
              <div className="profile-hero-identity">
                <Thumbnail
                  className="profile-portrait"
                  src={
                    person.representative_face_id
                      ? faceThumb(person.representative_face_id)
                      : null
                  }
                  alt=""
                  icon="people"
                />
                <div className="profile-copy">
                  <h1>{person.display_name}</h1>
                  <div className="photos-hero-stats" aria-label="Profile summary">
                    <span className="photos-stat-pill">
                      <strong>{number(person.face_count)}</strong>
                      <span>faces</span>
                    </span>
                    <span className="photos-stat-pill">
                      <strong>{number(person.photo_count)}</strong>
                      <span>photos</span>
                    </span>
                    <span className="photos-stat-pill">
                      <strong>{number(person.video_count)}</strong>
                      <span>videos</span>
                    </span>
                  </div>
                  {!!person.unreviewed_count && (
                    <Link
                      className="profile-review-pill"
                      to={`/review?person_id=${person.id}`}
                    >
                      {number(person.unreviewed_count)} faces to review
                      <Icon name="arrow" size={14} />
                    </Link>
                  )}
                </div>
              </div>
              <div className="profile-actions">
                <Button className="button small photos-organize" onClick={() => setDialog("rename")}>
                  <Icon name="edit" size={15} />
                  Rename
                </Button>

                <Button className="button small photos-organize" onClick={() => setDialog("merge")}>
                  <Icon name="merge" size={15} />
                  Merge
                </Button>

                <details ref={actionsMenuRef} className="actions-menu">
                  <summary className="button small photos-organize">More actions</summary>
                  <div>
                    <Button onClick={() => openActionDialog("move")}>
                      <Icon name="folder" size={16} />
                      Move media to folder…
                    </Button>
                    <Button onClick={() => openActionDialog("restore")}>
                      <Icon name="restore" size={16} />
                      Restore deleted faces
                    </Button>
                    <Button
                      className="danger-text"
                      onClick={() => openActionDialog("delete")}
                    >
                      <Icon name="trash" size={16} />
                      Delete person's faces
                    </Button>
                  </div>
                </details>
              </div>
            </header>
            <MediaFilterRail label="Profile view" selected={tab} choices={[
              { key: "all", label: "All moments", icon: "layers" },
              { key: "photo", label: "Photos", icon: "photo" },
              { key: "video", label: "Videos", icon: "video" },
              { key: "faces", label: "Individual faces", icon: "people" },
              { key: "timeline", label: "Timeline", icon: "calendar" },
            ]} onSelect={key => setTab(key as typeof tab)} />
          </div>
          {!!person.unreviewed_count && <QuickReview personId={person.id} name={person.display_name} onDone={resource.reload} />}
          <PersonCleanup personId={person.id} name={person.display_name} onChanged={resource.reload} />
          <OftenSeenWith key={`together-${person.id}`} personId={person.id} name={person.display_name} />
          <div className="photos-results photos-stage-card profile-stage-card">
            {tab === "timeline" ? (
              <PhotosGridPreferences><PersonTimeline key={personId} personId={personId} /></PhotosGridPreferences>
            ) : tab === "faces" ? (
              <PersonFaces key={personId} personId={personId} />
            ) : (
              <>
                {tab === "video" && <PersonVideoMoments personId={person.id} />}
                <PhotosGridPreferences>
                  <MediaCollection compact
                    key={`${personId}:${tab}`}
                    filters={{
                      people: [person.id],
                      ...(tab === "all" ? {} : { kind: tab }),
                    }}
                    personId={person.id}
                    emptyTitle="No moments in this view"
                    emptyDescription="Try another view, include excluded matches, or restore deleted media. Individual faces can be corrected in the Faces tab."
                  />
                </PhotosGridPreferences>
              </>
            )}
          </div>
          {dialog === "rename" && (
            <RenameDialog person={person} onClose={() => setDialog(null)} />
          )}

          {dialog === "merge" && (
            <MergeDialog
              person={person}
              onClose={() => setDialog(null)}
              onMerged={(target) => navigate(`/people/${target}`)}
            />
          )}
          {dialog === "move" && (
            <MoveMediaDialog
              person={person}
              onClose={() => setDialog(null)}
              onDone={() => resource.reload()}
            />
          )}
          <ConfirmDialog
            open={dialog === "delete"}
            onClose={() => setDialog(null)}
            title={`Delete faces of ${person.display_name}?`}
            description="All faces assigned to this person will be soft-deleted. The person and original files stay intact. Use More actions to restore the deleted faces."
            label="Delete faces"
            onConfirm={() =>
              mutate(`/people/${person.id}`, undefined, "DELETE")
            }
            success="Person's faces soft-deleted. Originals are untouched."
          />
          <ConfirmDialog
            open={dialog === "restore"}
            onClose={() => setDialog(null)}
            title={`Restore faces of ${person.display_name}?`}
            description="All soft-deleted faces assigned to this person will return to the active index. Permanently deleted face records cannot be restored."
            label="Restore faces"
            danger={false}
            onConfirm={() => mutate(`/people/${person.id}/restore`)}
            success="Person's deleted faces restored."
          />
        </>
      )}
    </section>
  );
}

type ReviewBands = { total: number; basis: "confirmed" | "cluster" | "none"; uncertain?: number; confident?: number; bands: { min: number; count: number }[] };
type SampleFace = { id: number; score: number; media_id: number; timestamp: number | null };

/** Confirm this person's clear matches in one go; glance at the weakest ones first and tap any that are wrong. */
function QuickReview({ personId, name, onDone }: { personId: number; name: string; onDone: () => void }) {
  const bands = useResource<ReviewBands>(`/people/${personId}/review-bands`);
  // Start at the closest matches and work down: when the chosen level has nothing left (e.g. right
  // after confirming it), move on to the next lower level that still has faces.
  const [chosen, setChosen] = useState<number | null>(null);
  const level = useMemo(() => {
    const list = [...(bands.data?.bands ?? [])].sort((a, b) => b.min - a.min);
    if (!list.length) return chosen ?? 0.75;
    const withFaces = list.filter(band => band.count > 0);
    if (chosen !== null) {
      const current = list.find(band => band.min === chosen);
      if (current && current.count > 0) return chosen;
      const lower = withFaces.find(band => band.min < chosen);
      if (lower) return lower.min;
    }
    return (withFaces[0] ?? list[0]).min;
  }, [bands.data, chosen]);
  const setLevel = (value: number) => setChosen(value);
  useEffect(() => { setChosen(null); }, [personId]);
  const sample = useResource<{ items: SampleFace[] }>(`/people/${personId}/review-sample?min_similarity=${level}&limit=36`);
  const [wrong, setWrong] = useState<Set<number>>(new Set());
  const action = useAction();
  const { pushUndo } = useApp();
  const viewer = useViewer();
  useEffect(() => { setWrong(new Set()); }, [level, personId]);
  const data = bands.data;
  if (bands.loading && !data) return <GallerySkeleton label="Loading review suggestions" />;
  if (!data && bands.error) return <ErrorNotice error={bands.error} retry={bands.reload} />;
  if (!data || !data.total) return null;
  const count = data.bands.find(band => band.min === level)?.count ?? 0;
  const flip = (id: number) => setWrong(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <section className="quick-review" aria-labelledby="quick-review-heading">
    <div className="quick-review-head">
      <div>
        <h2 id="quick-review-heading">Quick review</h2>
        <p className="small-text muted">{number(data.total)} faces need a look{data.confident
            ? ` (${number(data.confident)} confident suggestions are not shown: no review needed)` : ""}. Confirm the ones that clearly match
          {data.basis === "confirmed" ? ` the faces you already confirmed for ${name}` : ` ${name}'s group (no confirmed faces yet, so check carefully)`}.</p>
      </div>
      <Link className="button small" to={`/review?person_id=${personId}&mode=grid`}>Review the rest</Link>
    </div>
    <div className="quick-review-levels" role="group" aria-label="How closely faces must match">
      {data.bands.map(band => <button type="button" key={band.min} aria-pressed={level === band.min} onClick={() => setLevel(band.min)}>
        {Math.round(band.min * 100)}%+ <small>{number(band.count)}</small>
      </button>)}
    </div>
    {count > 0 && <>
      <p className="small-text">The weakest faces at this level are below. Tap any that are <strong>not</strong> {name}; they will be rejected.</p>
      {sample.loading && !sample.data && <GallerySkeleton label="Loading sample faces" />}
      <div className="quick-review-sample">
        {(sample.data?.items ?? []).map(face => <div key={face.id} className={`qr-tile${wrong.has(face.id) ? " is-wrong" : ""}`}>
          <button type="button" aria-pressed={wrong.has(face.id)}
            className={wrong.has(face.id) ? "wrong" : ""} onClick={() => flip(face.id)} title={`${Math.round(face.score * 100)}% match`}
            aria-label={`${wrong.has(face.id) ? "Marked wrong" : "Looks right"}: face ${face.id}, ${Math.round(face.score * 100)}% match`}>
            <Thumbnail src={faceThumb(face.id)} alt="" icon="people" />
            <span>{Math.round(face.score * 100)}%</span>
          </button>
          <button type="button" className="qr-view" title="View the photo or video"
            aria-label={`View the ${face.timestamp != null ? "video" : "photo"} of face ${face.id}`}
            onClick={() => {
              const ids = [...new Set((sample.data?.items ?? []).map(item => item.media_id))];
              viewer.openIds(ids, face.media_id, { timestamp: face.timestamp, paused: true, faceId: face.id });
            }}>
            <Icon name="eye" size={14} />
          </button>
        </div>)}
      </div>
    </>}
    <ErrorNotice error={bands.error || sample.error || action.error} />
    <div className="quick-review-actions">
      <Button className="button primary" disabled={!count || action.busy} onClick={() => void action.run(async () => {
        const result = await mutate<{ confirmed: number; rejected: number; audit_ids: number[] }>(`/people/${personId}/confirm-similar`,
          { min_similarity: level, wrong_face_ids: [...wrong] });
        pushUndo(`Confirmed ${number(result.confirmed)} faces of ${name}`, async () => {
          for (const id of [...result.audit_ids].reverse()) await mutate(`/audit/${id}/undo`);
          bands.reload(); sample.reload(); onDone();
        });
        setChosen(level); setWrong(new Set()); bands.reload(); sample.reload(); onDone();
      }, undefined, false)}>
        <Icon name="check" size={16} />
        Confirm {number(Math.max(0, count - wrong.size))} faces{wrong.size ? `, reject ${number(wrong.size)}` : ""}
      </Button>
    </div>
  </section>;
}
