import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const worker = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");

function workerFixture(version: string, cachesByName: Map<string, Map<string, string>>) {
  const listeners = new Map<string, (event: unknown) => void>();
  const name = `face-hunger-shell-${version}`;
  const assets = [`/assets/${version}.js`];
  const network = vi.fn(async () => { throw new Error("Offline"); });
  const claim = vi.fn();
  const skipWaiting = vi.fn();
  runInNewContext(worker, {
    URL,
    self: {
      FACE_HUNGER_SHELL: {id: version, assets},
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      location: {origin: "https://localhost"},
      clients: {claim},
      skipWaiting,
    },
    importScripts: vi.fn(),
    caches: {
      keys: async () => [...cachesByName.keys()],
      delete: async (key: string) => cachesByName.delete(key),
      open: async (key: string) => {
        const cache = cachesByName.get(key) ?? new Map<string, string>();
        cachesByName.set(key, cache);
        return {
          addAll: async (keys: string[]) => { keys.forEach(path => cache.set(path, `${version}:${path}`)); },
          match: async (request: string, options?: {ignoreVary: boolean}) =>
            request === "/" || options?.ignoreVary ? cache.get(request) : undefined,
        };
      },
    },
    fetch: network,
  });
  const lifecycle = (type: string) => new Promise<void>((resolve, reject) => {
    listeners.get(type)?.({waitUntil: (work: Promise<void>) => work.then(resolve, reject)});
  });
  const fetchThrough = async (path: string, mode: string) => {
    let response: Promise<string> | undefined;
    listeners.get("fetch")?.({
      request: {method: "GET", mode, url: `https://localhost${path}`},
      respondWith: (value: Promise<string>) => { response = value; },
    });
    return response;
  };
  return {lifecycle, fetchThrough, name, claim, network, skipWaiting};
}

it("serves the new shell on reload and keeps previous assets for existing tabs", async () => {
  const caches = new Map<string, Map<string, string>>([["another-app", new Map()]]);
  const retired = workerFixture("retired", caches);
  await retired.lifecycle("install");
  await retired.lifecycle("activate");
  const old = workerFixture("old", caches);
  await old.lifecycle("install");
  await old.lifecycle("activate");
  const next = workerFixture("next", caches);
  await next.lifecycle("install");
  expect(next.skipWaiting).toHaveBeenCalledOnce();
  expect(await old.fetchThrough("/", "navigate")).toBe("old:/");
  expect(await old.fetchThrough("/assets/old.js", "cors")).toBe("old:/assets/old.js");
  expect(caches.has(old.name)).toBe(true);
  await next.lifecycle("activate");
  expect([...caches.keys()]).toEqual(["another-app", old.name, next.name]);
  expect(await next.fetchThrough("/", "navigate")).toBe("next:/");
  expect(await next.fetchThrough("/assets/next.js", "cors")).toBe("next:/assets/next.js");
  expect(await next.fetchThrough("/assets/old.js", "cors")).toBe("old:/assets/old.js");
  expect(await next.fetchThrough("/api/media", "cors")).toBeUndefined();
  expect(next.network).not.toHaveBeenCalled();
  expect(next.claim).toHaveBeenCalledOnce();
});
