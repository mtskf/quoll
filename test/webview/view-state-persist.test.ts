// @vitest-environment happy-dom

// View-state persistence in the webview (cm/view-state/persist.ts): the gated
// one-shot restore, the interaction latch, the debounced save and the
// recovery-gated scroll capture. happy-dom has no layout, so geometry is stubbed
// per instance (clientWidth / clientHeight / getBoundingClientRect), the same way
// test/webview/cm-visible-edge-recovery.test.ts drives the recovery's liveness
// guard. The real-layout scroll contract lives in
// test/webview-browser/view-state-scroll.browser.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  codeFolding,
  foldable,
  foldEffect,
  foldedRanges,
  syntaxTree,
  unfoldAll,
  unfoldEffect,
} from "@codemirror/language";
import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_LINT_COORDINATE,
  PROTOCOL_VERSION,
  type ViewStateWire,
} from "../../src/shared/protocol.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import {
  captureViewState,
  NATIVE_TOP_SCROLL,
  type ScrollPair,
} from "../../src/webview/cm/view-state/codec.js";
import {
  createViewStatePersistence,
  type ViewStatePersistence,
} from "../../src/webview/cm/view-state/persist.js";
import {
  canCaptureScroll,
  quollVisibleEdgeRecovery,
} from "../../src/webview/cm/visible-edge-recovery.js";
import { type EditorHandle, mountEditor } from "../../src/webview/editor.js";
import { initialState, type WebviewState } from "../../src/webview/state.js";
import { settledState } from "./helpers/settled-state.js";

const postMessage = vi.fn();
const patchPersistedState = vi.fn();
vi.mock("../../src/webview/host.js", () => ({
  getHost: () => ({ postMessage }),
  subscribeToHost: () => () => {},
  readPersistedState: () => ({}),
  patchPersistedState: (patch: Record<string, unknown>) => patchPersistedState(patch),
}));

const DOC = [
  "# One",
  "",
  "alpha text here",
  "",
  "# Two",
  "",
  "bravo text",
  "",
  "more bravo",
  "",
  "# Three",
  "",
  "charlie",
].join("\n");

const DEBOUNCE_MS = 20;

// ---------- geometry + visibility stubs ----------

let visState: DocumentVisibilityState = "visible";
function stubVisibility(): void {
  visState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visState,
  });
}
function setVisibility(state: DocumentVisibilityState): void {
  visState = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

type Geometry = { width: number; height: number; scrollerTop: number; contentTop: number };

function stubGeometry(v: EditorView, g: Geometry): void {
  Object.defineProperty(v.scrollDOM, "clientWidth", { configurable: true, get: () => g.width });
  Object.defineProperty(v.scrollDOM, "clientHeight", { configurable: true, get: () => g.height });
  const rect = (top: number): DOMRect =>
    ({
      top,
      bottom: top + 400,
      left: 0,
      right: 500,
      width: 500,
      height: 400,
      x: 0,
      y: top,
    }) as DOMRect;
  v.scrollDOM.getBoundingClientRect = () => rect(g.scrollerTop);
  v.contentDOM.getBoundingClientRect = () => rect(g.contentTop);
}

/** The pair the capture formula yields for the current (stubbed) geometry. */
function expectedPair(v: EditorView): ScrollPair {
  const h = v.scrollDOM.getBoundingClientRect().top - v.documentTop;
  const block = v.lineBlockAtHeight(Math.max(0, h));
  return { anchor: block.from, offset: h - block.top };
}

function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    let left = n;
    const tick = (): void => {
      if (--left <= 0) {
        resolve();
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- fixtures ----------

function settled(doc = DOC): EditorState {
  return settledState(
    EditorState.create({ doc, extensions: [quollMarkdownLanguage(), codeFolding()] })
  );
}

function foldOf(state: EditorState, heading: string): { from: number; to: number } {
  const line = state.doc.lineAt(state.doc.toString().indexOf(heading));
  const range = foldable(state, line.from, line.to);
  if (!range) {
    throw new Error(`not foldable: ${heading}`);
  }
  return range;
}

/** A saved state: "# Two" folded, a selection in the first paragraph, and a
 *  non-zero scroll pair anchored at "# Three". */
function savedState(scroll?: ScrollPair): ViewStateWire {
  let state = settled();
  state = state.update({
    selection: EditorSelection.single(9, 14),
    effects: foldEffect.of(foldOf(state, "# Two")),
  }).state;
  return captureViewState(state, scroll ?? { anchor: DOC.indexOf("# Three"), offset: 6 });
}

function folds(v: EditorView): [number, number][] {
  const out: [number, number][] = [];
  foldedRanges(v.state).between(0, v.state.doc.length, (from, to) => {
    out.push([from, to]);
  });
  return out;
}

// ---------- bare view harness ----------

type Bare = {
  view: EditorView;
  p: ViewStatePersistence;
  posts: ViewStateWire[];
  updates: ViewUpdate[];
  geometry: Geometry;
};

const views: EditorView[] = [];

function bare(
  opts: {
    maxWaitFrames?: number;
    thawFrames?: number;
    geometry?: Geometry;
    /** Transport verdict per attempt; delivered (recorded in `posts`) when true. */
    deliver?: () => boolean;
    doc?: string;
  } = {}
): Bare {
  const posts: ViewStateWire[] = [];
  const updates: ViewUpdate[] = [];
  const p = createViewStatePersistence({
    post: (s) => {
      const ok = opts.deliver?.() ?? true;
      if (ok) {
        posts.push(s);
      }
      return ok;
    },
    debounceMs: DEBOUNCE_MS,
  });
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: opts.doc ?? DOC,
      extensions: [
        quollMarkdownLanguage(),
        codeFolding(),
        p.extension,
        quollVisibleEdgeRecovery({
          maxWaitFrames: opts.maxWaitFrames,
          thawFrames: opts.thawFrames,
          onCapture: p.onCapture,
        }),
        EditorView.updateListener.of((u) => {
          updates.push(u);
        }),
      ],
    }),
  });
  views.push(view);
  const geometry = opts.geometry ?? { width: 500, height: 400, scrollerTop: 0, contentTop: 0 };
  stubGeometry(view, geometry);
  return { view, p, posts, updates, geometry };
}

