# Face Hunger (`local-face-search`)

**Private, on-device photo and video organizer, face recognition engine, and hybrid media search** — designed with a cohesive **Google Photos × Apple Liquid Glass** interface.

All face detection, recognition, clustering, OCR, visual similarity, and search run **locally on your computer** (with Apple Silicon CoreML acceleration and CPU fallback). No media leaves your machine unless you explicitly enable **Private LAN** HTTPS sharing with authorized devices.

- **Mac-first local privacy:** Runs on loopback (`127.0.0.1`) by default. Files stay in place while scanning.
- **Private LAN & Guest access:** Optional passphrase-protected LAN mode over HTTPS with read-only guest links.
- **Non-destructive by default:** Importing, scanning, and soft-deleting preserve original files on disk. Explicit disk moves (Organize / Person folders) include confirmation dialogs and undo/recovery manifests (`.face-hunger-recovery-*`). Always maintain an independent backup before modifying storage.

---

## Highlights & UI Architecture

- **Google Photos × Apple Liquid Glass Design System:**
  - Dual **Crystal Light** and **Obsidian Dark** themes plus automatic System theme tracking, with full WCAG contrast parity and `prefers-reduced-transparency` / `forced-colors` fallbacks.
  - Floating frosted pill top search bar (`⌘/Ctrl + K` Spotlight-style **Command Palette**), collapsible **Sidebar**, mobile floating **Bottom Navigation** + swipeable **Navigation Drawer**, and a floating pill **Selection Bar** (`Esc` to clear).
- **Immersive Media Viewer (`PhotoViewer`):**
  - Full-screen swipeable lightbox for photos and videos with gesture navigation, video moments/scrubbing, **Info / EXIF Drawer** (camera, date source, detected faces, location), **Subject Lift** portrait overlays & person shortcuts, non-destructive **Photo Edits**, and undoable delete confirmations.
- **Resilient Local AI Engine:**
  - RetinaFace (`retinaface_r50.onnx`) face detection + ArcFace/Glint (`glintr100.onnx` / `w600k_r50.onnx`) 512-D embeddings on **Apple CoreML** (`CoreMLExecutionProvider`) with automatic **CPU** fallback and detached-terminal (`Errno 5 / EIO`) stdio protection for background runs.
  - Optional **SigLIP 2** semantic text search, **DINOv2** visual duplicate clustering, Apple Vision OCR / person-outline extraction on macOS, and **APFS-friendly gradual restore** (content-hash matching avoids redundant AI rescans).

---

## What Is Inside This App (Pages & Features)

### Core Library
| View | Route | What it does |
|------|-------|--------------|
| **Photos** | `/#/photos` | Chronological, virtualized day-grouped photo/video timeline with interactive year scrubber, All / Photos / Videos / Recently added filter pills, and multi-select batch toolbar. |
| **Search** | `/#/search` | Hybrid natural-language + structured filters (people, excluded people, media kind, favorites, date ranges, saved searches, and smart query pills). |
| **People** | `/#/people` | Recognized people & face clusters; sort by faces/photos/videos/name, rename, merge, skip/resume identification, and filter *To identify* / *Skipped only* / *Everyone*. |
| **Person Profile** | `/#/people/:id` | Dedicated profile gallery, representative face selection, timeline, and relationship insights. |
| **Together / Connections / Clusters** | `/#/together`, `/#/connections`, `/#/clusters` | Co-appearance filtering, interactive force-directed relationship graph (**PeopleGraph**), and multi-tile visual cluster explorer. |
| **Albums & Collections** | `/#/albums`, `/#/albums/:id`, `/#/collections/:id` | Manual albums, AI prompt album generator, **Favorites**, and **Smart collections** (auto-updating saved searches with confirmation + Undo removal). |
| **Overview & Media Browser** | `/#/overview`, `/#/browse`, `/#/favorites`, `/#/no-faces`, `/#/deleted` | Library summary cards, mosaic/grid browser with aspect preservation, hide-people filters, soft-deleted vault with recovery/purge guards. |
| **Events & Places** | `/#/events`, `/#/map` | Auto-grouped trips & occasions (`Events`) and offline vector world/Bangladesh basemap (`PlacesMap`) with geotagged pin clustering. |

