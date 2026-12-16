import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getParkedPip,
  isVideoInPip,
  onPipReturnRequest,
  parkPipVideo,
  reclaimParkedPip,
  stopParkedPip,
} from "./pipSession";

class FakeElement {
  id = "";
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<() => void>>();
  style = { cssText: "" };
  tagName: string;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  appendChild(child: FakeElement) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  moveBefore(child: FakeElement) {
    this.appendChild(child);
  }

  contains(target: FakeElement) {
    return this.children.includes(target);
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(node => node !== this);
    this.parentNode = null;
  }

  addEventListener(type: string, fn: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: { type: string }) {
    for (const fn of this.listeners.get(event.type) ?? []) fn();
    return true;
  }
}

class FakeVideo extends FakeElement {
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent({ type: "pause" });
  });
  load = vi.fn();
  paused = false;
  ended = false;
  currentTime = 12;
  duration = 60;

  constructor(id: number) {
    super("video");
    this.setAttribute("src", `/api/media/${id}/file?v=0`);
  }
}

describe("pipSession lifecycle", () => {
  let body: FakeElement;
  let activePip: FakeElement | null = null;
  let exitPipMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    body = new FakeElement("body");
    activePip = null;
    exitPipMock = vi.fn(async () => {
      activePip = null;
    });
    const fakeDocument = {
      body,
      createElement: (tag: string) => new FakeElement(tag),
      getElementById: (id: string) => body.children.find(c => c.id === id) ?? null,
      get pictureInPictureElement() {
        return activePip;
      },
      exitPictureInPicture: exitPipMock,
    };
    vi.stubGlobal("document", fakeDocument);
  });

  afterEach(async () => {
    await stopParkedPip();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("parks a PiP video in #fh-pip-park and keeps it connected without pausing", () => {
    const video = new FakeVideo(10);
    const parent = new FakeElement("div");
    body.appendChild(parent);
    parent.appendChild(video);
    activePip = video;

    expect(isVideoInPip(video as unknown as HTMLVideoElement)).toBe(true);
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 10, mediaName: "clip10.mp4", version: 0 });

    const park = document.getElementById("fh-pip-park") as unknown as FakeElement | null;
    expect(park).not.toBeNull();
    expect(park?.contains(video)).toBe(true);
    expect(video.isConnected).toBe(true);
    expect(video.pause).not.toHaveBeenCalled();
    expect(getParkedPip()).toEqual({ mediaId: 10, mediaName: "clip10.mp4", version: 0 });
  });

  it("reclaims the same live video element and exits PiP cleanly", () => {
    const video = new FakeVideo(22);
    activePip = video;
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 22, mediaName: "clip22.mp4", version: 1 });

    expect(reclaimParkedPip(99, 1)).toBeNull();
    expect(getParkedPip()?.mediaId).toBe(22);

    const reclaimed = reclaimParkedPip(22, 2);
    expect(reclaimed).toBe(video);
    expect(getParkedPip()).toBeNull();
    expect(exitPipMock).toHaveBeenCalledTimes(1);
    expect(video.pause).not.toHaveBeenCalled();
  });

  it("stops and disposes parked PiP video cleanly when opening another video", async () => {
    const video = new FakeVideo(33);
    activePip = video;
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 33, mediaName: "clip33.mp4", version: 0 });

    await stopParkedPip();

    expect(exitPipMock).toHaveBeenCalledTimes(1);
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.hasAttribute("src")).toBe(false);
    expect(video.load).toHaveBeenCalledTimes(1);
    expect(video.isConnected).toBe(false);
    expect(getParkedPip()).toBeNull();
  });

  it("requests viewer reopen and keeps video reclaimable when PiP back-to-tab is clicked while playing", () => {
    const onReturn = vi.fn();
    const unsub = onPipReturnRequest(onReturn);
    const video = new FakeVideo(44);
    video.paused = false;
    activePip = video;
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 44, mediaName: "clip44.mp4", version: 0 });

    activePip = null;
    video.dispatchEvent({ type: "leavepictureinpicture" });
    vi.advanceTimersByTime(100);

    expect(onReturn).toHaveBeenCalledWith({ mediaId: 44, mediaName: "clip44.mp4", version: 0 });
    expect(getParkedPip()?.mediaId).toBe(44);
    expect(video.pause).not.toHaveBeenCalled();

    const reclaimed = reclaimParkedPip(44, 0);
    expect(reclaimed).toBe(video);
    unsub();
  });

  it("disposes parked video if user closes the PiP window (pauses at close) without reopening viewer", () => {
    const onReturn = vi.fn();
    const unsub = onPipReturnRequest(onReturn);
    const video = new FakeVideo(55);
    activePip = video;
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 55, mediaName: "clip55.mp4", version: 0 });

    video.pause();
    activePip = null;
    video.dispatchEvent({ type: "leavepictureinpicture" });
    vi.advanceTimersByTime(100);

    expect(onReturn).not.toHaveBeenCalled();
    expect(video.hasAttribute("src")).toBe(false);
    expect(video.isConnected).toBe(false);
    expect(getParkedPip()).toBeNull();
    unsub();
  });

  it("disposes parked video cleanly if viewer does not reclaim within safety timeout", () => {
    const onReturn = vi.fn();
    const unsub = onPipReturnRequest(onReturn);
    const video = new FakeVideo(66);
    video.paused = false;
    activePip = video;
    parkPipVideo(video as unknown as HTMLVideoElement, { mediaId: 66, mediaName: "clip66.mp4", version: 0 });

    activePip = null;
    video.dispatchEvent({ type: "leavepictureinpicture" });
    vi.advanceTimersByTime(100);
    expect(onReturn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3100);
    expect(video.hasAttribute("src")).toBe(false);
    expect(getParkedPip()).toBeNull();
    unsub();
  });
});
