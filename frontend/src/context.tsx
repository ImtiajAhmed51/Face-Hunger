import { Button } from "@/components/primitives/button";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { request } from "./api";
import { refreshData, useMounted } from "./hooks";
import type { Job, Settings, Theme } from "./types";
import { UndoStack } from "./undo";

interface Notice {
  id: number;
  text: string;
  error: boolean;
  undoId?: number;
  /** An undo is running for this notice (large undos can take a few seconds). */
  busy?: boolean;
}
interface AppState {
  job: Job | null;
  /** Every active or recent job (queue + legacy scans), live via SSE. */
  jobs: Job[];
  jobError: string;
  theme: Theme;
  setTheme: (value: Theme) => void;
  notify: (text: string, error?: boolean) => void;
  /** Record an undoable action; shows a toast with Undo, and Ctrl/Cmd+Z runs the latest. */
  pushUndo: (label: string, undo: () => Promise<unknown> | unknown, options?: { silent?: boolean }) => void;
  undoLast: () => Promise<void>;
  canUndo: boolean;
}

const themeStorageKey = "lfs-theme";

export function savedTheme(): Theme {
  try {
    const value = localStorage.getItem(themeStorageKey);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}
export function applyDocumentTheme(theme: Theme, prefersDark: boolean) {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.content = theme === "system" ? "light dark" : theme;
  document.documentElement.dataset.theme = theme === "system" ? (prefersDark ? "dark" : "light") : theme;
}
const AppContext = createContext<AppState | null>(null);
const NotifyContext = createContext<AppState['notify'] | null>(null);
export function AppProvider({ children, readOnly = false }: { children: ReactNode; readOnly?: boolean }) {
  const [job, setJob] = useState<Job | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [jobError, setJobError] = useState("");
  const [theme, updateTheme] = useState(savedTheme);
  const [undoStack] = useState(() => new UndoStack());
  const [notices, setNotices] = useState<Notice[]>([]);
  const noticesRef = useRef(notices);
  noticesRef.current = notices;
  const noticeId = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  // An undo notice already says the action worked: a success message right after it would be a
  // second toast for the same thing. Errors always show.
  const lastUndoAt = useRef(0);
  const notify = useCallback((text: string, error = false) => {
    if (!error && Date.now() - lastUndoAt.current < 2000) return;
    const id = ++noticeId.current;
    // The same message twice is one notice, not a growing stack.
    setNotices(current => [...current.filter(item => item.text !== text).slice(-3), { id, text, error }]);
    if (!error) {
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        setNotices(current => current.filter(item => item.id !== id));
      }, 6000);
      timers.current.add(timer);
    }
  }, []);
  useEffect(() => () => { timers.current.forEach(clearTimeout); timers.current.clear(); }, []);
  useEffect(() => undoStack.subscribe(() => setCanUndo(undoStack.size > 0)), [undoStack]);
  const pushUndo = useCallback((label: string, undo: () => Promise<unknown> | unknown, options?: { silent?: boolean }) => {
    const entry = undoStack.push(label, undo);
    if (options?.silent) return;
    lastUndoAt.current = Date.now();
    const id = ++noticeId.current;
    setNotices(current => [...current.slice(-3), { id, text: label, error: false, undoId: entry.id }]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      // An undo still running keeps its notice; it is replaced by "Undone" when it finishes.
      setNotices(current => current.filter(item => item.id !== id || item.busy));
    }, 10000);
    timers.current.add(timer);
  }, [undoStack]);
  const runUndo = useCallback(async (undoId?: number) => {
    // Show at once that the undo is running (the button goes, so it cannot be pressed twice).
    // ⌘Z (no id) undoes the latest entry: that entry's notice, if it is still on screen.
    const target = undoId ?? undoStack.peek()?.id;
    const notice = target === undefined ? undefined : noticesRef.current.find(item => item.undoId === target);
    if (notice) setNotices(current => current.map(item => item.id === notice.id
      ? { ...item, text: `Undoing: ${item.text}…`, undoId: undefined, busy: true } : item));
    try {
      const label = await undoStack.undo(undoId);
      if (notice) setNotices(current => current.filter(item => item.id !== notice.id));
      if (label) {
        lastUndoAt.current = 0;   // this confirmation must show
        notify(`Undone: ${label}`);
      }
    } catch (error) {
      if (notice) setNotices(current => current.filter(item => item.id !== notice.id));
      notify(error instanceof Error ? error.message : String(error), true);
    } finally {
      refreshData();
    }
  }, [notify, undoStack]);
  const undoLast = useCallback(() => runUndo(), [runUndo]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "z" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.target instanceof HTMLElement && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
      if (!undoStack.size) return;
      event.preventDefault();
      void runUndo();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [runUndo, undoStack]);
  const setTheme = useCallback((value: Theme) => {
    updateTheme(value);
    try {
      if (value === "system") localStorage.removeItem(themeStorageKey);
      else localStorage.setItem(themeStorageKey, value);
    } catch {
      /* Storage is optional. */
    }
  }, []);
  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    void request<Settings>("/settings?storage=false", { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) { setTheme(data.theme); } })
      .catch(() => {});
    return () => controller.abort();
  }, [readOnly, setTheme]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === themeStorageKey || event.key === null) updateTheme(savedTheme());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const root = document.documentElement;
    let timer = 0;
    const apply = () => {
      const next = theme === "system" ? (media.matches ? "dark" : "light") : theme;
      // Cross-fade a live switch; the first paint just takes the theme.
      if (root.dataset.theme && root.dataset.theme !== next) {
        root.classList.add("theme-switching");
        window.clearTimeout(timer);
        timer = window.setTimeout(() => root.classList.remove("theme-switching"), 320);
      }
      applyDocumentTheme(theme, media.matches);
    };
    apply();
    media.addEventListener("change", apply);
    return () => {
      media.removeEventListener("change", apply);
      window.clearTimeout(timer);
      root.classList.remove("theme-switching");
    };
  }, [theme]);
  useEffect(() => {
    if (readOnly) return;
    // Live job progress over SSE; falls back to polling where EventSource is unavailable.
    const known = new Map<number, Job>();
    const lastStatus = new Map<number, string>();
    const lastProgress = new Map<number, number | undefined>();
    const LIVE_REFRESH_MS = 15_000;
    let lastLiveRefresh = 0;
    let receivedSnapshot = false;
    const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted", "offline"]);
    const publish = () => {
      const all = [...known.values()].sort((a, b) => b.id - a.id);
      setJobs(all);
      const latestIndex = all.find(item => (item.kind ?? "index") === "index") ?? null;
      // New files found while the app runs are scanned by "ingest" jobs: show those while they work
      // (unless a full scan is running), so a file added to the library is visibly being scanned.
      const isActive = (item: Job) => ["queued", "running", "paused"].includes(item.status);
      const activeIngest = all.find(item => item.kind === "ingest" && isActive(item)) ?? null;
      const shownJob = latestIndex && isActive(latestIndex) ? latestIndex : activeIngest ?? latestIndex;
      setJob(current => JSON.stringify(current) === JSON.stringify(shownJob) ? current : shownJob);
      // New data appears when a job finishes: refresh every visible query once.
      const finished = receivedSnapshot && all.some(item => FINISHED.has(item.status) &&
        (!lastStatus.has(item.id) || !FINISHED.has(lastStatus.get(item.id)!)));
      // A long scan (hours) must not leave People/Clusters frozen until it ends: while a job
      // makes progress, refresh visible queries at most every LIVE_REFRESH_MS.
      const progressed = receivedSnapshot && all.some(item => item.status === "running" &&
        lastProgress.has(item.id) && lastProgress.get(item.id) !== item.processed);
      all.forEach(item => lastProgress.set(item.id, item.processed));
      receivedSnapshot = true;
      all.forEach(item => lastStatus.set(item.id, item.status));
      if (finished) {
        lastLiveRefresh = Date.now();
        refreshData();
      } else if (progressed && Date.now() - lastLiveRefresh >= LIVE_REFRESH_MS) {
        lastLiveRefresh = Date.now();
        refreshData();
      }
    };
    if (typeof EventSource !== "undefined") {
      const source = new EventSource("/api/jobs/events");
      let frame = 0;
      source.addEventListener("job", (event) => {
        const next = JSON.parse((event as MessageEvent).data) as Job;
        known.set(next.id, next);
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(publish);
        setJobError("");
      });
      source.onerror = () => setJobError(source.readyState === EventSource.CLOSED ? "Lost connection to the local server." : "");
      // Close before the page unloads: an open stream cut by navigation logs a network error.
      const close = () => source.close();
      window.addEventListener("pagehide", close);
      window.addEventListener("beforeunload", close);
      return () => {
        cancelAnimationFrame(frame);
        window.removeEventListener("pagehide", close);
        window.removeEventListener("beforeunload", close);
        source.close();
      };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (controller.signal.aborted) return;
      try {
        const next = await request<Job | null>("/index/status", { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (next) known.set(next.id, next);
        publish();
        setJobError("");
      } catch (error) {
        if (controller.signal.aborted) return;
        setJobError(error instanceof Error ? error.message : String(error));
      }
      timer = setTimeout(poll, 4000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [readOnly]);
  const toastRef = useRef<HTMLDivElement | null>(null);
  const setToastEl = useCallback((el: HTMLDivElement | null) => {
    toastRef.current = el;
    // React 19 coerces JSX popover="manual" to popover="" (auto); set the attribute imperatively
    // and omit it from JSX so re-renders never overwrite it back to "".
    if (el && el.getAttribute("popover") !== "manual") {
      el.setAttribute("popover", "manual");
    }
  }, []);
  useEffect(() => {
    const el = toastRef.current;
    if (!el || !el.isConnected) return;
    if (el.getAttribute("popover") !== "manual") {
      el.setAttribute("popover", "manual");
    }
    if (typeof el.showPopover !== "function" || typeof el.hidePopover !== "function") return;
    try {
      if (notices.length > 0) {
        if (!el.matches(":popover-open")) el.showPopover();
      } else if (el.matches(":popover-open")) {
        el.hidePopover();
      }
    } catch {
      // Fallback gracefully when Popover API is unavailable (e.g., jsdom or older engines).
    }
  }, [notices.length]);
  const value = useMemo(() => ({ job, jobs, jobError, theme, setTheme, notify, pushUndo, undoLast, canUndo }),
    [job, jobs, jobError, theme, setTheme, notify, pushUndo, undoLast, canUndo]);
  return (
    <AppContext.Provider value={value}>
      <NotifyContext.Provider value={notify}>{children}</NotifyContext.Provider>
      <div ref={setToastEl} className="toast-stack" role="region" aria-label="Notifications">
        {notices.map((item) => (
          <div
            className={`toast ${item.error ? "toast-error" : ""}${item.busy ? " toast-busy" : ""}`}
            key={item.id}
            role={item.error ? "alert" : "status"}
          >
            <span>{item.text}</span>
            {item.undoId !== undefined && (
              <Button className="button ghost small" onClick={() => void runUndo(item.undoId)}>
                Undo
              </Button>
            )}
            <Button
              className="icon-button"
              onClick={() =>
                setNotices((current) => current.filter((n) => n.id !== item.id))
              }
              aria-label="Dismiss notification"
            >
              &times;
            </Button>
          </div>
        ))}
      </div>
    </AppContext.Provider>
  );
}
export function useApp() {
  const value = useContext(AppContext);
  if (!value) throw new Error("AppProvider is missing.");
  return value;
}
export function useAction() {
  const notify = useContext(NotifyContext);
  if (!notify) throw new Error('AppProvider is missing.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const mounted = useMounted();
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const run = useRef(
    async (
      action: () => Promise<unknown>,
      success?: string,
      refresh = true,
    ): Promise<boolean> => {
      if (lock.current) return false;
      lock.current = true;
      setBusy(true);
      setError("");
      try {
        await action();
        if (success) notifyRef.current(success);
        return true;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (mounted.current) setError(message);
        notifyRef.current(message, true);
        return false;
      } finally {
        lock.current = false;
        if (mounted.current) setBusy(false);
        if (refresh) refreshData();
      }
    },
  );
  const clearError = useCallback(() => setError(""), []);
  return { busy, error, clearError, run: run.current };
}