### Organize, Triage & Maintenance
| View | Route | What it does |
|------|-------|--------------|
| **Face Review** | `/#/review` | High-speed match triage workbench (`Y` Yes / `N` No / `D` Delete / `V` View shortcuts), assign to another person, and confidence tuning. |
| **Name People / Unknown / Check** | `/#/name-people`, `/#/unknown-people`, `/#/check-people` | Dedicated workflows to label unnamed clusters, inspect unknown faces, and audit uncertain matches. |
| **Duplicates & Cleanup** | `/#/duplicates`, `/#/cleanup` | Exact file-hash duplicates + DINOv2 near-duplicate groups and a 6-tab cleanup workspace (blurry, screenshots, converted originals, rejected faces, etc.). |
| **Storage Manager** | `/#/storage` | Google Photos-inspired storage breakdown across categories with direct review actions. |
| **Person Folders** | `/#/person-folders` | Organize originals on disk into per-person folders with sample collage previews, search/sort, and reversible **Undo folder moves** history. |
| **Face Dataset** | `/#/dataset` | Export curated `112 × 112` five-point ArcFace-aligned face crops and `manifest.csv` snapshots for downstream model evaluation/training. |

### Operations, Guest Access & Settings
| View | Route | What it does |
|------|-------|--------------|
| **Health & Activity** | `/#/health` | System liveness, database integrity, encrypted/verified library backup export & restore, and paginated full **Activity** audit log with one-click Undo. |
| **Settings** | `/#/settings` | Compact 5-section settings hub: libraries/indexing & SMB shares, matching/review thresholds & auto-tune, detection/video sampling, Private LAN/Guest access, and theme. |
| **Guest Mode** | `/#/viewer` (`ViewerLibrary`) | Passphrase/token-gated read-only gallery view for shared browsing on private LAN with owner-only mutations disabled. |

---

## Project Layout

```text
face-hunger/
├── backend/
│   ├── __main__.py           # Entry point (python -m backend)
│   ├── app.py                # FastAPI app factory & static SPA serving
│   ├── config.py             # Pydantic settings (LFS_* env vars)
│   ├── engine.py             # Local RetinaFace + ArcFace ONNX engine (CoreML/CPU)
│   ├── retinaface.py         # Fixed-shape CoreML-optimized RetinaFace detector
│   ├── worker.py             # Full-library indexing & content-hash move preservation
│   ├── clustering.py         # Incremental face clustering & identity scoring
│   ├── people_graph.py       # Co-appearance graph metrics
│   ├── match_learning.py     # Auto-tuning matching/review thresholds
│   ├── dino_duplicates.py    # Near-duplicate detection via DINOv2 embeddings
│   ├── db.py / migrations.py # SQLite WAL database & automatic backup migrations
│   ├── native/               # macOS Vision OCR & subject mask Swift/Obj-C helpers
│   ├── jobs/                 # Priority job queue, handlers & filesystem watcher
│   ├── ml/                   # ONNX runtimes (SigLIP 2, DINOv2, VLM helpers)
│   ├── ops/                  # Structured JSON logging, stdio resilience, backup/restore
│   ├── routers/              # Modular FastAPI routers (media, people, search, jobs, auth, ...)
│   ├── services/             # Business logic, presenters, packages, hybrid search, video
│   ├── vectors/              # Memory-mapped float32 embedding stores + USearch ANN index
│   └── video/                # Keyframe extraction & streaming conversion
├── frontend/
│   ├── src/
│   │   ├── App.tsx           # Shell navigation, Sidebar, BottomNav, CommandPalette & routes
│   │   ├── pages/            # Photos, Search, People, Albums, Cleanup, Storage, Health, Settings, ...
│   │   ├── components/       # PhotoViewer, MediaGrid, SelectionBar, LiquidGlass, Dialogs, ...
│   │   ├── hooks/            # Shared React & TanStack Query hooks
│   │   ├── lib/              # Graph layouts, scrollLock, searchChips, naming & timeline utils
│   │   ├── styles/           # Design tokens, base, components, responsive & Liquid Glass CSS layers
│   │   ├── virtual/          # Windowed virtual photo grid
│   │   └── i18n.ts           # UI string catalog & automated i18n coverage tests
│   ├── e2e/                  # Playwright multi-viewport Light/Dark UI & interaction tests
│   ├── public/               # App icons, offline artwork, manifest.webmanifest, service worker
│   └── package.json
├── scripts/
│   ├── fetch_models.py       # Explicit SHA-256 verified model downloader (SigLIP 2 / DINOv2)
│   ├── model_sources.json    # Pinned upstream model commits and checksums
│   ├── build_places_map.py   # Offline Natural Earth / regional map tile generator
│   └── release_manifest.py   # Release source integrity checker
├── tests/                    # Backend unit, migration, API contract & APFS regression tests
├── .github/workflows/        # CI verification workflow
├── pyproject.toml
├── requirements.lock
└── README.md
```