/** Schedule a distinct pending save that keeps any restore pause (a selection
 *  change with no userEvent), flush, and return the ONE post it produced. */
function flushOnePost(b: Bare, head: number): ViewStateWire {
  b.view.dispatch({ selection: { anchor: head } });
  const before = b.posts.length;
  b.p.flush();
  expect(b.posts.length).toBe(before + 1);
  return b.posts[b.posts.length - 1];
}

beforeEach(() => {
  stubVisibility();
  postMessage.mockReset();
  patchPersistedState.mockReset();
});

afterEach(() => {
  for (const v of views.splice(0)) {
    v.destroy();
  }
  delete (document as { visibilityState?: unknown }).visibilityState;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------- gate + apply ----------

describe("view-state persistence — gated restore", () => {
  it("restore waits for the first document", async () => {
    const b = bare();
    const saved = savedState();
    b.p.receive(b.view, saved);
    await frames(2);
    expect(folds(b.view)).toEqual([]);
    expect(b.view.state.selection.main.head).toBe(0);
    expect(b.posts).toEqual([]);

    b.p.documentApplied(b.view);
    expect(folds(b.view)).toEqual(saved.folds);
    expect(b.view.state.selection.main.anchor).toBe(saved.anchor);
    expect(b.view.state.selection.main.head).toBe(saved.head);
  });

  it("applies selection + fold, posts one save equal to the applied state, and an early save keeps the planned scroll", () => {
    const b = bare();
    const saved = savedState();
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    expect(b.posts).toHaveLength(1);
    expect(b.posts[0]).toEqual(saved);
    expect(b.posts[0]).toEqual(
      captureViewState(b.view.state, { anchor: saved.scrollAnchor, offset: saved.scrollOffset })
    );

    // Flush before any measure: the second post carries the planned pair.
    const post = flushOnePost(b, 2);
    expect(b.posts).toHaveLength(2);
    expect(post.anchor).toBe(2);
    expect(post.head).toBe(2);
    expect(post.scrollAnchor).toBe(saved.scrollAnchor);
    expect(post.scrollOffset).toBe(saved.scrollOffset);
    expect(saved.scrollAnchor).toBeGreaterThan(0);
  });

  it("the restore dispatch changes no document bytes and has no userEvent", () => {
    const b = bare();
    b.p.documentApplied(b.view);
    const before = b.updates.length;
    b.p.receive(b.view, savedState());
    const restoreUpdates = b.updates.slice(before);
    expect(restoreUpdates).toHaveLength(1);
    expect(restoreUpdates[0].docChanged).toBe(false);
    for (const tr of restoreUpdates[0].transactions) {
      expect(tr.annotation(Transaction.userEvent)).toBeUndefined();
      expect(tr.annotation(Transaction.addToHistory)).toBe(false);
      expect(tr.scrollIntoView).toBe(false);
    }
    expect(b.view.state.doc.toString()).toBe(DOC);
  });

  it("restore with null enables saving without dispatching", async () => {
    const b = bare();
    b.p.documentApplied(b.view);
    const before = b.updates.length;
    b.p.receive(b.view, null);
    expect(b.updates.length).toBe(before);
    expect(b.posts).toEqual([]);
    await b.p.restoreSettled();
    const post = flushOnePost(b, 3);
    expect(post.anchor).toBe(3);
  });

  it("untouched view saves native top", () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    const post = flushOnePost(b, 4);
    expect(post.scrollAnchor).toBe(0);
    expect(post.scrollOffset).toBe(-MAX_LINT_COORDINATE);
  });
});

// ---------- interaction latch ----------

describe("view-state persistence — restore skipped after interaction", () => {
  const cases: [string, (b: Bare) => void][] = [
    [
      "typing",
      (b) =>
        b.view.dispatch({
          changes: { from: 0, insert: "x" },
          userEvent: "input.type",
        }),
    ],
    ["pointerdown", (b) => b.view.dom.dispatchEvent(new Event("pointerdown"))],
    ["wheel", (b) => b.view.dom.dispatchEvent(new Event("wheel"))],
    [
      "a gutter fold effect",
      (b) => b.view.dispatch({ effects: foldEffect.of(foldOf(b.view.state, "# Three")) }),
    ],
    ["markInteracted (remote caret)", (b) => b.p.markInteracted()],
  ];

  it.each(cases)("restore skipped after %s", async (_label, act) => {
    const b = bare();
    b.p.documentApplied(b.view);
    act(b);
    const selBefore = b.view.state.selection.main;
    const foldsBefore = folds(b.view);
    const before = b.updates.length;
    b.p.receive(b.view, savedState());
    expect(b.updates.length).toBe(before); // nothing dispatched
    expect(b.view.state.selection.main.eq(selBefore)).toBe(true);
    expect(folds(b.view)).toEqual(foldsBefore);
    await sleep(DEBOUNCE_MS * 3);
    expect(b.posts).toHaveLength(1);
    expect(b.posts[0]).toEqual(captureViewState(b.view.state, NATIVE_TOP_SCROLL));
  });

  it("a modifier-only keydown does not latch", () => {
    const b = bare();
    b.p.documentApplied(b.view);
    b.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" }));
    b.p.receive(b.view, savedState());
    expect(folds(b.view)).toHaveLength(1);
  });

  it("a non-modifier keydown latches", () => {
    const b = bare();
    b.p.documentApplied(b.view);
    b.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    b.p.receive(b.view, savedState());
    expect(folds(b.view)).toHaveLength(0);
  });
});

// ---------- save ----------

describe("view-state persistence — debounced save", () => {
  it("coalesces multiple moves into one post", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    for (const head of [1, 2, 3, 4]) {
      b.view.dispatch({ selection: { anchor: head } });
    }
    await sleep(DEBOUNCE_MS * 3);
    expect(b.posts).toHaveLength(1);
    expect(b.posts[0].head).toBe(4);
  });

  it("docChanged without a selection change still schedules a save", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    b.view.dispatch({ changes: { from: b.view.state.doc.length, insert: "!" } });
    expect(b.updates[b.updates.length - 1].selectionSet).toBe(false);
    await sleep(DEBOUNCE_MS * 3);
    expect(b.posts).toHaveLength(1);
    expect(b.posts[0].docLength).toBe(DOC.length + 1);
  });

  it("a failed post stays pending and the next flush retries it", () => {
    let attempts = 0;
    const b = bare({ deliver: () => ++attempts > 1 }); // the first attempt fails
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    b.view.dispatch({ selection: { anchor: 7 } });
    b.p.flush();
    expect(attempts).toBe(1);
    expect(b.posts).toEqual([]);
    b.p.flush();
    expect(attempts).toBe(2);
    expect(b.posts).toHaveLength(1);
    expect(b.posts[0].head).toBe(7);
  });

  it("does not save before the gate opens", async () => {
    const b = bare();
    b.view.dispatch({ selection: { anchor: 3 } });
    b.p.flush();
    await sleep(DEBOUNCE_MS * 3);
    expect(b.posts).toEqual([]);
  });
});

