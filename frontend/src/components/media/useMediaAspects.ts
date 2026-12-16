import { useResource } from "../../hooks";

/**
 * Width/height ratios of every item of a ``/media?…`` list, in the same order as its pages, so
 * ``SharedMediaGrid`` can lay out justified rows before the items load. ``null`` while loading or for
 * lists that are not plain ``/media`` queries (the grid then falls back to squares).
 */
export function useMediaAspects(listPath: string | null) {
  const path = listPath && listPath.startsWith("/media?") ? `${listPath}&aspects=1` : null;
  const result = useResource<{ aspects: number[]; total: number }>(path);
  return { aspects: result.data?.aspects ?? null, loading: result.loading };
}
