import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey, queryClient, saveSettings } from "./queryClient";
import type { Settings } from "./types";

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("shared settings saves", () => {
  it("keeps the previous appearance when a write fails and updates the shared cache on retry", async () => {
    const key = apiKey("/settings");
    queryClient.setQueryData(key, { theme: "system" });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ detail: "Fixture unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ theme: "dark" })));
    await expect(saveSettings({ theme: "dark" })).rejects.toThrow("Fixture unavailable");
    expect(queryClient.getQueryData<Settings>(key)?.theme).toBe("system");
    expect((await saveSettings({ theme: "dark" })).theme).toBe("dark");
    expect(queryClient.getQueryData<Settings>(key)?.theme).toBe("dark");
  });

  it("serializes saves from both appearance controls", async () => {
    let finishFirst!: (value: Response) => void;
    const first = new Promise<Response>(resolve => { finishFirst = resolve; });
    const fetchMock = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(Response.json({ theme: "light" }));
    vi.stubGlobal("fetch", fetchMock);
    const dark = saveSettings({ theme: "dark" });
    const light = saveSettings({ theme: "light" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    finishFirst(Response.json({ theme: "dark" }));
    expect((await dark).theme).toBe("dark");
    expect((await light).theme).toBe("light");
    expect(queryClient.getQueryData<Settings>(apiKey("/settings"))?.theme).toBe("light");
  });
});