// ---------- scroll capture ----------

describe("view-state persistence — recovery-gated scroll capture", () => {
  async function captureAt(b: Bare, scrollerTop: number, contentTop: number): Promise<ScrollPair> {
    b.geometry.scrollerTop = scrollerTop;
    b.geometry.contentTop = contentTop;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    // The synchronous capture, then its deferred re-read after the next measure.
    await frames(3);
    const pair = expectedPair(b.view);
    expect(b.p.lastScroll()).toEqual(pair);
    return pair;
  }

  it("hidden teardown keeps last visible scroll", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    const pair = await captureAt(b, 0, -60);
    expect(b.p.lastScroll()).toEqual(pair);
    expect(b.p.lastScroll()).not.toEqual(NATIVE_TOP_SCROLL);

    setVisibility("hidden");
    b.view.scrollDOM.scrollTop = 0;
    b.geometry.contentTop = 0;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    await frames(2);
    const post = flushOnePost(b, 5);
    expect(post.scrollAnchor).toBe(pair.anchor);
    expect(post.scrollOffset).toBe(pair.offset);
  });

  it("skipped replay keeps last visible scroll", async () => {
    const b = bare({ maxWaitFrames: 3 });
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    const pair = await captureAt(b, 0, -60);
    expect(b.p.lastScroll()).toEqual(pair);

    setVisibility("hidden");
    b.geometry.width = 0;
    setVisibility("visible");
    await frames(8); // the wait caps with dead width: replay skipped
    b.geometry.width = 500; // width settles late, with no scroll event
    b.geometry.contentTop = 0;
    await frames(12);
    const post = flushOnePost(b, 5);
    expect(post.scrollAnchor).toBe(pair.anchor);
    expect(post.scrollOffset).toBe(pair.offset);
  });

  it("completion with dead geometry keeps the planned pair", async () => {
    const b = bare({ geometry: { width: 0, height: 0, scrollerTop: 0, contentTop: 0 } });
    const saved = savedState();
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    await b.p.restoreSettled();
    expect(b.posts).toHaveLength(1);
    expect(b.p.lastScroll()).toEqual({ anchor: saved.scrollAnchor, offset: saved.scrollOffset });
  });

  it("completion keeps the planned pair while recovery is frozen", async () => {
    const b = bare({ thawFrames: 100_000 });
    setVisibility("hidden");
    setVisibility("visible"); // restore fires on a stable width, thaw never comes
    await frames(8);
    const saved = savedState();
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    await b.p.restoreSettled();
    expect(b.p.lastScroll()).toEqual({ anchor: saved.scrollAnchor, offset: saved.scrollOffset });
    expect(b.posts).toHaveLength(1);
  });

  it("flush after an uncaptured caret reveal saves the exact pair", () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    // The reveal moved the view; no scroll event reached the recovery yet.
    b.geometry.contentTop = -75;
    b.view.scrollDOM.scrollTop = 75;
    expect(b.view.scrollDOM.scrollTop).toBeGreaterThan(0);
    expect(b.p.lastScroll()).toEqual(NATIVE_TOP_SCROLL);
    const want = expectedPair(b.view);
    expect(want).not.toEqual(NATIVE_TOP_SCROLL);
    const post = flushOnePost(b, 6);
    expect({ anchor: post.scrollAnchor, offset: post.scrollOffset }).toEqual(want);
  });

  it("flush during a native-top restore keeps the planned pair", () => {
    // Visible, unfrozen, live width AND height, scrollTop > 0: every other
    // flush-read condition holds, so only the capture pause keeps native top.
    const b = bare({ geometry: { width: 500, height: 400, scrollerTop: 0, contentTop: -75 } });
    b.view.scrollDOM.scrollTop = 75;
    expect(expectedPair(b.view)).not.toEqual(NATIVE_TOP_SCROLL);
    b.p.documentApplied(b.view);
    b.p.receive(b.view, savedState(NATIVE_TOP_SCROLL));
    const post = flushOnePost(b, 6);
    expect(post.scrollAnchor).toBe(0);
    expect(post.scrollOffset).toBe(-MAX_LINT_COORDINATE);
  });

  it("flush with zero height keeps the stored pair", () => {
    const b = bare({ geometry: { width: 500, height: 0, scrollerTop: 0, contentTop: -75 } });
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    b.view.scrollDOM.scrollTop = 75;
    const post = flushOnePost(b, 6);
    expect(post.scrollAnchor).toBe(0);
    expect(post.scrollOffset).toBe(-MAX_LINT_COORDINATE);
  });

  it("a scroll event at zero height (positive width) keeps the last good capture", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    const good = await captureAt(b, 0, -60);
    // Visible with width but no height: the synchronous capture must not read.
    b.geometry.height = 0;
    b.geometry.contentTop = -300;
    expect(canCaptureScroll(b.view)).toBe(true);
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(b.p.lastScroll()).toEqual(good);
    const post = flushOnePost(b, 6);
    expect({ anchor: post.scrollAnchor, offset: post.scrollOffset }).toEqual(good);
  });
});

