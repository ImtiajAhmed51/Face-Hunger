import { LibraryHeading } from "./LibraryHeading";
import { Button } from "@/components/primitives/button";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  batch,
  bytes,
  dateLabel,
  mutate,
  number,
  queryString,
  timeLabel,
} from "../api";
import { useAction, useApp } from "../context";
import { collectionFilters } from "../mediaFilters";
import {
  useAnimatedList,
  useDebounced,
  useResource,
  useSelection,
} from "../hooks";
import { faceThumb } from "../lib/faceThumb";
import type { Media, MediaFilters } from "../types";
import { Icon } from "./Icon";
import { SelectionBar } from "./SelectionBar";
import { SharedMediaGrid, type Selection } from "./media/SharedMediaGrid";
import { useMediaAspects } from "./media/useMediaAspects";
import { PersonPicker, PersonToken } from "./PersonPicker";
import {
  Badge,
  ConfirmDialog,
  Dialog,
  Empty,
  ErrorNotice,
  Thumbnail,
} from "./ui";

import { VideoHoverPreview } from './VideoHoverPreview';
import { useLongPress } from "../longPress";
import { undoAudit, type Audited } from '../audit';
import { useWindowedPages } from '../virtual/useWindowedPages';
import { useConversionStatuses } from '../conversionStatuses';

interface PurgeResult { deleted_files: number; removed_from_index: number; failed: { id: number; error: string }[] }

/** Report original files that could not be moved to recovery. */
function purgeProblem(result: PurgeResult): void {
  if (!result.failed.length) return;
  const done = result.removed_from_index;
  throw new Error(`${result.failed.length} item(s) could not be moved to recovery${done ? ` (${done} were)` : ""}. ${result.failed[0].error}`);
}

type SelectMode = "toggle" | "range" | "paint";
type ConversionMap = ReturnType<typeof useConversionStatuses>;

