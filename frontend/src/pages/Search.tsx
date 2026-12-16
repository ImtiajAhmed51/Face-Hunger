import { MediaFilterRail } from "../components/MediaFilterRail";
import { PhotosGridPreferences } from "../components/media/SharedMediaGrid";
import { Button } from "@/components/primitives/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { mutate, number } from "../api";
import { useAction } from "../context";
import { useResource, refreshData } from "../hooks";
import type { Dashboard, HybridQuery, MediaFilters, ParsedSearch, SavedSearch } from "../types";
import { HybridResults } from "../components/HybridResults";
import { MomentResults } from "../components/VideoMoments";
import { useT } from "../i18n";
import { Icon } from "../components/Icon";
import { MediaCollection } from "../components/MediaGrid";
import { PersonPicker, PersonToken } from "../components/PersonPicker";
import { chipsFor, withoutChip, type SearchChip } from "../lib/searchChips";
import {
  Badge,
  Dialog,
  Empty,
  ErrorNotice,
} from "../components/ui";

const initial: MediaFilters = {
  people: [],
  mode: "ANY",
  kind: "",
  date_from: "",
  date_to: "",
  confidence: "",
  reviewed: "",
  excluded: false,
  deleted: false,
  q: "",
  exclude_people: [],
  faces_min: null,
  faces_max: null,
};

const FACE_CHOICES: { value: string; label: string; min: number | null; max: number | null }[] = [
  { value: "", label: "Any number", min: null, max: null },
  { value: "1", label: "1 (alone)", min: 1, max: 1 },
  { value: "2", label: "Exactly 2", min: 2, max: 2 },
  { value: "3", label: "Exactly 3", min: 3, max: 3 },
  { value: "3+", label: "3 or more (group)", min: 3, max: null },
  { value: "5+", label: "5 or more", min: 5, max: null },
];
const faceChoice = (f: MediaFilters) =>
  FACE_CHOICES.find((c) => c.min === (f.faces_min ?? null) && c.max === (f.faces_max ?? null))?.value ?? "custom";

/** Filters only the legacy /media listing understands (fallback path). */
const usesLegacyFilters = (f: MediaFilters) => f.confidence !== "" || !!f.reviewed || !!f.excluded;

function toHybrid(f: MediaFilters, content: string, similar: number | null): HybridQuery {
  const q: HybridQuery = { people: f.people ?? [], people_mode: f.mode ?? "ANY" };
  if (content.trim()) q.text = content.trim();
  if (f.kind) q.kind = f.kind;
  if (f.date_from) q.date_from = f.date_from;
  if (f.date_to) q.date_to = f.date_to;
  if (similar !== null) q.similar_media_id = similar;
  if (f.q) q.name = f.q;
  if (f.deleted) q.deleted = true;
  if (f.exclude_people?.length) q.exclude_people = f.exclude_people;
  if (f.faces_min != null) q.faces_min = f.faces_min;
  if (f.faces_max != null) q.faces_max = f.faces_max;
  return q;
}

function fromHybrid(q: HybridQuery): MediaFilters {
  return { ...initial, people: q.people ?? [], mode: q.people_mode ?? "ANY", kind: q.kind ?? "",
    date_from: q.date_from ?? "", date_to: q.date_to ?? "", q: q.name ?? "", deleted: q.deleted ?? false,
    exclude_people: q.exclude_people ?? [], faces_min: q.faces_min ?? null, faces_max: q.faces_max ?? null };
}