// ---------- deferred re-read ----------

/** Hold back the first read-only measure request (the deferred re-read) so the
 *  test runs its `read` by hand at a chosen moment. Without this, the FIFO rAF
 *  pump runs the read while `canCaptureScroll` / the capture pause already mask
 *  the generation and epoch checks, and the pins would pass vacuously. */
function holdNextReadOnlyMeasure(v: EditorView): { run: () => void; held: () => boolean } {
  let held: ((view: EditorView) => unknown) | null = null;
  const real = v.requestMeasure.bind(v);
  v.requestMeasure = ((request?: Parameters<EditorView["requestMeasure"]>[0]) => {
    if (held === null && request && !request.write) {
      held = request.read;
      return;
    }
    real(request);
  }) as EditorView["requestMeasure"];
  return {
    run: () => {
      if (held === null) {
        throw new Error("no re-read was held");
      }
      held(v);
    },
    held: () => held !== null,
  };
}

async function untilFrames(cond: () => boolean, cap = 120): Promise<void> {
  for (let i = 0; i < cap; i++) {
    if (cond()) {
      return;
    }
    await frames(1);
  }
  throw new Error("condition not reached");
}

describe("view-state persistence — deferred re-read", () => {
  it("capture settles on a re-read after the next measure", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    b.geometry.contentTop = -60;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    const sync = b.p.lastScroll();
    expect(sync).not.toEqual(NATIVE_TOP_SCROLL);
    // Heights above change with no further scroll event.
    b.geometry.contentTop = -140;
    await frames(3);
    expect(b.p.lastScroll()).toEqual(expectedPair(b.view));
    expect(b.p.lastScroll()).not.toEqual(sync);
  });

  it("armed re-read dropped after freeze", async () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);
    const hold = holdNextReadOnlyMeasure(b.view);
    b.geometry.contentTop = -60;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    const a = b.p.lastScroll();
    expect(a).not.toEqual(NATIVE_TOP_SCROLL);
    await frames(1); // the rAF fired while eligible: the read is armed
    expect(hold.held()).toBe(true);

    setVisibility("hidden");
    setVisibility("visible");
    await untilFrames(() => canCaptureScroll(b.view)); // thawed, no scroll event
    b.geometry.contentTop = -300; // what a stale re-read would now see
    expect(expectedPair(b.view)).not.toEqual(a);
    hold.run();
    expect(b.p.lastScroll()).toEqual(a);
    const post = flushOnePost(b, 5);
    expect({ anchor: post.scrollAnchor, offset: post.scrollOffset }).toEqual(a);
  });

  it("armed re-read dropped after restore", async () => {
    const b = bare();
    const hold = holdNextReadOnlyMeasure(b.view);
    b.geometry.contentTop = -60;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(b.p.lastScroll()).not.toEqual(NATIVE_TOP_SCROLL);
    await frames(1);
    expect(hold.held()).toBe(true);

    b.geometry.height = 0; // the completion read keeps the planned pair
    const saved = savedState();
    const planned = { anchor: saved.scrollAnchor, offset: saved.scrollOffset };
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    await b.p.restoreSettled();
    expect(b.p.lastScroll()).toEqual(planned);

    b.geometry.height = 400;
    b.geometry.contentTop = -300;
    expect(canCaptureScroll(b.view)).toBe(true);
    hold.run();
    expect(b.p.lastScroll()).toEqual(planned);
    const post = flushOnePost(b, 5);
    expect({ anchor: post.scrollAnchor, offset: post.scrollOffset }).toEqual(planned);
  });

  it("latest capture owns a live re-read", () => {
    const b = bare();
    b.p.receive(b.view, null);
    b.p.documentApplied(b.view);

    // Manual frames and measures: nothing runs until the test drains the queues,
    // so capture 2 lands while capture 1's re-read is still only armed.
    const frameQueue = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrame++;
      frameQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frameQueue.delete(id);
    });
    const reads: ((view: EditorView) => unknown)[] = [];
    const realMeasure = b.view.requestMeasure.bind(b.view);
    b.view.requestMeasure = ((request?: Parameters<EditorView["requestMeasure"]>[0]) => {
      if (request && !request.write) {
        reads.push(request.read);
        return;
      }
      realMeasure(request);
    }) as EditorView["requestMeasure"];

    // Capture 1 at G1: its re-read is armed.
    b.geometry.contentTop = -60;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    const g1 = b.p.lastScroll();
    expect(g1).not.toEqual(NATIVE_TOP_SCROLL);
    // Two frames queued, in this order: capture 1's re-read (armed inside
    // onCapture), then the recovery plugin's per-frame coalescing clear.
    const [rereadId, clearId] = [...frameQueue.keys()];
    expect(frameQueue.size).toBe(2);

    // Next frame for the recovery plugin only (so it accepts another capture);
    // capture 1's re-read frame stays pending.
    const clear = frameQueue.get(clearId);
    frameQueue.delete(clearId);
    clear?.(performance.now());
    expect(frameQueue.has(rereadId)).toBe(true);

    // Capture 2 at G2, before capture 1's re-read frame fires.
    b.geometry.contentTop = -140;
    b.view.scrollDOM.dispatchEvent(new Event("scroll"));
    const g2 = b.p.lastScroll();
    expect(g2).not.toEqual(g1);

    // The late measure moves the content with no further scroll event: G3.
    b.geometry.contentTop = -300;
    const g3 = expectedPair(b.view);
    expect(g3).not.toEqual(g2);

    for (let i = 0; i < 10 && frameQueue.size > 0; i++) {
      const pending = [...frameQueue.values()];
      frameQueue.clear();
      for (const cb of pending) {
        cb(performance.now());
      }
    }
    for (const read of reads.splice(0)) {
      read(b.view);
    }
    expect(b.p.lastScroll()).toEqual(g3);
  });
});