**Kept strictly local (excluded via `.gitignore`):**
- `data/`, `*.db`, `*.sqlite*`, embeddings, thumbnails, local model caches
- `models/`, `.insightface/`
- `.env`, `config.local.*`, TLS certificates (`*.pem`, `*.key`)
- `node_modules/`, `.venv/`, `frontend/dist/`, `.DS_Store`, `audit-reports/`

---

## Requirements

- **Python** 3.11 – 3.13
- **Node.js** 20.x, 22.x, or 24+ and `npm` (Node 22/24 LTS recommended for production builds)
- **macOS** (Apple Silicon CoreML supported) or **Linux** (install C/C++ build tools for InsightFace; on macOS: `xcode-select --install`)
- **FFmpeg & ffprobe** for optional video keyframe/conversion workflows

---

## Setup

### 1. Backend
```bash
# From project root
python3.13 -m venv .venv
source .venv/bin/activate
python -m pip install -c requirements.lock '.[dev]'
python -m pip check
```

> `requirements.lock` captures the tested macOS Apple Silicon / Python 3.13 environment. For Linux or another supported Python version, install `python -m pip install '.[dev]'`.

Optional FAISS acceleration:
```bash
pip install -e ".[faiss]"
```

### 2. Frontend
```bash
npm --prefix frontend ci
npm --prefix frontend run build
```

### 3. Face Recognition Models (Required for Face Indexing)
Place your RetinaFace detector (`retinaface_r50.onnx`) and compatible InsightFace recognition ONNX (`w600k_r50.onnx` by default, or `glintr100.onnx` with `LFS_FACE_RECOGNIZER=glintr100.onnx`) inside `models/buffalo_l/`:
- Keep the same recognition model for an existing library index (512-D embeddings from different models cannot be mixed).
- The UI starts even without models present; face indexing loads them automatically when scanning.

### 4. Optional Semantic & Duplicate Models (SigLIP 2 + DINOv2)
```bash
python scripts/fetch_models.py
```
Downloads verified models into `./models` using the pinned SHA-256 digests in `scripts/model_sources.json`.

---

## Running the App

### Local Loopback (Recommended Default)
```bash
source .venv/bin/activate
python -m backend
```
Open `http://127.0.0.1:8765` in your browser.

### Private LAN over HTTPS
Set a network passphrase inside **Settings** first, then start with TLS configured:
```bash
LFS_HOST=0.0.0.0 \
LFS_TLS_CERTFILE=path/to/server-cert.pem \
LFS_TLS_KEYFILE=path/to/server-key.pem \
python -m backend
```

### After Editing Frontend Code
```bash
cd frontend && npm run build
```

---

## Verification & Checks

### Frontend
```bash
cd frontend
npx tsc -b          # TypeScript strict check
npx vitest run      # Unit & UI regression tests
npx vite build      # Production build (dist/, no source maps)
npx playwright test # Live multi-viewport E2E UI audit (requires running backend/preview)
```

