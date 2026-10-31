import { QueryClient } from '@tanstack/react-query';
import { request } from './api';

/** One cache for the whole app. Short-lived navigation cache; mutations and indexing refresh it explicitly. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export const apiKey = (path: string) => ['api', path] as const;

export function fetchApi<T>(path: string, signal?: AbortSignal): Promise<T> {
  return request<T>(path, { signal });
}