// ---------- fold replay ----------

describe("view-state persistence — fold replay under a matching hash", () => {
  // Long enough that the last section lies far beyond the viewport and any
  // background parse lookahead (CodeMirror's ParseWorker stops around
  // viewport.to + 100000).
  const BIG = Array.from({ length: 20000 }, (_, i) => `# H${i}\n\npara ${i}\n`).join("\n");

  it("a fold far past the viewport is folded at once and in the first save", () => {
    let full = settled(BIG);
    const fold = foldOf(full, "# H19990");
    full = full.update({ effects: foldEffect.of(fold) }).state;
    const saved = captureViewState(full, { anchor: 0, offset: 0 });
    expect(saved.folds).toEqual([[fold.from, fold.to]]);

    const b = bare({ doc: BIG });
    expect(fold.from - b.view.viewport.to).toBeGreaterThan(100000);
    expect(syntaxTree(b.view.state).length).toBeLessThan(fold.from);
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    expect(folds(b.view)).toEqual(saved.folds);
    expect(b.posts[0].folds).toEqual(saved.folds);
  });

  function restoreRange(range: [number, number]): Bare {
    const b = bare();
    const saved = { ...captureViewState(b.view.state, NATIVE_TOP_SCROLL), folds: [range] };
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved);
    expect(folds(b.view)).toEqual([range]);
    return b;
  }
  // From inside "# One"'s line to inside "bravo text": no fold service yields it.
  const ODD: [number, number] = [2, DOC.indexOf("bravo text") + 3];

  it("a non-foldable multiline range is replayed; unfoldEffect recovers it", () => {
    const b = restoreRange(ODD);
    b.view.dispatch({ effects: unfoldEffect.of({ from: ODD[0], to: ODD[1] }) });
    expect(folds(b.view)).toEqual([]);
    expect(b.view.state.doc.toString()).toBe(DOC);
  });

  it("a non-foldable multiline range is replayed; unfoldAll recovers it", () => {
    const b = restoreRange(ODD);
    unfoldAll(b.view);
    expect(folds(b.view)).toEqual([]);
    expect(b.view.state.doc.toString()).toBe(DOC);
  });

  it("persist.ts does not parse or read the syntax tree", () => {
    const source = readFileSync(
      join(process.cwd(), "src/webview/cm/view-state/persist.ts"),
      "utf8"
    );
    expect(source.length).toBeGreaterThan(1000);
    expect(source).not.toMatch(/\bforceParsing\b/);
    expect(source).not.toMatch(/\bsyntaxTree\b/);
  });
});