export function MediaCard({
  item, selected, selecting = false, onSelect, onOpen, conversionMap, paintRef, phase = "shown", placeholder,
}: {
  item: Media;
  selected: boolean;
  /** Something is selected: a tap toggles this item instead of opening it. */
  selecting?: boolean;
  onSelect?: (id: number, event?: ReactMouseEvent, mode?: SelectMode) => void;
  onOpen: (id: number) => void;
  conversionMap: ConversionMap;
  paintRef: { current: boolean };
  phase?: string;
  placeholder?: string;
}) {
  // Touch: press and hold to select.
  const longPress = useLongPress(() => onSelect?.(item.id, undefined, "toggle"));
  return (
          <article
            className={`media-card anim-item anim-${phase} ${selected ? "selected" : ""}${selecting ? " selecting" : ""}`}
            {...(onSelect ? longPress.handlers : {})}
                        inert={phase === "exit"}
            onMouseEnter={() => {
              if (paintRef.current && onSelect)
                onSelect(item.id, undefined, "paint");
            }}
          >
            <div className="media-image" data-viewer-home={item.id}>
              <Button
                className="image-button"
                onClick={(event) => {
                  if (longPress.consumeClick()) return;   // the click that ends a long press
                  if (selecting && onSelect) onSelect(item.id, event, event.shiftKey ? "range" : "toggle");
                  else onOpen(item.id);
                }}
                aria-label={selecting ? `${selected ? "Deselect" : "Select"} ${item.name}` : `Open ${item.name}`}
              >
                {item.kind === "video" ? (
                  <VideoHoverPreview id={item.id} name={item.name} />
                ) : (
                  <Thumbnail
                    src={`/api/media/${item.id}/thumbnail?size=384${item.edit_version ? `&v=${item.edit_version}` : ""}`}
                    alt={item.name}
                    icon="photo"
                    placeholder={item.edited ? undefined : placeholder}
                  />
                )}
              </Button>
              {onSelect && (
                <label
                  className="select-check"
                  onMouseDown={(event) => {
                    if (event.button === 0 && !event.shiftKey)
                      paintRef.current = true;
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => { /* Click handles keyboard and pointer activation with modifier keys. */ }}
                    onClick={(event) => {
                      if (!selecting && (event.nativeEvent as PointerEvent).pointerType === "touch") {
                        event.preventDefault();
                        return;
                      }
                      event.stopPropagation();
                      onSelect(item.id, event, event.shiftKey ? "range" : "toggle");
                    }}
                    aria-label={`Select ${item.name}`}
                  />
                </label>
              )}
              {item.kind === "video" && (
                <span className="media-duration">
                  <Icon name="play" size={12} />
                  {timeLabel(item.duration)}
                </span>
              )}
              {item.size > 0 && (
                <span className="media-size-badge" title="File size">
                  {bytes(item.size)}
                </span>
              )}
              {(item.missing ||
                item.deleted_at ||
                item.status === "failed") && (
                <span className="media-warning">
                  <Icon name="alert" size={13} />
                  {item.missing
                    ? "Missing"
                    : item.deleted_at
                      ? "Deleted"
                      : "Failed"}
                </span>
              )}
              {item.offline && !item.missing && !item.deleted_at && (
                <span className="media-warning media-offline" title="The original is on a library that is offline. Thumbnails and search still work.">
                  <Icon name="alert" size={13} />
                  Offline
                </span>
              )}
              {item.kind === "video" && conversionMap[item.id] && (
                <span
                  className={`media-convert-badge tone-${conversionMap[item.id].status}`}
                  title={
                    conversionMap[item.id].stage ||
                    conversionMap[item.id].status
                  }
                >
                  {conversionMap[item.id].status === "failed" ? (
                    <>
                      <Icon name="alert" size={12} /> Failed
                    </>
                  ) : conversionMap[item.id].status === "completed" ? (
                    <>Converted</>
                  ) : conversionMap[item.id].status === "needs_conversion" ? (
                    <>Convert to play</>
                  ) : conversionMap[item.id].status === "pending" ? (
                    <>Queued</>
                  ) : (
                    <>
                      {conversionMap[item.id].indeterminate ||
                      !(conversionMap[item.id].progress > 0)
                        ? "Converting…"
                        : `${Math.round(conversionMap[item.id].progress)}%`}
                    </>
                  )}
                </span>
              )}
              {(!!item.rating || item.label || item.flag) && (
                <span className={`media-rating ${item.label ? `label-${item.label.toLowerCase()}` : ""}`}>
                  {item.flag === "reject" ? "✕" : item.flag === "pick" ? "⚑" : ""}{item.rating ? "★".repeat(item.rating) : ""}
                </span>
              )}
              {!!item.face_count && (
                <span className="face-count">
                  <Icon name="people" size={12} />
                  {item.face_count}
                </span>
              )}
            </div>
            {(
              <div className="media-caption">
                <strong title={item.name}>{item.name}</strong>
                <span className="media-meta-line">
                  {dateLabel(item.captured_at)}
                  {item.size > 0 ? (
                    <em className="media-size-text">{bytes(item.size)}</em>
                  ) : null}
                  {item.width && item.height ? (
                    <span className="media-dims">
                      {item.width}×{item.height}
                    </span>
                  ) : null}
                </span>
                {item.people.length > 0 && (
                  <p
                    title={item.people
                      .map((person) => person.display_name)
                      .join(", ")}
                  >
                    {item.people
                      .map((person) => person.display_name)
                      .join(", ")}
                  </p>
                )}
              </div>
            )}
          </article>
  );
}

export function MediaGrid({
  items,
  selected,
  onSelect,
  onOpen,
}: {
  items: Media[];
  selected?: Set<number>;
  onSelect?: (id: number, event?: ReactMouseEvent, mode?: SelectMode) => void;
  onOpen: (id: number) => void;
}) {
  const paintRef = usePaintSelect();
  const animated = useAnimatedList(items, (item) => item.id);
  const conversionMap = useConversionStatuses(items);
  return (
    <div className="media-grid">
      {animated.map(({ item, key, phase }) => (
        <MediaCard key={key} item={item} phase={phase} selected={selected?.has(item.id) ?? false} selecting={(selected?.size ?? 0) > 0}
          onSelect={onSelect} onOpen={onOpen} conversionMap={conversionMap} paintRef={paintRef} />
      ))}
    </div>
  );
}

function usePaintSelect() {
  const paintRef = useRef(false);
  useEffect(() => {
    const up = () => { paintRef.current = false; };
    window.addEventListener("mouseup", up);
    window.addEventListener("blur", up);
    return () => { window.removeEventListener("mouseup", up); window.removeEventListener("blur", up); };
  }, []);
  return paintRef;
}

export function SelectLoaded({ items, selection, compact, pending = false }: {
  items: readonly Media[]; selection: Selection; compact: boolean; pending?: boolean;
}) {
  if (!items.length && !pending) return null;
  return (
    <label className="check-label">
      <input
        type="checkbox"
        disabled={pending}
        checked={
          items.length > 0 &&
          items.every((item) => selection.selected.has(item.id))
        }
        ref={node => {
          if (node) node.indeterminate = !node.checked && items.some(item => selection.selected.has(item.id));
        }}
        onChange={() => selection.all(items.map((item) => item.id))}
      />
      Select loaded{compact && ` (${number(items.length)})`}
    </label>
  );
}

/**
 * A ``/media`` list on any tab: the shared justified grid, multi-select and app-wide viewer.
 * ``listPath`` (the list's ``/media?…`` path) lets the grid fetch every item's shape up front for
 * justified rows; without it the grid is square.
 */
export function VirtualMediaGrid({ compact = false, windowed, selection, listPath, aspects: given, onOpen, label = "Media", describe }: {
  compact?: boolean;
  windowed: ReturnType<typeof useWindowedPages<Media>>;
  selection?: Selection;
  listPath?: string | null;
  /** Width/height per item in list order, when the caller already knows them (search results). */
  aspects?: ArrayLike<number> | null;
  describe?: (item: Media) => string | undefined;
  /** Override the default (the app-wide viewer over this list). */
  onOpen?: (id: number, index: number) => void;
  label?: string;
}) {
  const fetched = useMediaAspects(given ? null : listPath ?? null);
  const aspects = given ?? fetched.aspects;
  return <SharedMediaGrid compact={compact} loading={windowed.loading} layoutPending={fetched.loading}
    source={windowed} aspects={aspects} selection={selection} label={label} describe={describe}
    onOpen={onOpen ? (index, item) => onOpen(item.id, index) : undefined} />;
}

const MEDIA_SORT_OPTIONS = [
  { value: "indexed", label: "Recently added" },
  { value: "date", label: "Newest first" },
  { value: "size_desc", label: "Size · largest" },
  { value: "size_asc", label: "Size · smallest" },
  { value: "name", label: "Name A–Z" },
  { value: "best", label: "Best shots first" },
] as const;

export function MediaCollection({
  compact = false,
  heading,
  filters = {},
  tools = true,
  personId,
  emptyTitle = "Nothing here just yet",
  emptyDescription = "Add a library in Settings and run a scan. Your indexed media will appear here.",
  deletedOnly = false,
  initialSort = "date",
  defaultShowFilters = false,
}: {
  compact?: boolean;
  heading?: { title: string; description: string };
  initialSort?: (typeof MEDIA_SORT_OPTIONS)[number]["value"];
  filters?: MediaFilters;
  tools?: boolean;
  personId?: number;
  emptyTitle?: string;
  emptyDescription?: string;
  /** When true, show only soft-deleted media and permanent-delete actions. */
  deletedOnly?: boolean;
  defaultShowFilters?: boolean;
}) {
  const [q, setQ] = useState("");
  const search = useDebounced(q);
  const [excluded, setExcluded] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [sort, setSort] =
    useState<(typeof MEDIA_SORT_OPTIONS)[number]["value"]>(initialSort);
  const [excludePeople, setExcludePeople] = useState<number[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showFilters, setShowFilters] = useState(defaultShowFilters);
  const { pushUndo } = useApp();

  // While "Hide people" is open only its own list follows each pick (who is still in the view); the
  // grid, the people row and the counts behind the dialog are reloaded once, when it closes. Each
  // pick used to reload all of them (about six heavy queries), which piled up after a few dozen picks.
  const [appliedExclude, setAppliedExclude] = useState<number[]>([]);
  useEffect(() => {
    if (!pickerOpen) setAppliedExclude(current => sameIds(current, excludePeople) ? current : excludePeople);
  }, [pickerOpen, excludePeople]);
  const actualFilters = collectionFilters(filters, { tools, deletedOnly, search, excluded, deleted, sort, excludePeople: appliedExclude });
  const filterKey = queryString(actualFilters);
  const pickerKey = queryString(collectionFilters(filters, { tools, deletedOnly, search, excluded, deleted, sort, excludePeople }));
  // "People in this view": narrow the grid to one of the people still shown, or to the items with
  // nobody recognised in them ("Others"). The people row itself always lists the whole view.
  const [focus, setFocus] = useState<{ type: "person"; id: number } | { type: "others" } | null>(null);
  useEffect(() => {
    if (focus?.type === "person" && appliedExclude.includes(focus.id)) setFocus(null);
  }, [appliedExclude, focus]);
  const gridKey = !focus ? filterKey
    : `${filterKey}${filterKey ? "&" : ""}${focus.type === "person" ? `people=${focus.id}` : "no_people=1"}`;

  // One layout everywhere: the shared justified grid (virtualised, smooth at 100k+ items).
  const windowed = useWindowedPages<Media>(`/media?${gridKey}`, 120);
  const resource = { data: windowed.count || !windowed.loading ? { items: windowed.loaded, total: windowed.count } : undefined,
    loading: windowed.loading, refreshing: windowed.refreshing, error: windowed.error, reload: windowed.reload };
  const selection = useSelection(gridKey);
  const action = useAction();
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [emptyOpen, setEmptyOpen] = useState(false);
  const [hiddenIds, setHiddenIds] = useState<Set<number>>(new Set());

  // Drop optimistic hides once the server list no longer includes them
  useEffect(() => {
    if (!resource.data?.items) return;
    const live = new Set(resource.data.items.map((item) => item.id));
    setHiddenIds((prev) => {
      if (!prev.size) return prev;
      const next = new Set<number>();
      for (const id of prev) if (live.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
  }, [resource.data]);

  const items = useMemo(() => (resource.data?.items ?? []).filter(
    (item) => !hiddenIds.has(item.id),
  ), [resource.data, hiddenIds]);

  const ids = Array.from(selection.selected);
  const selectedCount = ids.length;
  // The Deleted tab, or "Deleted media" ticked: restore / delete permanently instead of delete.
  const trashView = deletedOnly || !!actualFilters.deleted;


  const purgeDialog = (
    <ConfirmDialog
      open={purgeOpen}
      onClose={() => setPurgeOpen(false)}
      title={`Move ${selectedCount} file(s) to recovery?`}
      description="Face Hunger moves verified originals to hidden recovery folders beside their current locations and removes their index records. The files still take up disk space. Type DELETE to confirm."
      label="Move to recovery"
      confirmation="DELETE"
      onConfirm={async () => {
        const target = [...ids];
        setHiddenIds((prev) => {
          const next = new Set(prev);
          target.forEach((id) => next.add(id));
          return next;
        });
        try {
          const result = await mutate<PurgeResult>("/media/purge", { media_ids: target, confirm: "DELETE" });
          selection.remove(target.filter((id) => !result.failed.some((f) => f.id === id)));
          if (result.failed.length) resource.reload();
          purgeProblem(result);
        } finally {
          setHiddenIds(new Set());
        }
      }}
      success="Selected originals moved to recovery and removed from the index."
    />
  );

  const emptyDialog = (
    <ConfirmDialog
      open={emptyOpen}
      onClose={() => setEmptyOpen(false)}
      title="Empty Deleted?"
      description="Face Hunger moves verified originals to hidden recovery folders beside their current locations. This removes their index records and keeps the files on disk. Type DELETE to confirm."
      label="Empty Deleted"
      confirmation="DELETE"
      onConfirm={async () => {
        const result = await mutate<PurgeResult>("/media/empty-deleted", { confirm: "DELETE" });
        selection.clear();
        purgeProblem(result);
      }}
      success="Verified originals moved to recovery and removed from the index."
    />
  );

  const combinedToolbar = compact && tools;
  const filterToggle = tools && compact && (
    <Button className="button small photos-filter-toggle" aria-expanded={showFilters}
      onClick={() => setShowFilters(open => !open)}>
      <Icon name="filter" size={16} />{showFilters ? "Hide filters" : "Filter & sort"}
      {!showFilters && (search || excluded || deleted || focus || excludePeople.length > 0 || sort !== initialSort) ? " · Active" : ""}
    </Button>
  );
  const selectionSummary = (
    <div className="inline-actions">
      <SelectLoaded items={items} selection={selection} compact={compact} pending={resource.loading} />
      <span className="muted small-text">
        {resource.error ? "" : resource.data
          ? `${number(resource.data.total)} ${resource.data.total === 1 ? "result" : "results"}`
          : "Your local collection"}
        {selectedCount > 0 && ` · ${number(selectedCount)} selected`}
      </span>
      {resource.refreshing && <Badge>Updating</Badge>}
    </div>
  );

  return (
    <section className="collection" aria-label="Media collection">
      {heading && <LibraryHeading {...heading} images={items.slice(0, 3).map(item => `/api/media/${item.id}/thumbnail?size=384`)} />}
      {combinedToolbar ? <div className="collection-bar media-toolbar">{selectionSummary}{filterToggle}</div> : filterToggle}
      {tools && (!compact || showFilters) && (
        <div className="collection-filters">
          <label className="input-icon">
            <Icon name="search" size={18} />
            <input
              type="search"
              aria-label="Filter media by filename"
              placeholder="Filter by filename..."
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
            {q && (
              <Button
                type="button"
                className="icon-button search-hero-clear"
                aria-label="Clear filename filter"
                onClick={() => setQ("")}
              >
                <Icon name="close" size={16} />
              </Button>
            )}
          </label>
          <label className="field-inline">
            <span className="sr-only">Sort media</span>
            <select
              aria-label="Sort media"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as typeof sort);
              }}
            >
              {MEDIA_SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          {!deletedOnly && !filters?.no_faces && (
            <Button
              type="button"
              className="button small"
              onClick={() => setPickerOpen(true)}
            >
              <Icon name="hidden" size={16} />
              Hide people
              {excludePeople.length ? ` (${excludePeople.length})` : ""}
            </Button>
          )}
          {!deletedOnly && (
            <>
              <label className={`check-label bento-toggle-pill${excluded ? " is-on" : ""}`}>
                <input
                  type="checkbox"
                  checked={excluded}
                  onChange={(event) => setExcluded(event.target.checked)}
                />
                Include excluded matches
              </label>
              <label className={`check-label bento-toggle-pill${deleted ? " is-on" : ""}`}>
                <input
                  type="checkbox"
                  checked={deleted}
                  onChange={(event) => setDeleted(event.target.checked)}
                />
                Deleted media
              </label>
            </>
          )}
          {deletedOnly && (
            <Button
              type="button"
              className="button small danger-text"
              disabled={action.busy || !(resource.data?.total)}
              onClick={() => setEmptyOpen(true)}
            >
              <Icon name="trash" size={16} />
              Empty Deleted
            </Button>
          )}
        </div>
      )}
      {tools && (!compact || showFilters) && !deletedOnly && !filters.no_faces && <PeopleInView viewKey={filterKey} focus={focus} onFocus={setFocus} />}
      {!!excludePeople.length && (
        <div className="collection-bar excluded-people-bar">
          <div className="inline-actions">
            <span className="muted small-text">Hiding media with:</span>
            {excludePeople.map((id) => (
              <PersonToken
                key={id}
                id={id}
                onRemove={() =>
                  setExcludePeople((list) => list.filter((x) => x !== id))
                }
              />
            ))}
            <Button
              type="button"
              className="button ghost small"
              onClick={() => setExcludePeople([])}
            >
              Clear all
            </Button>
          </div>
        </div>
      )}
      <Dialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="Hide people from this view"
      >
        <div className="dialog-body">
          <p className="muted small-text">
            Select people to exclude. Photos/videos that contain any of them
            will be hidden. Only people who still appear in this view are listed:
            someone whose photos/videos are all hidden already drops out.
          </p>
          <PersonPicker
            excluded={excludePeople}
            viewPath={`/media?${pickerKey}`}
            label="Add someone to hide"
            onSelect={(person) => {
              setExcludePeople((list) =>
                list.includes(person.id) ? list : [...list, person.id],
              );
            }}
          />
        </div>
        <div className="dialog-footer">
          <Button
            type="button"
            className="button primary"
            onClick={() => setPickerOpen(false)}
          >
            Done
          </Button>
        </div>
      </Dialog>
      {!combinedToolbar && <div className="collection-bar">{selectionSummary}</div>}
      <SelectionBar ids={ids} onClear={selection.clear}
        onDeleted={() => resource.reload()}
        standard={{ remove: !trashView, album: !trashView }}
        actions={[
          ...(trashView ? [
            { key: "restore", label: "Restore", icon: "restore" as const, success: "Media restored.",
              run: async (target: number[]) => {
                const result = await mutate<Audited>("/batch/restore", { media_ids: target });
                pushUndo(`Restored ${target.length} item(s)`, undoAudit(result.audit_id));
                resource.reload();
              } },
            { key: "purge", label: "Move to recovery", icon: "alert" as const, clears: false,
              run: () => setPurgeOpen(true) },
          ] : []),
          ...(!trashView && filters.favorite ? [
            { key: "unfavorite", label: "Remove from favorites", icon: "star" as const, success: "Removed from favorites.",
              run: async (target: number[]) => {
                const result = await mutate<Audited>("/favorites", { media_ids: target, favorite: false });
                pushUndo(`Removed ${target.length} from favorites`, undoAudit(result.audit_id));
                resource.reload();
              } },
          ] : []),
          ...(!trashView && !filters.favorite ? [
            { key: "favorite", label: "Add to favorites", icon: "star" as const, success: "Added to favorites.",
              run: async (target: number[]) => {
                const result = await mutate<Audited>("/favorites", { media_ids: target, favorite: true });
                pushUndo(`Added ${target.length} to favorites`, undoAudit(result.audit_id));
              } },
          ] : []),
          ...(personId && !trashView ? [
            { key: "exclude", label: "Exclude for this person", icon: "hidden" as const, success: "Selected media excluded for this person.",
              run: (target: number[]) => batch(target, (media_id) => mutate("/exclusions", { person_id: personId, media_id })) },
          ] : []),
        ]} />
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {resource.error ? null : !resource.loading && resource.data && !items.length ? (
        <Empty
          icon={filters.kind === "video" ? "video" : "photo"}
          title={search ? "No matching files" : emptyTitle}
          description={search ? "Try a different filename or clear the search." : emptyDescription}
        >{search && <Button className="button" onClick={() => setQ("")}>Clear search</Button>}</Empty>
      ) : (
        <VirtualMediaGrid compact={compact}
          windowed={windowed}
          selection={selection}
          listPath={`/media?${gridKey}`}
          label={deletedOnly ? "Deleted media" : filters.favorite ? "Favorites" : filters.no_faces ? "No faces" : filters.kind === "video" ? "Videos" : "Photos"}
        />
      )}
      {tools && (
        <p className="muted small-text keyboard-tip pv-info-actions-spaced">
          Tab to a file. Press Enter to open it or Space to select it.
        </p>
      )}
      {purgeDialog}
      {emptyDialog}
    </section>
  );
}


type PersonInView = { id: number; display_name: string; representative_face_id: number | null; media_left: number };

/** The people still shown in this view (after any you hid), most items first, then "Others": the
 *  photos and videos with nobody recognised in them. Tap one to show only theirs; tap again for all. */
function sameIds(a: readonly number[], b: readonly number[]) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function PeopleInView({ viewKey, focus, onFocus }: {
  viewKey: string;
  focus: { type: "person"; id: number } | { type: "others" } | null;
  onFocus: (focus: { type: "person"; id: number } | { type: "others" } | null) => void;
}) {
  const sep = viewKey ? "&" : "";
  const people = useResource<{ items: PersonInView[]; total: number }>(`/media?${viewKey}${sep}people_in_view=1&limit=60`);
  const others = useResource<{ total: number }>(`/media?${viewKey}${sep}no_people=1&limit=1`);
  const list = people.data?.items ?? [];
  if (!list.length && !(others.data?.total)) return null;
  const isOn = (id: number) => focus?.type === "person" && focus.id === id;
  return (
    <section className="people-in-view" aria-label="People in this view">
      <div className="people-in-view-head">
        <span>People in this view{people.data ? <small> · {number(people.data.total)}</small> : null}</span>
        {focus && <Button type="button" className="text-link" onClick={() => onFocus(null)}>Show all</Button>}
      </div>
      <div className="people-in-view-row" role="group" aria-label="Filter by person">
        {list.map((person) => (
          <Button key={person.id} type="button" className={`piv-chip${isOn(person.id) ? " is-on" : ""}`} aria-pressed={isOn(person.id)}
            onClick={() => onFocus(isOn(person.id) ? null : { type: "person", id: person.id })}
            title={`${person.display_name}: ${number(person.media_left)} photos/videos here`}>
            <span className="piv-face">
              {person.representative_face_id ? <img src={faceThumb(person.representative_face_id)} alt="" loading="lazy" /> : <Icon name="people" size={18} />}
            </span>
            <span className="piv-name">{person.display_name}</span>
            <small>{number(person.media_left)}</small>
          </Button>
        ))}
        {(people.data?.total ?? 0) > list.length && (
          <span className="piv-more muted small-text">+{number((people.data?.total ?? 0) - list.length)} more · use Hide people to search</span>
        )}
        {!!others.data?.total && (
          <Button type="button" className={`piv-chip piv-others${focus?.type === "others" ? " is-on" : ""}`} aria-pressed={focus?.type === "others"}
            onClick={() => onFocus(focus?.type === "others" ? null : { type: "others" })}
            title="Photos and videos with nobody recognised in them">
            <span className="piv-face"><Icon name="photo" size={18} /></span>
            <span className="piv-name">Others</span>
            <small>{number(others.data.total)}</small>
          </Button>
        )}
      </div>
    </section>
  );
}
