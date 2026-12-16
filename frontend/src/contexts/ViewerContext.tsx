import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigationType } from "react-router-dom";
import { onPipReturnRequest } from "../lib/pipSession";
import { PhotoViewer } from "../components/PhotoViewer";

/** Anything with an id: a Media row, or just ``{ id }``. */
interface Item { id: number; width?: number | null; height?: number | null; kind?: "photo" | "video" }

/**
 * Any ordered list the viewer can step through. ``useWindowedPages`` results satisfy it directly
 * (lists of 100k+ items, loaded page by page); ``listSource`` wraps an array of items or ids.
 */
export interface ViewerSource {
  count: number;
  getItem?: (index: number) => Item | undefined;
  getItemAt: (index: number) => Promise<Item | undefined>;
}

export function listSource(items: readonly (Item | number)[]): ViewerSource {
  const at = (index: number) => {
    const item = items[index];
    return item === undefined ? undefined : typeof item === "number" ? { id: item } : item;
  };
  return { count: items.length, getItem: at, getItemAt: async (index) => at(index) };
}

interface Open { source: ViewerSource; index: number; id: number; timestamp: number | null; paused: boolean; faceId: number | null }

/** ``timestamp``: videos start there. ``paused``: and stay still on that frame (reviewing a face). */
type OpenOptions = { timestamp?: number | null; paused?: boolean; faceId?: number };

interface ViewerApi {
  /** Open the viewer at ``index`` of ``source`` (``id`` skips a lookup when known). */
  open: (source: ViewerSource, index: number, id?: number, options?: OpenOptions) => Promise<void>;
  /** Open ``id`` within a list of ids (or alone); videos can start at ``timestamp`` seconds. */
  openIds: (ids: readonly number[] | null | undefined, id: number, options?: OpenOptions) => void;
  close: () => void;
  /** The item currently shown, if any. */
  current: { id: number; index: number } | null;
}

const ViewerContext = createContext<ViewerApi | null>(null);

/** One full-screen viewer for the whole app: pages hand it a list and an index. */
export function ViewerProvider({ children, readOnly = false }: { children: ReactNode; readOnly?: boolean }) {
  const [state, setState] = useState<Open | null>(null);
  const location = useLocation();
  const navigation = useNavigationType();
  // Keep the virtual collection as well as the current item for Back/Forward.
  const returns = useRef(new Map<string, Open>());
  const lastOpenRef = useRef<Open | null>(null);
  useEffect(() => {
    if (state) lastOpenRef.current = state;
  }, [state]);
  useEffect(() => onPipReturnRequest(meta => {
    setState(current => {
      if (current && current.id === meta.mediaId) return current;
      const prev = lastOpenRef.current;
      if (prev && prev.id === meta.mediaId) {
        return { ...prev, timestamp: null, paused: false, faceId: null };
      }
      return {
        source: listSource([{ id: meta.mediaId, kind: "video" }]),
        index: 0,
        id: meta.mediaId,
        timestamp: null,
        paused: false,
        faceId: null,
      };
    });
  }), []);
  useLayoutEffect(() => {
    setState(navigation === "POP" ? returns.current.get(location.key) ?? null : null);
  }, [location.key, navigation]);

  function leaveForProfile(faceId: number | null, timestamp: number | null, paused: boolean) {
    if (state) returns.current.set(location.key, { ...state, faceId, timestamp, paused });
    setState(null);
  }


  const open = useCallback(async (source: ViewerSource, index: number, id?: number, options?: OpenOptions) => {
    const known = id ?? (source.getItem?.(index) ?? await source.getItemAt(index))?.id;
    if (known === undefined) return;
    setState({ source, index, id: known, timestamp: options?.timestamp ?? null, paused: !!options?.paused, faceId: options?.faceId ?? null });
  }, []);
  const openIds = useCallback((ids: readonly number[] | null | undefined, id: number, options?: OpenOptions) => {
    const list = ids && ids.includes(id) ? ids : [id];
    void open(listSource(list), list.indexOf(id), id, options);
  }, [open]);
  const close = useCallback(() => {
    returns.current.delete(location.key);
    setState(null);
  }, [location.key]);
  const step = useCallback(async (delta: number) => {
    if (!state) return false;
    const next = state.index + delta;
    if (next < 0 || next >= state.source.count) return false;
    const item = state.source.getItem?.(next) ?? await state.source.getItemAt(next);
    if (!item) return false;
    setState(current => current && current.source === state.source
      ? { ...current, index: next, id: item.id, timestamp: null, paused: false, faceId: null } : current);
    return true;
  }, [state]);

  const api = useMemo<ViewerApi>(() => ({
    open, openIds, close, current: state ? { id: state.id, index: state.index } : null,
  }), [open, openIds, close, state]);

  const neighbors = state
    ? [
        state.source.getItem?.(state.index - 1),
        state.source.getItem?.(state.index + 1),
        state.source.getItem?.(state.index + 2),
      ].filter((item): item is Item => item !== undefined)
    : [];

  return (
    <ViewerContext.Provider value={api}>
      {children}
      {state && (
        <PhotoViewer id={state.id} index={state.index} total={state.source.count} neighbors={neighbors} readOnly={readOnly}
          previewHint={state.source.getItem?.(state.index)}
          initialInfo={returns.current.has(location.key)} onProfile={leaveForProfile}
          timestamp={state.timestamp} paused={state.paused} initialFaceId={state.faceId} onStep={step} onClose={close} />
      )}
    </ViewerContext.Provider>
  );
}

export function useViewer(): ViewerApi {
  const api = useContext(ViewerContext);
  if (!api) throw new Error("ViewerProvider is missing.");
  return api;
}