export function Search({ focusRequest = 0, onFocusHandled }: {
  focusRequest?: number;
  onFocusHandled?: () => void;
}) {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const naturalQuery = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusRequest) {
      naturalQuery.current?.focus({ preventScroll: true });
      onFocusHandled?.();
    }
  }, [focusRequest, onFocusHandled]);
  const [query, setQuery] = useState(params.get("q") ?? "");
  const [content, setContent] = useState("");
  const [appliedContent, setAppliedContent] = useState("");
  const similar = Number(params.get("similar")) || null;
  const { data: dash } = useResource<Dashboard>("/dashboard");
  const saved = useResource<{ items: SavedSearch[] }>("/search/saved");
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [asCollection, setAsCollection] = useState(true);
  const [expansions, setExpansions] = useState<string[]>([]);
  const [draft, setDraft] = useState<MediaFilters>(initial);
  const [applied, setApplied] = useState<MediaFilters | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [picker, setPicker] = useState<"people" | "exclude" | null>(null);
  // Names for the chips (from the parser; people added by hand fall back to "Person N" until known).
  const [names, setNames] = useState<Record<number, string>>({});
  const [notes, setNotes] = useState<string[]>([]);
  const [validation, setValidation] = useState("");
  const action = useAction();
  const parseGeneration = useRef(0);
  const update = <K extends keyof MediaFilters>(
    key: K,
    value: MediaFilters[K],
  ) => setDraft((current) => ({ ...current, [key]: value }));
  const apply = () => {
    if (draft.date_from && draft.date_to && draft.date_from > draft.date_to) {
      setValidation("The end date must be on or after the start date.");
      return;
    }
    setValidation("");
    setApplied({ ...draft });
    setAppliedContent(content);
  };
  const runParse = (text: string) => {
    const generation = ++parseGeneration.current;
    return action.run(
      async () => {
        const parsed = await mutate<ParsedSearch>("/search/parse", { query: text });
        if (generation !== parseGeneration.current) return;
        const next: MediaFilters = {
          ...initial,
          people: parsed.people,
          mode: parsed.mode,
          kind: parsed.kind ?? "",
          date_from: parsed.date_from ?? "",
          date_to: parsed.date_to ?? "",
          q: parsed.embedding_query?.available ? "" : (parsed.text ?? ""),
          exclude_people: parsed.exclude_people ?? [],
          faces_min: parsed.faces_min ?? null,
          faces_max: parsed.faces_max ?? null,
        };
        const found: Record<number, string> = {};
        for (const chip of parsed.understood_as ?? []) {
          if (chip.id != null && chip.type === "person") found[chip.id] = chip.label;
          if (chip.id != null && chip.type === "not_person") found[chip.id] = chip.label.replace(/^not /, "");
        }
        setNames((current) => ({ ...current, ...found }));
        setNotes(parsed.notes ?? []);
        setDraft(next);
        setApplied(next);
        setContent(parsed.embedding_query?.available ? (parsed.text ?? "") : "");
        setAppliedContent(parsed.embedding_query?.available ? (parsed.text ?? "") : "");
        // Leftover words become a content search when SigLIP 2 is installed.
        setValidation("");
        setExpansions([]);
        // Optional local VLM: adds alternative visual phrasings (shown below, removable). Rules-only otherwise.
        void mutate<{ expansions: string[]; source: string }>("/search/rewrite", { query: text })
          .then((rewritten) => {
            if (generation === parseGeneration.current) setExpansions(rewritten.expansions ?? []);
          })
          .catch(() => {});
      },
      undefined,
      false,
    );
  };
  // Deep links: /search?q=... (command palette) and /search?similar=<media id> (viewer).
  const initialQ = params.get("q");
  const lastInitialKey = useRef<string | null>(null);
  useEffect(() => {
    if (initialQ && location.key !== lastInitialKey.current && !action.busy) {
      lastInitialKey.current = location.key;
      setQuery(initialQ);
      void runParse(initialQ);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQ, location.key, action.busy]);
  // Arriving via "Find similar" starts a fresh query around that item.
  useEffect(() => {
    if (similar === null || params.get("saved") || params.get("q")) return;
    setDraft(initial);
    setApplied({ ...initial });
    setContent("");
    setAppliedContent("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [similar]);
  // Deep link with explicit people: /search?people=4,57&mode=ALL (e.g. "Search together" on the Together page).
  const peopleParam = params.get("people");
  const modeParam = params.get("mode");
  useEffect(() => {
    if (!peopleParam || params.get("q") || params.get("saved")) return;
    const ids = peopleParam.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return;
    parseGeneration.current += 1;
    const next: MediaFilters = { ...initial, people: ids, mode: modeParam === "ANY" ? "ANY" : "ALL" };
    setDraft(next);
    setApplied(next);
    setContent("");
    setAppliedContent("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peopleParam, modeParam]);
  const savedId = Number(params.get("saved")) || null;
  const loadedSavedId = useRef<number | null>(null);
  useEffect(() => {
    if (savedId === null) loadedSavedId.current = null;
    const item = saved.data?.items.find((entry) => entry.id === savedId);
    if (!item || loadedSavedId.current === savedId) return;
    loadedSavedId.current = savedId;
    parseGeneration.current += 1;
    const next = fromHybrid(item.query);
    setDraft(next);
    setApplied(next);
    setContent(item.query.text ?? "");
    setAppliedContent(item.query.text ?? "");
    setExpanded(true);
  }, [savedId, saved.data]);
  const hybridQuery = useMemo(
    () => {
      if (!applied || usesLegacyFilters(applied)) return null;
      const q = toHybrid(applied, appliedContent, similar);
      if (expansions.length && appliedContent.trim()) q.expansions = expansions;
      return q;
    },
    [applied, appliedContent, similar, expansions],
  );
  return (
    <section className="photos-page photos-bento-page search-page">
      <div className="photos-hero-card search-hero-card">
        <header className="photos-heading photos-hero-top">
          <div className="photos-hero-title-group">
            <h1>Search</h1>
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
            <Button
              className={`button small photos-organize${expanded ? " is-active" : ""}`}
              aria-expanded={expanded}
              aria-controls="structured-filters"
              onClick={() => setExpanded((value) => !value)}
            >
              <Icon name="filter" size={15} />
              {expanded ? "Hide filters" : "Show filters"}
            </Button>
          </div>
        </header>
        <form
          className="search-hero-form" role="search" aria-label="Search your library"
          onSubmit={(event) => {
            event.preventDefault();
            if (!query.trim()) return;
            setParams(similar ? { similar: String(similar) } : {});
            void runParse(query.trim());
          }}
        >
          <Icon name="search" size={18} />
          <label htmlFor="natural-query" className="sr-only">
            Search by people, dates, and media type
          </label>
          <input
            id="natural-query" type="search" ref={naturalQuery}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="People, dates or filenames"
            autoComplete="off"
          />
          {query && (
            <Button
              type="button"
              className="icon-button search-hero-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                naturalQuery.current?.focus();
              }}
            >
              <Icon name="close" size={14} />
            </Button>
          )}
          <Button
            type="submit"
            className="button primary search-hero-submit"
            aria-label={action.busy ? "Searching…" : "Search"}
            disabled={action.busy || !query.trim()}
          >
            <span>{action.busy ? "Searching…" : "Search"}</span>
            <Icon name="arrow" size={16} aria-hidden="true" />
          </Button>
        </form>
        <div className="search-hero-controls">
          <MediaFilterRail label="Filter results by media type" selected={applied?.kind || ""}
            choices={[
              { key: "", icon: "layers", label: t("common.all") },
              { key: "photo", icon: "photo", label: t("common.photos") },
              { key: "video", icon: "video", label: t("common.videos") },
            ]}
            onSelect={key => {
              const kind = key as MediaFilters["kind"];
              parseGeneration.current += 1;
              setApplied(current => ({ ...(current ?? initial), kind }));
              update("kind", kind);
            }} />
          <span className="search-privacy-pill">
            <Icon name="shield" size={13} />
            Search runs on this device
          </span>
        </div>
      </div>
      {expanded && (
        <form
          className="collection photos-stage-card search-filters-card" aria-labelledby="search-filters-title"
          id="structured-filters"
          onSubmit={(event) => {
            event.preventDefault();
            apply();
          }}
        >
            <div className="filter-panel-heading">
              <h2 id="search-filters-title">Search filters</h2>
              <Button
                type="button"
                className="button small"
                onClick={() => {
                  parseGeneration.current += 1;
                  lastInitialKey.current = null;
                  loadedSavedId.current = null;
                  setExpansions([]);
                  setDraft(initial);
                  setApplied(null);
                  setContent("");
                  setAppliedContent("");
                  setParams({});
                  setQuery("");
                  setValidation("");
                }}
              >
                Reset search
              </Button>
            </div>
            <div className="collection-filters">
              <label className="field wide-field">
                What's in the picture
                <span className="input-icon">
                  <Icon name="search" size={18} aria-hidden="true" />
                  <input
                    type="search"
                    value={content}
                    onChange={(event) => setContent(event.target.value)}
                    placeholder="e.g. dog on the beach, birthday cake, snow"
                  />
                </span>
              </label>
            </div>
            <div className="people-filter" role="group" aria-labelledby="search-people-label">
              <span id="search-people-label" className="field-label">People</span>
              <div className="people-filter-tokens">
                {draft.people?.map((id) => (
                  <PersonToken
                    key={id}
                    id={id}
                    onRemove={() =>
                      update(
                        "people",
                        draft.people?.filter((value) => value !== id),
                      )
                    }
                  />
                ))}
                <Button
                  type="button"
                  className="button small piv-chip"
                  onClick={() => setPicker("people")}
                >
                  <Icon name="plus" size={16} />
                  Add person
                </Button>
                {!draft.people?.length && (
                  <span className="muted small-text">
                    Everyone in your library
                  </span>
                )}
              </div>
            </div>
            <div className="people-filter" role="group" aria-labelledby="search-exclude-label">
              <span id="search-exclude-label" className="field-label">Not in the picture</span>
              <div className="people-filter-tokens">
                {draft.exclude_people?.map((id) => (
                  <PersonToken key={id} id={id}
                    onRemove={() => update("exclude_people", draft.exclude_people?.filter((value) => value !== id))} />
                ))}
                <Button type="button" className="button small piv-chip" onClick={() => setPicker("exclude")}>
                  <Icon name="plus" size={16} />
                  Leave someone out
                </Button>
              </div>
            </div>
            <div className="filter-grid collection-filters">
              <label className="field field-inline">
                People in the picture
                <select value={faceChoice(draft)} onChange={(event) => {
                  const choice = FACE_CHOICES.find((c) => c.value === event.target.value);
                  if (choice) setDraft((current) => ({ ...current, faces_min: choice.min, faces_max: choice.max }));
                }}>
                  {FACE_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  {faceChoice(draft) === "custom" && <option value="custom">As typed in the search</option>}
                </select>
              </label>
              <label className="field field-inline">
                People matching
                <select
                  value={draft.mode}
                  onChange={(event) =>
                    update("mode", event.target.value as "ANY" | "ALL")
                  }
                >
                  <option value="ALL">Together in the picture</option>
                  <option value="ANY">Any of them</option>
                </select>
              </label>
              <label className="field field-inline">
                Media type
                <select
                  value={draft.kind}
                  onChange={(event) =>
                    update("kind", event.target.value as MediaFilters["kind"])
                  }
                >
                  <option value="">Photos & videos</option>
                  <option value="photo">Photos</option>
                  <option value="video">Videos</option>
                </select>
              </label>
              <label className="field field-inline">
                Review state
                <select
                  value={draft.reviewed}
                  onChange={(event) =>
                    update(
                      "reviewed",
                      event.target.value as MediaFilters["reviewed"],
                    )
                  }
                >
                  <option value="">Any review state</option>
                  <option value="confirmed">Confirmed</option>
                  <option value="unreviewed">Unreviewed</option>
                </select>
              </label>
              <label className="field">
                From date
                <input
                  type="date"
                  value={draft.date_from}
                  onChange={(event) => update("date_from", event.target.value)}
                />
              </label>
              <label className="field">
                Through date
                <input
                  type="date"
                  min={draft.date_from || undefined}
                  value={draft.date_to}
                  onChange={(event) => update("date_to", event.target.value)}
                />
              </label>
              <label className="field">
                Minimum match confidence
                <input
                  type="number"
                  min="0"
                  max="1"
                  step="0.01"
                  placeholder="Any confidence (0-1)"
                  value={draft.confidence}
                  onChange={(event) =>
                    update(
                      "confidence",
                      event.target.value === "" ? "" : Number(event.target.value),
                    )
                  }
                />
              </label>
              <label className="field wide-field">
                Filename contains
                <span className="input-icon">
                  <Icon name="search" size={18} aria-hidden="true" />
                  <input
                    type="search"
                    value={draft.q}
                    onChange={(event) => update("q", event.target.value)}
                    placeholder="Filter the original filename"
                  />
                </span>
              </label>
            </div>
            <div className="filter-footer collection-bar">
              <div className="inline-actions">
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={!!draft.excluded}
                    onChange={(event) => update("excluded", event.target.checked)}
                  />
                  Include excluded matches
                </label>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={!!draft.deleted}
                    onChange={(event) => update("deleted", event.target.checked)}
                  />
                  Deleted media only
                </label>
              </div>
              <Button type="submit" className="button primary">
                Apply filters
                <Icon name="arrow" size={16} />
              </Button>
            </div>
            <ErrorNotice error={validation} />
        </form>
      )}
      <div className="photos-results photos-stage-card search-stage-card">
        <ErrorNotice error={action.error} />
        {expansions.length > 0 && (
          <div className="search-expansions" role="group" aria-label={t("vlm.expansions")}>
            <span className="muted small-text">{t("vlm.expansions")}</span>
            {expansions.map((phrase) => (
              <Button key={phrase} className="badge" onClick={() => setExpansions((list) => list.filter((p) => p !== phrase))}
                aria-label={t("vlm.removeExpansion", { phrase })}>{phrase} ×</Button>
            ))}
          </div>
        )}
        <PhotosGridPreferences>
        {applied ? (
          <>
            <UnderstoodAs filters={applied} content={appliedContent} names={names} notes={notes}
              onChange={(filters, text) => {
                setDraft(filters);
                setApplied(filters);
                setContent(text);
                setAppliedContent(text);
              }} />
            <div className="results-heading">
              <h2>Your results</h2>
              {(applied.people?.length ?? 0) > 1 && (
                <Badge tone="teal">{applied.mode === "ALL" ? "Together" : "Any of them"}</Badge>
              )}
              {hybridQuery && (
                <Button className="button small" onClick={() => { setSaveName(query || appliedContent || "My search"); setSaveOpen(true); }}>
                  <Icon name="plus" size={16} />
                  Save search
                </Button>
              )}
            </div>
            {similar !== null && (
              <div className="inline-actions">
                <Badge tone="teal">Looks like media #{similar}</Badge>
                <Button className="text-link" onClick={() => setParams({})}>Clear</Button>
              </div>
            )}
            {hybridQuery?.text && <MomentResults text={hybridQuery.text} people={hybridQuery.people} />}
            {!hybridQuery && (applied.faces_min != null || applied.faces_max != null) && (
              <div className="search-unmatched" role="status">
                <Icon name="alert" size={18} />
                <div><p>The number of people can't be combined with “minimum match confidence”, “review state” or
                  “include excluded matches”. Clear those to use it; it is not applied to these results.</p></div>
              </div>
            )}
            {hybridQuery ? (
              <HybridResults query={hybridQuery} />
            ) : (
              <MediaCollection compact
                filters={applied}
                tools={false}
                emptyTitle="No moments match just yet"
                emptyDescription="Try a wider date range, ANY instead of ALL, fewer people, or include excluded matches. Only indexed files can appear in search."
              />
            )}
          </>
        ) : (
          <Empty
            icon="search"
            title="Search your library"
            description="Search by name or year, or choose Photos or Videos to browse."
          />
        )}
        </PhotosGridPreferences>
        {!!saved.data?.items.length && (
          <section className="saved-searches" aria-label="Saved searches and smart collections">
            <h2 className="field-label">Saved searches and smart collections</h2>
            <div className="inline-actions saved-searches-list">
              {saved.data.items.map((item) => (
                <span key={item.id} className="inline-actions">
                  <Button className="button small" onClick={() => {
                    const next = fromHybrid(item.query);
                    setDraft(next);
                    setApplied(next);
                    setContent(item.query.text ?? "");
                    setAppliedContent(item.query.text ?? "");
                    setParams(item.query.similar_media_id ? { similar: String(item.query.similar_media_id) } : {});
                    setExpanded(true);
                    void mutate(`/search/saved/${item.id}/run`, { limit: 1 });
                  }}>
                    <Icon name={item.is_collection ? "folder" : "search"} size={14} />
                    {item.name}{item.is_collection ? " · Smart collection" : ""}
                  </Button>
                  {!item.is_collection && <Button className="icon-button" aria-label={`Delete saved search ${item.name}`}
                    onClick={() => void action.run(() => mutate(`/search/saved/${item.id}`, undefined, "DELETE"), "Saved search removed.")}>
                    <Icon name="close" size={14} />
                  </Button>}
                </span>
              ))}
            </div>
          </section>
        )}
      </div>
      <Dialog open={saveOpen} onClose={() => setSaveOpen(false)} title="Save this search" busy={action.busy}>
        <form onSubmit={async (event) => {
          event.preventDefault();
          if (!hybridQuery || !saveName.trim()) return;
          const { page: _page, limit: _limit, ...rest } = hybridQuery;
          void _page; void _limit;
          const endpoint = asCollection ? "/collections" : "/search/saved";
          if (await action.run(() => mutate(endpoint, { name: saveName.trim(), query: rest }), "Search saved.")) {
            setSaveOpen(false);
            refreshData();
          }
        }}>
          <div className="dialog-body">
            <label className="field">Name<input autoFocus value={saveName} onChange={(event) => setSaveName(event.target.value)} required /></label>
            <label className="check-label">
              <input type="checkbox" checked={asCollection} onChange={(event) => setAsCollection(event.target.checked)} />
              {t("library.saveAsCollection")}
            </label>
            <ErrorNotice error={action.error} />
          </div>
          <div className="dialog-footer">
            <Button type="button" className="button" disabled={action.busy} onClick={() => setSaveOpen(false)}>Cancel</Button>
            <Button type="submit" className="button primary" disabled={!saveName.trim() || action.busy}>{action.busy ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        className="search-person-dialog"
        open={picker !== null}
        onClose={() => setPicker(null)}
        title={picker === "exclude" ? "Who should not be in the picture?" : "Who are you looking for?"}
      >
        <div className="dialog-body">
          <PersonPicker
            excluded={[...(draft.people ?? []), ...(draft.exclude_people ?? [])]}
            onSelect={(person) => {
              setNames((current) => ({ ...current, [person.id]: person.display_name }));
              if (picker === "exclude") update("exclude_people", [...(draft.exclude_people ?? []), person.id]);
              else update("people", [...(draft.people ?? []), person.id]);
              setPicker(null);
            }}
          />
        </div>
      </Dialog>
    </section>
  );
}

/** "Understood as": the search as chips. × removes a part; the together/either chip switches. */
function UnderstoodAs({ filters, content, names, notes, onChange }: {
  filters: MediaFilters; content: string; names: Record<number, string>; notes: string[];
  onChange: (filters: MediaFilters, content: string) => void;
}) {
  const chips = chipsFor(filters, content, names);
  if (!chips.length) return null;
  const act = (chip: SearchChip) => {
    const { filters: next, content: text } = withoutChip(filters, content, chip);
    onChange(next, text);
  };
  return (
    <div className="understood collection" role="group" aria-label="Understood as">
      <span className="understood-label">Understood as</span>
      {chips.map((chip) => chip.toggle ? (
        <button key={chip.key} type="button" className={`piv-chip understood-chip is-${chip.type}`} onClick={() => act(chip)}
          title="Click to switch between together and any of them">
          {chip.label} <Icon name="merge" size={12} />
        </button>
      ) : (
        <span key={chip.key} className={`piv-chip understood-chip is-${chip.type}`}>
          {chip.type === "person" || chip.type === "not_person"
            ? <ChipName id={chip.id!} known={names[chip.id!]} negated={chip.type === "not_person"} /> : chip.label}
          <button type="button" aria-label={`Remove ${chip.label}`} onClick={() => act(chip)}><Icon name="close" size={12} /></button>
        </span>
      ))}
      {notes.map((note) => <span key={note} className="understood-note">{note}</span>)}
    </div>
  );
}

function ChipName({ id, known, negated }: { id: number; known?: string; negated: boolean }) {
  const person = useResource<{ display_name: string }>(known ? null : `/people/${id}`);
  const label = known ?? person.data?.display_name ?? `Person ${id}`;
  return <>{negated ? `not ${label}` : label}</>;
}
