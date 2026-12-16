import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Button } from '@/components/primitives/button';
import { mutate, number, queryString } from '../api';
import { useAction, useApp } from '../context';
import { useDebounced, useResource } from '../hooks';
import type { Job } from '../types';
import { ChooseFolderButton } from './FolderChooser';
import { Icon } from './Icon';
import { Badge, ConfirmDialog, Dialog, Empty, ErrorNotice, GallerySkeleton, Loading, Pagination } from './ui';

type DatasetJob = Job & { folder_exists?: boolean; waiting_for?: { id: number; kind: string }[] };
const KIND_LABEL: Record<string, string> = { index: 'library scan', auto_identity: 'identity clean-up', find_people: 'finding people', video_analysis: 'video analysis',
  embed_backfill: 'search index', quality_scoring: 'photo quality', event_detection: 'events', metadata_backfill: 'photo details' };
const duration = (seconds: number) => seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} h`;

type Options = { confirmed_only: boolean; min_quality: number; min_face_px: number; one_per_track: boolean; min_per_person: number; max_per_person: number };
const DEFAULTS: Options = { confirmed_only: true, min_quality: 0.4, min_face_px: 40, one_per_track: true, min_per_person: 5, max_per_person: 0 };

const PRESETS = [
  { key: 'all_assigned', label: 'All assigned' },
  { key: 'training_quality', label: 'Training quality' },
] as const;
type PresetOptions = Record<typeof PRESETS[number]['key'], Options>;
const FILTERS = [
  ['missing_landmarks', 'Missing facial landmarks'],
  ['unconfirmed', 'Unconfirmed faces'],
  ['low_quality', 'Below minimum quality'],
  ['small_face', 'Below minimum face size'],
  ['repeated_track', 'Repeated video appearances'],
  ['below_minimum', 'Too few faces per person'],
  ['above_maximum', 'Over the per-person limit'],
] as const;
type DatasetSummary = {
  total: number; unassigned: number; eligible: number; people: number; selected: number; selected_people: number;
  excluded: Record<typeof FILTERS[number][0], number>;
  blockers: { id: number; kind: string; status: string }[];
};
type DatasetStatus = {
  job: DatasetJob | null; local: boolean; default_destination: string;
  presets: PresetOptions; summary: DatasetSummary;
};

export function FaceDataset() {
  const [destination, setDestination] = useState('');
  const [options, setOptions] = useState<Options>(DEFAULTS);
  const requested = queryString(options);
  const query = useDebounced(requested, 350);
  const updatingOptions = requested !== query;
  const set = <K extends keyof Options>(key: K, value: Options[K]) => setOptions(current => ({ ...current, [key]: value }));
  const whole = (value: string, min: number, max: number) => Math.min(max, Math.max(min, Math.round(Number(value) || 0)));
  const [cancel, setCancel] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const resource = useResource<DatasetStatus>(`/face-dataset?${query}`);
  const [presets, setPresets] = useState<PresetOptions>();
  const receivedPresets = resource.data?.presets;
  useEffect(() => { if (receivedPresets) setPresets(receivedPresets); }, [receivedPresets]);
  const selectedPreset = PRESETS.find(({ key }) => presets &&
    Object.entries(presets[key]).every(([field, value]) => options[field as keyof Options] === value))?.key;
  const { jobs } = useApp();
  const action = useAction();
  const stored = resource.data?.job;
  const live = jobs.find(item => item.kind === 'face_dataset');
  // Live progress comes over the job stream; folder and queue facts come from the dataset API.
  const job: DatasetJob | undefined = live && (!stored || live.id >= stored.id)
    ? { ...live, folder_exists: stored?.id === live.id ? stored.folder_exists : true, waiting_for: stored?.id === live.id ? stored.waiting_for : undefined }
    : stored ?? undefined;
  const local = resource.data?.local ?? true;
  const fallback = resource.data?.default_destination ?? '';
  const missing = !!job && job.folder_exists === false;
  const summary = updatingOptions || resource.error ? undefined : resource.data?.summary;
  const updatingPreview = updatingOptions || resource.loading || resource.refreshing;
  const busyLabels = jobs.some(item => ['index', 'auto_identity', 'find_people'].includes(item.kind ?? 'index') && ['queued', 'running', 'paused'].includes(item.status)) || !!summary?.blockers.length;
  const active = !!job && ['queued', 'running', 'paused'].includes(job.status);
  const progress = job?.progress ?? {};
  const reload = resource.reload;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { if (!document.hidden) reload(); }, 4000);
    return () => clearInterval(timer);
  }, [active, reload]);
  const control = (operation: string) => action.run(async () => {
    await mutate(`/face-dataset/${job!.id}/${operation}`);
    resource.reload();
  }, undefined, false);
  const kept = summary && summary.eligible ? Math.round((summary.selected / summary.eligible) * 100) : 0;
  const status = (job?.status ?? '') as string;
  return <div className="ds-page">
    <div className="ds-stats" role="status" aria-label="Dataset size">
      <div className="ds-stat ds-stat-main">
        <span className="ds-stat-label">With your settings</span>
        <strong>{summary ? number(summary.selected) : '—'}</strong>
        <span className="ds-stat-sub">faces in {summary ? number(summary.selected_people) : '—'} person folders</span>
        {summary && <div className="ds-meter" aria-hidden="true"><span style={{ width: `${kept}%` }} /></div>}
      </div>
      <div className="ds-stat"><span className="ds-stat-label">Assigned faces</span><strong>{summary ? number(summary.eligible) : '—'}</strong></div>
      <div className="ds-stat"><span className="ds-stat-label">People</span><strong>{summary ? number(summary.people) : '—'}</strong></div>
      <div className="ds-stat"><span className="ds-stat-label">Unassigned, left out</span><strong>{summary ? number(summary.unassigned) : '—'}</strong></div>
    </div>

    {busyLabels && <div className="ds-callout" role="status">
      <Icon name="clock" size={18} />
      <div>
        <strong>Labels are still changing</strong>
        <p>Running now: {(summary?.blockers ?? []).map(b => `${KIND_LABEL[b.kind] ?? b.kind} (job ${b.id})`).join(', ') || 'a library scan'}. Waiting gives final labels; if you create it now, every face is checked again before it is saved and changed ones are skipped.</p>
      </div>
    </div>}

    <div className="ds-grid">
      <section className="ds-card" aria-labelledby="ds-faces">
        <header className="ds-card-head">
          <h2 id="ds-faces">Which faces</h2>
        </header>
        <div className="ds-presets" role="group" aria-label="Dataset preset">
          {PRESETS.map(({ key, label }) => (
            <Button key={key} type="button" className={`button small${selectedPreset === key ? ' primary' : ''}`}
              aria-pressed={selectedPreset === key} disabled={active || action.busy || !presets}
              onClick={() => { if (presets) setOptions(presets[key]); }}>{label}</Button>
          ))}
        </div>
        <p className="ds-hint">{selectedPreset === 'all_assigned'
          ? 'Includes unreviewed labels and repeated video faces.'
          : selectedPreset === 'training_quality'
            ? 'Uses confirmed faces with quality, size and samples-per-person limits.'
            : 'Adjust filters below to customize the selection.'}</p>
        <fieldset className="ds-options" disabled={active}>
          <legend className="sr-only">Which faces to include</legend>
          <label className="ds-switch">
            <span><strong>Only confirmed faces</strong><small>Faces you approved in Face review. Best labels for training.</small></span>
            <input type="checkbox" {...{ switch: "" }} role="switch" checked={options.confirmed_only} onChange={event => set('confirmed_only', event.target.checked)} />
          </label>
          <label className="ds-switch">
            <span><strong>One face per video appearance</strong><small>Skips near-identical frames of the same moment.</small></span>
            <input type="checkbox" {...{ switch: "" }} role="switch" checked={options.one_per_track} onChange={event => set('one_per_track', event.target.checked)} />
          </label>
          <label className="ds-range">
            <span><strong>Minimum face quality</strong><output>{Math.round(options.min_quality * 100)}%</output></span>
            <input type="range" min={0} max={1} step={0.05} value={options.min_quality} onChange={event => set('min_quality', Number(event.target.value))}
              style={{ '--ds-fill': `${options.min_quality * 100}%` } as CSSProperties} />
          </label>
          <div className="ds-numbers">
            <label className="ds-number"><span>Smallest face</span>
              <span className="ds-input"><input type="number" min={0} max={1000} step={10} value={options.min_face_px} onChange={event => set('min_face_px', whole(event.target.value, 0, 1000))} /><em>px</em></span>
            </label>
            <label className="ds-number"><span>Skip people with fewer than</span>
              <span className="ds-input"><input type="number" min={1} max={10000} value={options.min_per_person} onChange={event => set('min_per_person', whole(event.target.value, 1, 10000))} /><em>faces</em></span>
            </label>
            <label className="ds-number"><span>At most per person</span>
              <span className="ds-input"><input type="number" min={0} max={1000000} step={50} value={options.max_per_person} onChange={event => set('max_per_person', whole(event.target.value, 0, 1000000))} /><em>{options.max_per_person ? 'faces' : 'no limit'}</em></span>
            </label>
          </div>
        </fieldset>
      </section>

      <section className="ds-card ds-create" aria-labelledby="ds-save">
        <header className="ds-card-head"><h2 id="ds-save">Save to</h2></header>
        {local ? <>
          <div className="ds-destination">
            <Icon name="folder" size={20} />
            <input value={destination} onChange={event => setDestination(event.target.value)} aria-label="Dataset destination folder"
              placeholder={fallback || 'Choose a folder or paste its path'} disabled={active || action.busy} spellCheck={false} />
          </div>
          <p className="ds-hint">{destination ? 'A new dataset folder is made inside this one.' : 'Leave it empty to use the folder shown.'}</p>
          <ChooseFolderButton label="Choose folder…" disabled={active || action.busy} onChoose={folders => setDestination(folders[0]?.path ?? '')} />
        </> : <p className="ds-hint">From this device the dataset is saved on the Mac in <code>{fallback}</code>. Open Face Hunger on the Mac to choose another folder.</p>}
        <div className="ds-create-summary" role="status" aria-label="Dataset preview">
          <span><strong>{summary ? number(summary.selected) : '—'}</strong> estimated face crops</span>
          <span><strong>{summary ? number(summary.selected_people) : '—'}</strong> person folders</span>
          <span><strong>112 × 112</strong> JPEG</span>
        </div>
        {updatingPreview && <p className="ds-hint" role="status">Updating preview…</p>}
        {summary?.excluded && <div className="ds-breakdown">
          <h3>Faces left out</h3>
          <p className="ds-hint">Each assigned face is counted under the first filter that excludes it.</p>
          <dl>
            {FILTERS.map(([key, label]) => (
              <div key={key}><dt>{label}</dt><dd>{number(summary.excluded[key])}</dd></div>
            ))}
          </dl>
          {summary.selected > 0
            ? <p className="ds-hint">Some selected crops may be skipped if source files or landmarks fail validation during creation.</p>
            : <p className="ds-hint">No crops match. Try All assigned or adjust the filters.</p>}
        </div>}
        <Button className="button primary ds-create-button" disabled={active || action.busy || updatingPreview || !summary?.selected} onClick={() => void action.run(async () => {
          await mutate('/face-dataset', { destination: local ? destination : '', ...options, while_scanning: busyLabels });
          resource.reload();
        }, 'Dataset queued. Existing background work may finish first.', false)}>
          <Icon name="download" size={18} />{active ? 'Creating…' : busyLabels ? 'Create anyway' : 'Create face dataset'}
        </Button>
        <button type="button" className="ds-link" onClick={resource.reload}>Refresh counts</button>
      </section>
    </div>

    <ErrorNotice error={action.error || resource.error} retry={resource.error ? resource.reload : undefined} />

    {job && <section className="ds-card ds-job" aria-label="Face dataset job">
      <header className="ds-card-head">
        <h2>Latest dataset <span className="ds-job-id">#{job.id}</span></h2>
        <Badge tone={status === 'failed' ? 'red' : active ? 'teal' : ''}>{status}</Badge>
      </header>
      <div className="ds-progress"><progress value={job.processed} max={Math.max(1, job.total)} aria-label="Face dataset progress" />
        <span>{number(job.processed)} / {number(job.total)}</span></div>
      <div className="ds-job-counts">
        <span><strong>{number(Number(progress.written ?? 0))}</strong> saved</span>
        <span><strong>{number(Number(progress.skipped ?? 0))}</strong> skipped</span>
        <span><strong>{number(Number(progress.failed ?? 0))}</strong> failed</span>
      </div>
      {status === 'queued' && <p className="ds-hint" role="status">Waiting in line{job.waiting_for?.length ? ` behind ${job.waiting_for.map(w => `${KIND_LABEL[w.kind] ?? w.kind} (job ${w.id})`).join(', ')}` : ''}. It starts by itself.</p>}
      {status === 'running' && <div className="dataset-live" aria-live="polite">
        <p><strong>{String(progress.step ?? 'Starting')}</strong>{progress.current ? <> · <code>{String(progress.current)}</code></> : null}</p>
        <p className="ds-hint">{progress.rate_per_min ? `${number(Number(progress.rate_per_min))} faces a minute` : 'Measuring speed…'}{progress.eta_seconds != null ? ` · about ${duration(Number(progress.eta_seconds))} left` : ''}</p>
        {Array.isArray(progress.recent) && progress.recent.length > 0 && <div className="dataset-recent" aria-label="Latest saved faces">
          {(progress.recent as number[]).map(id => <img key={id} src={`/api/face-dataset/${job.id}/image/${id}`} alt={`Saved face ${id}`} width={56} height={56} />)}
        </div>}
      </div>}
      {typeof (progress.output_dir ?? job.payload?.root) === 'string' && <p className="ds-path"><Icon name="folder" size={16} /><span>{String(progress.output_dir ?? job.payload?.root)}</span></p>}
      {missing ? <p className="ds-hint ds-warn" role="status">This dataset's folder was moved or deleted, so it cannot be resumed or browsed. Create a new dataset above.</p>
        : <ErrorNotice error={job.error ?? undefined} />}
      <div className="ds-job-actions">
        {!missing && Number(progress.written ?? 0) > 0 && <Button className="button small primary" onClick={() => setBrowsing(true)}><Icon name="photo" size={16} />Browse faces</Button>}
        {active ? <>
          <Button className="button small" disabled={action.busy} onClick={() => void control(status === 'paused' ? 'resume' : 'pause')}>
            <Icon name={status === 'paused' ? 'play' : 'pause'} size={16} />{status === 'paused' ? 'Resume' : 'Pause'}</Button>
          <Button className="button small ghost" disabled={action.busy} onClick={() => setCancel(true)}>Cancel</Button>
        </> : !missing && (status !== 'completed' || Number(progress.failed ?? 0) > 0) && <Button className="button small" disabled={action.busy} onClick={() => void control('retry')}>Resume / retry</Button>}
      </div>
    </section>}

    <details className="ds-card ds-about">
      <summary><Icon name="info" size={18} />How the dataset is made</summary>
      <ul>
        <li>Every face is aligned on its eyes, nose and mouth and saved as a 112 × 112 JPEG, in one folder per person.</li>
        <li>Rejected, excluded and deleted faces are never included. Unassigned faces are left out because they have no person label.</li>
        <li>Faces with missing landmark data are left out of the snapshot. Validation problems found during creation are recorded in <code>manifest.csv</code>.</li>
        <li>Automatic labels can be wrong, and one person split into two people stays split. Review labels (or keep "Only confirmed faces" on) before training.</li>
        <li>Your photos and videos are never changed; everything is written to the folder you choose.</li>
      </ul>
    </details>

    {job && <DatasetBrowser jobId={job.id} open={browsing} busy={active} onClose={() => setBrowsing(false)} />}
    <ConfirmDialog open={cancel} onClose={() => setCancel(false)} title="Cancel dataset creation?" description="Already saved crops and the checkpoint stay in the chosen folder. You can resume this dataset later." label="Cancel dataset" danger={false} refresh={false} onConfirm={async () => { await mutate(`/face-dataset/${job!.id}/cancel`); resource.reload(); }} />
  </div>;
}

type DatasetPerson = { person_id: number; name: string | null; count: number; cover: number; folder: string };
type DatasetFace = { face_id: number; media_id: number; kind: string; stamp: number | null; quality: number | null; review_state: string };
const PAGE = 120;

/** The saved 112 x 112 crops, folder by folder, exactly as they are on disk. */
function DatasetBrowser({ jobId, open, busy, onClose }: { jobId: number; open: boolean; busy: boolean; onClose: () => void }) {
  const people = useResource<{ root: string; items: DatasetPerson[] }>(open ? `/face-dataset/${jobId}/people` : null);
  const [personId, setPersonId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState('');
  const [view, setView] = useState<'folders' | 'similar'>('folders');
  const [picked, setPicked] = useState<number[]>([]);
  const [merging, setMerging] = useState<number[] | null>(null);
  const [chosenFaces, setChosenFaces] = useState<number[]>([]);
  const [removing, setRemoving] = useState<{ faces: number[]; folders: number[] } | null>(null);
  const toggleFace = (id: number) => setChosenFaces(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  const similar = useResource<{ items: SimilarPair[] }>(open && view === 'similar' ? `/face-dataset/${jobId}/similar?limit=60` : null);
  const action = useAction();
  const reloadAll = () => { people.reload(); similar.reload(); faces.reload(); };
  const toggle = (id: number) => setPicked(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  const notSame = (pair: SimilarPair) => void action.run(async () => {
    await mutate('/cleanup/separate', { person_a: pair.a.person_id, person_b: pair.b.person_id });
    similar.reload();
  }, 'Marked as different people.', false);
  const items = people.data?.items ?? [];
  const current = items.find(item => item.person_id === personId) ?? items[0];
  const faces = useResource<{ total: number; items: DatasetFace[] }>(
    open && current ? `/face-dataset/${jobId}/faces?person_id=${current.person_id}&page=${page}&limit=${PAGE}` : null);
  useEffect(() => { setPage(1); setChosenFaces([]); }, [current?.person_id]);
  const pageIds = (faces.data?.items ?? []).map(face => face.face_id);
  // Keep the folder's size while the next page loads, so the page buttons stay put.
  const knownTotal = useRef(0);
  if (faces.data) knownTotal.current = faces.data.total;
  const shown = filter.trim()
    ? items.filter(item => `${item.folder} ${item.name ?? ''}`.toLowerCase().includes(filter.trim().toLowerCase()))
    : items;
  const total = items.reduce((sum, item) => sum + item.count, 0);
  return <Dialog open={open} onClose={onClose} title="Face dataset" className="dataset-browser">
    <div className="dialog-body">
      <ErrorNotice error={people.error} retry={people.reload} />
      {people.loading && !people.data && <Loading label="Opening dataset" />}
      {people.data && !items.length && <Empty icon="people" title="No saved faces yet" description="Crops appear here as soon as the dataset job saves them." />}
      {!!items.length && <div className="dataset-browser-layout">
        <aside className="dataset-people" aria-label="Person folders">
          <div className="segmented" role="group" aria-label="Show">
            <button type="button" aria-pressed={view === 'folders'} onClick={() => setView('folders')}>Folders</button>
            <button type="button" aria-pressed={view === 'similar'} onClick={() => setView('similar')}>Same person?</button>
          </div>
          <p className="small-text muted">{number(total)} faces in {number(items.length)} folders</p>
          {picked.length > 0 && <div className="dataset-pick-bar">
            <span>{number(picked.length)} selected</span>
            <Button className="button small primary" disabled={picked.length < 2 || busy} onClick={() => setMerging(picked)}>Merge folders</Button>
            <Button className="button small danger" disabled={busy} onClick={() => setRemoving({ faces: [], folders: picked })}>Delete {number(picked.length)} folder{picked.length === 1 ? '' : 's'}</Button>
            <Button className="button small ghost" onClick={() => setPicked([])}>Clear</Button>
          </div>}
          {view === 'folders' && shown.length > 0 && <Button className="button small ghost dataset-select-all"
            onClick={() => setPicked(current => [...new Set([...current, ...shown.map(item => item.person_id)])])}>
            Select all {filter.trim() ? 'found' : 'folders'} ({number(shown.length)})
          </Button>}
          <input type="search" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Find a folder" aria-label="Find a person folder" />
          <ul>
            {shown.map(item => <li key={item.person_id} className="dataset-folder-row">
              <input type="checkbox" checked={picked.includes(item.person_id)} onChange={() => toggle(item.person_id)}
                aria-label={`Select ${item.folder}`} />
              <button type="button" className={item.person_id === current?.person_id ? 'active' : ''} aria-pressed={item.person_id === current?.person_id}
                onClick={() => setPersonId(item.person_id)}>
                <img src={`/api/face-dataset/${jobId}/image/${item.cover}`} alt="" width={36} height={36} loading="lazy" />
                <span><strong>{item.name || `Person ${item.person_id}`}</strong><small>{item.folder}</small></span>
                <span className="dataset-count">{number(item.count)}</span>
              </button>
            </li>)}
          </ul>
        </aside>
        {view === 'similar' ? <section className="dataset-faces" aria-label="Folders that may be the same person">
          <header><strong>Folders that may be the same person</strong><span className="small-text muted">Most alike first. Check the faces before merging.</span></header>
          <ErrorNotice error={similar.error || action.error} retry={similar.error ? similar.reload : undefined} />
          {similar.loading && !similar.data && <Loading label="Comparing folders" />}
          {similar.data && !similar.data.items.length && <p className="muted">No look-alike folders left.</p>}
          <ul className="dataset-pairs">
            {(similar.data?.items ?? []).map(pair => <li key={`${pair.a.person_id}-${pair.b.person_id}`}>
              {[pair.a, pair.b].map(side => <button type="button" key={side.person_id} className="dataset-pair-side" onClick={() => { setView('folders'); setPersonId(side.person_id); }}
                title={`Open ${side.folder}`}>
                <img src={`/api/face-dataset/${jobId}/image/${items.find(x => x.person_id === side.person_id)?.cover ?? 0}`} alt="" width={56} height={56} loading="lazy" />
                <span><strong>{side.name || `Person ${side.person_id}`}</strong><small>{number(side.count)} faces</small></span>
              </button>)}
              <span className="dataset-sim">{Math.round(pair.similarity * 100)}% alike</span>
              <span className="dataset-pair-actions">
                <Button className="button small primary" disabled={busy || action.busy} onClick={() => setMerging([pair.a.person_id, pair.b.person_id])}>Merge</Button>
                <Button className="button small" disabled={action.busy} onClick={() => notSame(pair)}>Not the same</Button>
              </span>
            </li>)}
          </ul>
        </section> : <section className="dataset-faces" aria-label={current ? `Faces in ${current.folder}` : 'Faces'}>
          {current && <header>
            <strong>{current.name || `Person ${current.person_id}`}</strong><code>{current.folder}/</code>
            <span className="dataset-header-actions">
              <Button className="button small danger" disabled={busy} onClick={() => setRemoving({ faces: [], folders: [current.person_id] })}>Remove folder</Button>
            </span>
          </header>}
          <div className="dataset-face-bar" role="toolbar" aria-label="Selected faces">
            <span>{chosenFaces.length ? `${number(chosenFaces.length)} selected` : 'Click faces you do not want'}</span>
            <Button className="button small" onClick={() => setChosenFaces(current => [...new Set([...current, ...pageIds])])} disabled={!pageIds.length}>Select page</Button>
            {chosenFaces.length > 0 && <>
              <Button className="button small danger" disabled={busy} onClick={() => setRemoving({ faces: chosenFaces, folders: [] })}>Remove {number(chosenFaces.length)}</Button>
              <Button className="button small ghost" onClick={() => setChosenFaces([])}>Clear</Button>
            </>}
          </div>
          <ErrorNotice error={faces.error} retry={faces.reload} />
          {faces.loading && !faces.data ? <GallerySkeleton label="Loading faces" /> : !faces.data?.items.length && !faces.error ? (
            <Empty icon="people" title="No faces in this folder" description="Faces assigned to this folder will appear here." />
          ) : (
            <div className="dataset-grid">
              {(faces.data?.items ?? []).map(face => <button type="button" key={face.face_id} className="dataset-face"
                aria-pressed={chosenFaces.includes(face.face_id)} onClick={() => toggleFace(face.face_id)}
                title={`face_${String(face.face_id).padStart(9, '0')}.jpg · quality ${Math.round((face.quality ?? 0) * 100)}% · ${face.kind}`}>
                <img src={`/api/face-dataset/${jobId}/image/${face.face_id}`} alt={`Face ${face.face_id}`} width={112} height={112} loading="lazy" />
              </button>)}
            </div>
          )}
          <Pagination page={page} limit={PAGE} total={faces.data?.total ?? knownTotal.current} onPage={setPage} />
        </section>}
      </div>}
      {busy && <p className="small-text notice-warning">Folders can be merged once the dataset has finished.</p>}
      {removing && <RemoveFaces jobId={jobId} faces={removing.faces} folders={removing.folders.map(id => items.find(x => x.person_id === id)).filter((x): x is DatasetPerson => !!x)}
        onClose={() => setRemoving(null)}
        onDone={() => { setRemoving(null); setChosenFaces([]); if (removing.folders.length) { setPicked([]); setPersonId(null); } reloadAll(); }} />}
      {merging && <MergeFolders jobId={jobId} ids={merging} folders={items} onClose={() => setMerging(null)}
        onDone={(target) => { setMerging(null); setPicked([]); setPersonId(target); reloadAll(); }} />}
      {people.data?.root && <p className="small-text muted dataset-root">Folder on this Mac: <code>{people.data.root}</code></p>}
    </div>
  </Dialog>;
}

type SimilarSide = { person_id: number; name: string | null; count: number; folder: string };
type SimilarPair = { a: SimilarSide; b: SimilarSide; similarity: number };

/** Choose which folder keeps the faces; the others are moved into it. */
function MergeFolders({ jobId, ids, folders, onClose, onDone }: { jobId: number; ids: number[]; folders: DatasetPerson[];
  onClose: () => void; onDone: (target: number) => void }) {
  const chosen = ids.map(id => folders.find(f => f.person_id === id)).filter((f): f is DatasetPerson => !!f);
  // Keep a named person if there is one, otherwise the biggest folder.
  const best = [...chosen].sort((a, b) => Number(!!b.name) - Number(!!a.name) || b.count - a.count)[0];
  const [target, setTarget] = useState(best?.person_id ?? ids[0]);
  const [alsoPeople, setAlsoPeople] = useState(true);
  const action = useAction();
  const total = chosen.reduce((sum, f) => sum + f.count, 0);
  return <Dialog open onClose={onClose} title="Merge folders" busy={action.busy}>
    <div className="dialog-body">
      <p>Move all {number(total)} faces into one folder. Keep this one:</p>
      <fieldset className="dataset-merge-choice">
        <legend className="sr-only">Folder to keep</legend>
        {chosen.map(f => <label key={f.person_id} className="check-label">
          <input type="radio" name="merge-target" checked={target === f.person_id} onChange={() => setTarget(f.person_id)} />
          <img src={`/api/face-dataset/${jobId}/image/${f.cover}`} alt="" width={36} height={36} />
          <span><strong>{f.name || `Person ${f.person_id}`}</strong> · {number(f.count)} faces <code>{f.folder}</code></span>
        </label>)}
      </fieldset>
      <label className="check-label"><input type="checkbox" checked={alsoPeople} onChange={event => setAlsoPeople(event.target.checked)} />
        Also merge them under People (recommended, so the next dataset is already correct). This can be undone from People.</label>
      <ErrorNotice error={action.error} />
    </div>
    <div className="dialog-footer">
      <Button className="button" onClick={onClose} disabled={action.busy}>Cancel</Button>
      <Button className="button primary" disabled={action.busy} onClick={() => void action.run(async () => {
        const result = await mutate<{ moved: number; people_error: string | null }>(`/face-dataset/${jobId}/folders/merge`,
          { target_person_id: target, source_person_ids: ids.filter(id => id !== target), merge_people: alsoPeople });
        if (result.people_error) throw new Error(result.people_error);
        onDone(target);
      }, 'Folders merged.', false)}>Merge {number(chosen.length)} folders</Button>
    </div>
  </Dialog>;
}

/** Delete crops from the dataset. Originals are never touched; optionally tell Face review they are not this person. */
function RemoveFaces({ jobId, faces, folders, onClose, onDone }: { jobId: number; faces: number[]; folders: DatasetPerson[];
  onClose: () => void; onDone: () => void }) {
  const [reject, setReject] = useState(false);
  const action = useAction();
  const count = faces.length + folders.reduce((sum, f) => sum + f.count, 0);
  const names = folders.slice(0, 5).map(f => f.folder).join(', ') + (folders.length > 5 ? ` and ${number(folders.length - 5)} more` : '');
  const what = folders.length === 1 ? `the folder ${names}` : folders.length ? `${number(folders.length)} folders (${names})`
    : `${number(faces.length)} face${faces.length === 1 ? '' : 's'}`;
  return <Dialog open onClose={onClose} title="Remove from dataset" busy={action.busy}>
    <div className="dialog-body">
      <p>Delete {what} ({number(count)} crop{count === 1 ? '' : 's'}) from this dataset. Your original photos and videos stay as they are.</p>
      <label className="check-label"><input type="checkbox" checked={reject} onChange={event => setReject(event.target.checked)} />
        These are the wrong person: also mark them "not this person" in Face review, so they are left out of future datasets.</label>
      <p className="small-text muted">Leave this off for faces of the right person you only find blurry or unhelpful.</p>
      <ErrorNotice error={action.error} />
    </div>
    <div className="dialog-footer">
      <Button className="button" onClick={onClose} disabled={action.busy}>Cancel</Button>
      <Button className="button danger" disabled={action.busy} onClick={() => void action.run(async () => {
        const result = await mutate<{ removed: number; reject_error: string | null }>(`/face-dataset/${jobId}/faces/remove`,
          { face_ids: faces, person_ids: folders.map(f => f.person_id), reject_in_library: reject });
        if (result.reject_error) throw new Error(result.reject_error);
        onDone();
      }, 'Removed from the dataset.', false)}>Remove {number(count)}</Button>
    </div>
  </Dialog>;
}