// ---------- interaction during the correction ----------

describe("view-state persistence — interaction cancels the correction", () => {
  it("a pointerdown before the first correction saves the reached position, not the planned one", async () => {
    const b = bare();
    const saved = savedState();
    const planned = { anchor: saved.scrollAnchor, offset: saved.scrollOffset };
    b.p.documentApplied(b.view);
    b.p.receive(b.view, saved); // dispatches the restore; the correction waits for a frame
    expect(b.p.lastScroll()).toEqual(planned);
    const scrollTop = b.view.scrollDOM.scrollTop;

    // A click before the first correction frame: cancels the correction, then
    // moves the caret without scrolling.
    b.view.dom.dispatchEvent(new Event("pointerdown"));
    b.view.dispatch({ selection: { anchor: 3 }, userEvent: "select.pointer" });
    await b.p.restoreSettled();
    await frames(3);
    await sleep(DEBOUNCE_MS * 3);

    // The viewport never moved (no correction write, no scroll event); the pair
    // it shows, read after the measure, is not the planned one.
    expect(b.view.scrollDOM.scrollTop).toBe(scrollTop);
    const reached = expectedPair(b.view);
    expect(reached.anchor).not.toBe(planned.anchor);
    expect(b.p.lastScroll()).toEqual(reached);
    const last = b.posts[b.posts.length - 1];
    expect(last.head).toBe(3);
    expect({ anchor: last.scrollAnchor, offset: last.scrollOffset }).toEqual(reached);
  });
});

// ---------- editor wiring ----------