### Backend & Release Integrity
```bash
python -m ruff check backend scripts tests
python -m pytest    # or: python -m unittest discover tests
python scripts/release_manifest.py --check-index
```

> Opt-in migration verification against a real backup: `FH_PHASE_A_BACKUP=/path/to/backup/index.sqlite`

---

## Operations

- **Health & Integrity:** `GET /api/health`, `GET /api/health/library`, or open `#/health` in the UI.
- **Backups & Restore:** Export/import via `#/health`, `POST /api/backup/export`, or `python -m backend.ops.backup export`. Restores are verified, staged, and applied on restart while moving previous state safely to `data/backups/pre-restore-*`.
- **Offline Face-Vector Compaction:** Stop all Face Hunger processes cleanly, then run `python -m backend.ops.backup compact-faces`.
- **Logs:** Structured JSON lines with `request_id` (`LFS_LOG_FORMAT=text` for terminal output). Both `sys.stdout` and `sys.stderr` use resilient wrappers so background/detached runs never fail on closed PTYs (`EIO`/`EPIPE`).

---

## Recommended Thresholds (Starting Point)

| Setting | Suggested | Notes |
|---------|-----------|--------|
| Matching threshold | **0.48 – 0.52** | Lower merges more aggressively; higher is stricter |
| Review threshold | **~0.62** | Confident matches above this; uncertain ones queue in Review |
| Avoid | **0.30** matching | Floods Review with false positives |

Use **Auto-tune from reviews** after accumulating Yes/No review decisions.

---

## Adding Photos from a Windows PC or NAS (SMB)

Face Hunger only **reads** from network shares; thumbnails, faces, search indexes, and edits stay on the host Mac. When the share is unreachable, previously indexed items remain searchable and the library shows *Offline* until reconnected.

### On Windows
1. Create a dedicated read-only local user (e.g., `photos`).
2. Right-click the photo folder → **Properties → Sharing → Advanced Sharing** → enable **Share this folder** and note the **Share name**.
3. Under **Permissions**, remove `Everyone` and grant `photos` **Read** access only.
4. Under the **Security** tab, confirm `photos` has **Read & execute**.
5. Enable **File and printer sharing** for Private networks.

### On the Host Mac
1. Open **Settings → Libraries → Add library**.
2. Choose **Connect to network share** (or pick an already Finder-mounted `smb://` volume), enter host/IP, share name, username, and password.
3. Select folders and start a scan. Network libraries periodically check for updates and automatically relink moved mount names via file-identity sampling without rescanning existing media.

| Symptom | What to check |
| --- | --- |
| Username or password rejected | Verify account password and share permissions (try `PC-NAME\photos`). |
| Computer could not be reached | Confirm same network, PC awake, or try IP address. |
| Connection refused | Enable File & Printer Sharing and allow it in Windows Firewall. |
| Share not found | Use the exact **Share name**, not the local Windows folder path. |
| Access denied | Grant Read permissions on both **Sharing** and **Security** tabs. |
| Protocol mismatch | Enable SMB2 or newer (disable SMB1-only). |
| Folders cannot be listed on Mac | Grant **Files and Folders / Network Volumes** permission to Terminal/Python in macOS Privacy & Security. |

---

## Training Face Dataset Export (`112 × 112`)

Open **Face dataset** (`#/dataset`), choose a preset (`Training quality` default or `All assigned`), inspect excluded/eligible counts, choose an external output folder (outside indexed libraries), and click **Create face dataset**:
- Outputs `face-dataset-<id>/person_<id>/face_<id>.jpg`, `manifest.csv`, and resume checkpoint `.face-hunger.sqlite`.
- Uses the same five-point ArcFace `112 × 112` similarity transform from upright originals or video frame timestamps—never upscaling thumbnails and never modifying source files.

---

## License

Personal / private use. Add an explicit open-source license file if publishing publicly.
