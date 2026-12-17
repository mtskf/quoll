import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createViewStateStore,
  MAX_VIEW_STATE_ENTRIES,
  VIEW_STATE_STORE_KEY,
} from "../../../src/extension/session/view-state-store.js";
import type { ViewStateWire } from "../../../src/shared/protocol.js";

type FakeMemento = {
  data: Map<string, unknown>;
  get: <T>(key: string) => T | undefined;
  update: (key: string, value: unknown) => Thenable<void>;
};

const fakeMemento = (initial?: unknown): FakeMemento => {
  const data = new Map<string, unknown>();
  if (initial !== undefined) {
    data.set(VIEW_STATE_STORE_KEY, initial);
  }
  return {
    data,
    get: <T>(key: string) => data.get(key) as T | undefined,
    update: (key: string, value: unknown) => {
      // Memento stores a JSON-serialised copy.
      data.set(key, JSON.parse(JSON.stringify(value)));
      return Promise.resolve();
    },
  };
};

const state = (patch: Partial<ViewStateWire> = {}): ViewStateWire => ({
  docLength: 30,
  docHash: "deadbeef",
  anchor: 2,
  head: 4,
  scrollAnchor: 10,
  scrollOffset: -28.5,
  folds: [[10, 20]],
  ...patch,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createViewStateStore", () => {
  it("uses the documented key and cap", () => {
    expect(VIEW_STATE_STORE_KEY).toBe("quoll.viewState.v1");
    expect(MAX_VIEW_STATE_ENTRIES).toBe(100);
  });

  it("round-trips a state, including a negative fractional scrollOffset", () => {
    const m = fakeMemento();
    const store = createViewStateStore(m, () => 1);
    store.save("file:///a.md", state());
    expect(store.read("file:///a.md")).toEqual(state());
    expect(m.data.get(VIEW_STATE_STORE_KEY)).toEqual({
      "file:///a.md": { state: state(), savedAt: 1 },
    });
  });

  it("keeps only the declared fields: extra payload data does not survive a round trip", () => {
    const m = fakeMemento();
    const store = createViewStateStore(m, () => 1);
    const padded = { ...state(), junk: "x".repeat(10000) } as ViewStateWire;
    store.save("file:///a.md", padded);
    expect(m.data.get(VIEW_STATE_STORE_KEY)).toEqual({
      "file:///a.md": { state: state(), savedAt: 1 },
    });
    expect(store.read("file:///a.md")).toEqual(state());
  });

  it("strips extra fields from an entry already in storage on read and on the next save", () => {
    const m = fakeMemento({
      "file:///old.md": { state: { ...state(), junk: "x".repeat(10000) }, savedAt: 1, extra: 1 },
    });
    const store = createViewStateStore(m, () => 2);
    expect(store.read("file:///old.md")).toEqual(state());
    store.save("file:///new.md", state({ anchor: 3 }));
    expect(m.data.get(VIEW_STATE_STORE_KEY)).toEqual({
      "file:///old.md": { state: state(), savedAt: 1 },
      "file:///new.md": { state: state({ anchor: 3 }), savedAt: 2 },
    });
  });

  it("reads null for an unknown URI", () => {
    const store = createViewStateStore(fakeMemento(), () => 1);
    expect(store.read("file:///none.md")).toBeNull();
  });

  it("isolates URIs", () => {
    const m = fakeMemento();
    const store = createViewStateStore(m, () => 1);
    store.save("file:///a.md", state({ anchor: 1 }));
    store.save("file:///b.md", state({ anchor: 7 }));
    expect(store.read("file:///a.md")?.anchor).toBe(1);
    expect(store.read("file:///b.md")?.anchor).toBe(7);
  });

  it("evicts the least recently saved entry beyond the cap", () => {
    const m = fakeMemento();
    let t = 0;
    const store = createViewStateStore(m, () => ++t);
    for (let i = 0; i < MAX_VIEW_STATE_ENTRIES; i++) {
      store.save(`file:///${i}.md`, state());
    }
    // Re-saving 0 makes 1 the least recently saved.
    store.save("file:///0.md", state({ anchor: 9 }));
    store.save("file:///new.md", state());
    expect(store.read("file:///1.md")).toBeNull();
    expect(store.read("file:///0.md")?.anchor).toBe(9);
    expect(store.read("file:///new.md")).not.toBeNull();
    expect(Object.keys(m.data.get(VIEW_STATE_STORE_KEY) as object)).toHaveLength(
      MAX_VIEW_STATE_ENTRIES
    );
  });

  it.each([
    ["a string", "x"],
    ["an array", [state()]],
    ["null", null],
  ])("reads null without throwing when the stored map is %s", (_label, stored) => {
    const store = createViewStateStore(fakeMemento(stored), () => 1);
    expect(store.read("file:///a.md")).toBeNull();
  });

  it("reads null for an entry with a bad state and keeps working", () => {
    const m = fakeMemento({
      "file:///a.md": { state: { ...state(), docHash: "nothex!!" }, savedAt: 1 },
      "file:///b.md": "garbage",
      "file:///c.md": { state: state(), savedAt: 1 },
    });
    const store = createViewStateStore(m, () => 2);
    expect(store.read("file:///a.md")).toBeNull();
    expect(store.read("file:///b.md")).toBeNull();
    expect(store.read("file:///c.md")).toEqual(state());
    store.save("file:///d.md", state({ anchor: 0 }));
    expect(store.read("file:///d.md")?.anchor).toBe(0);
  });

  it("recovers from a corrupt map on save", () => {
    const m = fakeMemento("x");
    const store = createViewStateStore(m, () => 1);
    store.save("file:///a.md", state());
    expect(store.read("file:///a.md")).toEqual(state());
  });

  it("does not throw when update rejects, and logs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = fakeMemento();
    m.update = () => Promise.reject(new Error("disk full"));
    const store = createViewStateStore(m, () => 1);
    expect(() => store.save("file:///a.md", state())).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalled();
  });

  it("does not throw when update throws synchronously", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = fakeMemento();
    m.update = () => {
      throw new Error("sync");
    };
    const store = createViewStateStore(m, () => 1);
    expect(() => store.save("file:///a.md", state())).not.toThrow();
  });
});