describe("view-state persistence — editor wiring", () => {
  const PAIR = { externalEpoch: 0, epochGeneration: 1, settledEditId: 0 };
  const handles: EditorHandle[] = [];
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });
  afterEach(() => {
    for (const h of handles.splice(0)) {
      h.dispose();
    }
    container.remove();
  });

  function mountWithDoc(content = DOC): { handle: EditorHandle; view: EditorView } {
    const state: WebviewState = { ...initialState, ready: true, docVersion: 1, canWrite: true };
    const handle = mountEditor({
      parent: container,
      nonce: "n",
      getState: () => state,
      dispatch: () => {},
    });
    handles.push(handle);
    const view = EditorView.findFromDOM(container.querySelector(".quoll-editor") as HTMLElement);
    if (!view) {
      throw new Error("no view");
    }
    handle.applyDocument({ content, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    handle.noteDocumentApplied();
    return { handle, view };
  }

  const posted = (type: string) =>
    postMessage.mock.calls.map((c) => c[0]).filter((m) => m?.type === type);

  it("restore skipped after applyRemoteCaret", async () => {
    const { handle, view } = mountWithDoc();
    handle.applyRemoteCaret({ line: 2, character: 3 });
    const head = view.state.selection.main.head;
    handle.applyViewState(savedState());
    expect(folds(view)).toEqual([]);
    expect(view.state.selection.main.head).toBe(head);
    await sleep(500);
    const saves = posted("view-state-save");
    expect(saves).toHaveLength(1);
    expect(saves[0].state.head).toBe(head);
  });

  it("a switch caret after the restore is not overwritten by the restored caret's report", async () => {
    // Production order on a text-editor → Quoll switch: Document, then
    // view-state-restore, then caret-apply.
    const { handle, view } = mountWithDoc();
    const saved = savedState();
    handle.applyViewState(saved);
    expect(view.state.selection.main.head).toBe(saved.head);
    handle.applyRemoteCaret({ line: 0, character: 2 });
    expect(view.state.selection.main.head).toBe(2);
    await sleep(150); // past the 100 ms caret-report debounce
    handle.flushPending();
    const storedLine = view.state.doc.lineAt(saved.head);
    const stale = posted("caret-report").filter(
      (m) => m.line === storedLine.number - 1 && m.character === saved.head - storedLine.from
    );
    expect(stale).toEqual([]);
  });

  it("a switch caret equal to the restored caret still reveals it when it cancels the restore", () => {
    // text → Quoll round trip with no caret move: Document, view-state-restore
    // (correction waiting for its first frame), then the same caret.
    const { handle, view } = mountWithDoc();
    const head = DOC.indexOf("alpha text") + 2; // outside the saved "# Two" fold
    const saved = { ...savedState(), anchor: head, head };
    handle.applyViewState(saved);
    expect(view.state.selection.main.head).toBe(head);
    const dispatch = vi.spyOn(view, "dispatch");
    const line = view.state.doc.lineAt(head);
    handle.applyRemoteCaret({ line: line.number - 1, character: head - line.from });
    // The restore's correction was cancelled before it scrolled, so the caret
    // must be revealed even though it is already in place.
    expect(dispatch).toHaveBeenCalledTimes(1);
    const spec = dispatch.mock.calls[0][0] as { effects?: unknown; selection?: unknown };
    expect(spec.selection).toBeUndefined();
    // The one effect is EditorView.scrollIntoView targeting the carried head.
    const effects = [spec.effects].flat() as { value: unknown }[];
    expect(effects).toHaveLength(1);
    // Same effect kind as EditorView.scrollIntoView (its value is a ScrollTarget).
    const probe = EditorView.scrollIntoView(0).value as object;
    expect((effects[0].value as object).constructor).toBe(probe.constructor);
    const target = effects[0].value as { range: { anchor: number; head: number } };
    expect(target.range.anchor).toBe(head);
    expect(target.range.head).toBe(head);
    expect(view.state.selection.main.head).toBe(head);
  });

  it("a remote caret already in place with no restore to cancel dispatches nothing", () => {
    const { handle, view } = mountWithDoc();
    handle.applyViewState(null);
    view.dispatch({ selection: { anchor: 5 } });
    const dispatch = vi.spyOn(view, "dispatch");
    handle.applyRemoteCaret({ line: 0, character: 5 });
    expect(dispatch).not.toHaveBeenCalled();
  });

  // A caret-apply is only posted for a real handoff (the host skips it on a
  // plain reveal), so an incoming point always collapses a range — even one
  // whose head equals it — and the next keystroke inserts at the point instead
  // of replacing the range.
  it("a remote caret equal to the range head collapses it, and typing inserts at the point", () => {
    const { handle, view } = mountWithDoc();
    handle.applyViewState(null);
    view.dispatch({ selection: EditorSelection.single(9, 14) });
    const headLine = view.state.doc.lineAt(14);
    handle.applyRemoteCaret({ line: headLine.number - 1, character: 14 - headLine.from });
    expect(view.state.selection.main.anchor).toBe(14);
    expect(view.state.selection.main.head).toBe(14);
    handle.flushPending();
    const saves = posted("view-state-save");
    expect(saves[saves.length - 1].state.anchor).toBe(14);
    expect(saves[saves.length - 1].state.head).toBe(14);
    view.dispatch(view.state.replaceSelection("Z"), { userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe(`${DOC.slice(0, 14)}Z${DOC.slice(14)}`);
  });

  it("an equal-head switch onto a restored range collapses it (fresh panel order)", () => {
    // text → Quoll switch: Document, restore of a saved range, then the text
    // editor's point at the range head.
    const { handle, view } = mountWithDoc();
    handle.applyViewState({ ...savedState(), anchor: 9, head: 14 });
    expect(view.state.selection.main.anchor).toBe(9);
    const headLine = view.state.doc.lineAt(14);
    handle.applyRemoteCaret({ line: headLine.number - 1, character: 14 - headLine.from });
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBe(14);
    handle.flushPending();
    const saves = posted("view-state-save");
    expect(saves[saves.length - 1].state.anchor).toBe(14);
    expect(saves[saves.length - 1].state.head).toBe(14);
    view.dispatch(view.state.replaceSelection("Z"), { userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe(`${DOC.slice(0, 14)}Z${DOC.slice(14)}`);
  });

  it("a remote caret elsewhere still moves the caret and collapses the range", () => {
    const { handle, view } = mountWithDoc();
    handle.applyViewState(null);
    view.dispatch({ selection: EditorSelection.single(9, 14) });
    handle.applyRemoteCaret({ line: 0, character: 2 });
    expect(view.state.selection.main.anchor).toBe(2);
    expect(view.state.selection.main.head).toBe(2);
    handle.flushPending();
    const saves = posted("view-state-save");
    expect(saves[saves.length - 1].state.anchor).toBe(2);
    expect(saves[saves.length - 1].state.head).toBe(2);
  });

  it("applies the restore, posts no edit, and a keystroke right after it posts an edit", () => {
    const { handle, view } = mountWithDoc();
    const saved = savedState();
    handle.applyViewState(saved);
    expect(folds(view)).toEqual(saved.folds);
    expect(view.state.doc.toString()).toBe(DOC);
    expect(posted("edit")).toEqual([]);
    expect(posted("view-state-save")).toHaveLength(1);
    expect(posted("view-state-save")[0]).toEqual({
      protocol: PROTOCOL_VERSION,
      type: "view-state-save",
      state: saved,
    });

    view.dispatch({
      changes: { from: view.state.selection.main.head, insert: "Z" },
      userEvent: "input.type",
    });
    handle.flushPending();
    const edits = posted("edit");
    expect(edits).toHaveLength(1);
    expect(edits[0].content).toContain("Z");
  });

  it("flushPending posts the pending save", () => {
    const { handle, view } = mountWithDoc();
    handle.applyViewState(null);
    view.dispatch({ selection: { anchor: 5 } });
    expect(posted("view-state-save")).toHaveLength(0);
    handle.flushPending();
    const saves = posted("view-state-save");
    expect(saves).toHaveLength(1);
    expect(saves[0].state.head).toBe(5);
  });

  it("a fold partly overlapping a fenced block and a table widget restores and unfoldAll recovers", async () => {
    const content = [
      "# Mixed",
      "",
      "intro paragraph",
      "",
      "```js",
      "const a = 1;",
      "const b = 2;",
      "```",
      "",
      "middle paragraph",
      "",
      "| h1 | h2 |",
      "| --- | --- |",
      "| a | b |",
      "| c | d |",
      "",
      "outro paragraph",
    ].join("\n");
    const { handle, view } = mountWithDoc(content);
    // Non-canonical: from inside the intro into the fence body, and from the
    // middle paragraph into the table's second body row.
    const first: [number, number] = [content.indexOf("intro") + 2, content.indexOf("const b") + 3];
    const second: [number, number] = [content.indexOf("middle") + 2, content.indexOf("| c |") + 2];
    const saved = { ...captureViewState(view.state, NATIVE_TOP_SCROLL), folds: [second, first] };
    expect(() => handle.applyViewState(saved)).not.toThrow();
    expect(folds(view)).toEqual([first, second]);
    await sleep(50); // let decorations and widgets rebuild over the folds
    expect(() => view.requestMeasure()).not.toThrow();
    unfoldAll(view);
    expect(folds(view)).toEqual([]);
    expect(view.state.doc.toString()).toBe(content);
  });

  // Skipping caret-apply on a plain reveal drops its view.focus(): focus left
  // stranded on <body> when the window regains focus goes back to the editor.
  it("window focus with focus stranded on body focuses the editor", () => {
    const { view } = mountWithDoc();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    window.dispatchEvent(new Event("focus"));
    expect(view.hasFocus).toBe(true);
  });

  it("window focus never steals focus from a focused control", () => {
    const { view } = mountWithDoc();
    const input = document.createElement("input");
    container.appendChild(input);
    input.focus();
    expect(document.activeElement).toBe(input);
    window.dispatchEvent(new Event("focus"));
    expect(document.activeElement).toBe(input);
    expect(view.hasFocus).toBe(false);
  });

  it("becoming visible in a focused window with focus on body focuses the editor", () => {
    const { view } = mountWithDoc();
    (document.activeElement as HTMLElement | null)?.blur();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setVisibility("hidden");
    expect(view.hasFocus).toBe(false);
    setVisibility("visible");
    expect(view.hasFocus).toBe(true);
  });

  it("becoming visible while another pane owns window focus does not focus the editor", () => {
    const { view } = mountWithDoc();
    (document.activeElement as HTMLElement | null)?.blur();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const focus = vi.spyOn(view, "focus");
    setVisibility("hidden");
    setVisibility("visible");
    expect(focus).not.toHaveBeenCalled();
    expect(view.hasFocus).toBe(false);
  });

  it("never touches the webview state bag", async () => {
    const setState = vi.fn();
    vi.stubGlobal("acquireVsCodeApi", () => ({ setState, getState: () => ({}), postMessage }));
    const { handle, view } = mountWithDoc();
    handle.applyViewState(savedState());
    view.dispatch({ selection: { anchor: 3 } });
    handle.flushPending();
    await sleep(500);
    expect(posted("view-state-save").length).toBeGreaterThan(0);
    expect(patchPersistedState).not.toHaveBeenCalled();
    expect(setState).not.toHaveBeenCalled();
  });
});
