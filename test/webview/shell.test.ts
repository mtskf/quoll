// @vitest-environment happy-dom

import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHostSessionCore,
  type HostSessionEvent,
  type HostSessionState,
} from "../../src/extension/session/host-session-core.js";
import { sessionNoticeText } from "../../src/extension/session/session-notice.js";
import * as fmtIndex from "../../src/markdown/format/index.js";
import {
  buildAliveMessage,
  type HostToWebview,
  MAX_CONTENT_LENGTH,
  PROTOCOL_VERSION,
} from "../../src/shared/protocol.js";
import { EDITOR_PREF_CSS_VARS, editorPrefToCssValue } from "../../src/webview/cm/editor-prefs.js";
import { proseLintEnabled } from "../../src/webview/cm/lint/index.js";
import { pendingPasteOperations } from "../../src/webview/cm/paste/paste-operation.js";
// Static, not a per-test `await import`: the module graph is cold on the first
// test, and loading it inside that test's 5 s budget timed it out under CPU
// load — the abandoned body then resumed into the NEXT test's mount and posted
// a second `ready` there. Collection-time loading is untimed. vi.mock below is
// hoisted above this import, so host.js is still mocked.
import { attachTeardownListeners, mountShell } from "../../src/webview/shell.js";
import { HEAVY_FIXTURE_TIMEOUT_MS } from "../shared/heavy-fixture-timeout.js";
import { firePasteAt, IMAGE_FILE } from "./helpers/clipboard-double.js";
import { createFakeLocks, installFakeLocks } from "./helpers/fake-locks.js";
import { MemoryStorage } from "./helpers/memory-storage.js";

// shell.ts integration tests (post C3 React-free shell). Replaces the
// React-era app.test.ts + persistence.test.ts. The shell mounts as a
// plain DOM-level call — no React, no act(), no StrictMode.

const subscribers: Array<(message: HostToWebview) => void> = [];
const sequence: string[] = [];
const postMessage = vi.fn((m: unknown) => {
  const tagged = m as { type?: string };
  sequence.push(`post:${tagged.type ?? "unknown"}`);
});
const subscribeImpl = vi.fn((handler: (message: HostToWebview) => void) => {
  sequence.push("subscribe");
  subscribers.push(handler);
  return () => {
    const i = subscribers.indexOf(handler);
    if (i >= 0) {
      subscribers.splice(i, 1);
    }
  };
});

vi.mock("../../src/webview/host.js", () => ({
  getHost: () => ({ postMessage }),
  subscribeToHost: (handler: (message: HostToWebview) => void) => subscribeImpl(handler),
  readPersistedState: () => ({}),
  patchPersistedState: () => {},
}));

let container: HTMLElement | null = null;
let handle: { dispose(): void } | null = null;
// Fresh per test: text that one test's page keeps must not reach the next one.
let local: MemoryStorage;
let session: MemoryStorage;
let removeLocks: () => void;

beforeEach(() => {
  subscribers.length = 0;
  sequence.length = 0;
  postMessage.mockReset();
  subscribeImpl.mockClear();
  subscribeImpl.mockImplementation((h: (message: HostToWebview) => void) => {
    sequence.push("subscribe");
    subscribers.push(h);
    return () => {
      const i = subscribers.indexOf(h);
      if (i >= 0) {
        subscribers.splice(i, 1);
      }
    };
  });
  postMessage.mockImplementation((m: unknown) => {
    const tagged = m as { type?: string };
    sequence.push(`post:${tagged.type ?? "unknown"}`);
  });
  local = new MemoryStorage();
  session = new MemoryStorage();
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => local);
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => session);
  removeLocks = installFakeLocks(createFakeLocks());
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (handle) {
    handle.dispose();
    handle = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  // Defensive: even though each timer-using test wraps its body in
  // try/finally + vi.useRealTimers, keep an unconditional cleanup
  // here as belt-and-suspenders. Matches editor.test.ts's afterEach
  // pattern.
  vi.useRealTimers();
  vi.restoreAllMocks();
  removeLocks();
  document.documentElement.classList.remove("dark-theme", "light-theme", "hc-theme");
});

// vitest fails a timed-out test but cannot cancel its body, so the body resumes
// at its next await after afterEach has torn this mount down — by then the
// module-level helpers (deliver, mountedView, container) drive the NEXT test's
// mount. A long-running body advances timers through the returned
// advanceTimers, which throws once this mount is no longer the live one —
// before advancing (so a stale call cannot move the next test's fake clock) and
// after (so a body already mid-advance stops on resume) — and so a stale body
// stops before its next step can touch another test.
async function mount(
  opts: { resourceBaseUri?: string; place?: string; takeFocus?: boolean } = {}
): Promise<{ advanceTimers(ms: number): Promise<void> }> {
  const own = mountShell(container as HTMLElement, {
    nonce: "test-nonce",
    place: "local",
    name: "notes/a.md",
    ...opts,
  });
  handle = own;
  const assertLive = () => {
    if (handle !== own) {
      throw new Error("stale test body: its mount was torn down");
    }
  };
  return {
    async advanceTimers(ms) {
      assertLive();
      await vi.advanceTimersByTimeAsync(ms);
      assertLive();
    },
  };
}

function buildDocument(
  overrides: Partial<Extract<HostToWebview, { type: "document" }>> = {}
): HostToWebview {
  return {
    protocol: PROTOCOL_VERSION,
    type: "document",
    content: "",
    docVersion: 1,
    themeKind: "light",
    canWrite: true,
    eol: "\n",
    externalEpoch: 0,
    epochGeneration: 1,
    // A host that has received every Edit posted so far.
    settledEditId: Math.max(0, ...editMessages().map((m) => m.editId)),
    ...overrides,
  };
}

function deliver(message: HostToWebview): void {
  for (const handler of subscribers) {
    handler(message);
  }
}

function mountedView(): EditorView {
  const mountEl = (container as HTMLElement).querySelector(".quoll-editor") as HTMLElement;
  const view = EditorView.findFromDOM(mountEl);
  if (!view) {
    throw new Error("EditorView not found via findFromDOM");
  }
  return view;
}

// The whole text the mounted view shows.
function viewText(): string {
  return mountedView().state.doc.toString();
}

type PostedEdit = { type?: string; content: string; baseDocVersion: number; editId: number };

// Every Edit posted to the host so far, in post order.
function editMessages(): PostedEdit[] {
  return postMessage.mock.calls.map(([m]) => m as PostedEdit).filter((m) => m.type === "edit");
}

// The same trail as [content, baseDocVersion] pairs.
function editPairs(): Array<[string, number]> {
  return editMessages().map((m) => [m.content, m.baseDocVersion]);
}

// A keystroke at the end of the document / a Backspace there.
function typeAtEnd(text: string): void {
  const view = mountedView();
  view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
}

function deleteAtEnd(): void {
  const view = mountedView();
  view.dispatch({ changes: { from: view.state.doc.length - 1, to: view.state.doc.length } });
}

function noticeCount(selector = ".quoll-resync-notice"): number {
  if (container === null) {
    throw new Error("container is gone — the notice count would be vacuous");
  }
  return container.querySelectorAll(selector).length;
}

describe("shell — Ready handshake ordering", () => {
  it("subscribes to host before posting ready", async () => {
    await mount();
    expect(sequence[0]).toBe("subscribe");
    expect(sequence).toContain("post:ready");
    expect(sequence.indexOf("subscribe")).toBeLessThan(sequence.indexOf("post:ready"));
  });

  it("posts ready exactly once (no StrictMode double-mount)", async () => {
    await mount();
    const readyCount = sequence.filter((s) => s === "post:ready").length;
    expect(readyCount).toBe(1);
  });
});

describe("shell — stale Document drop at ingress", () => {
  it("drops a stale Document without re-seeding the editor", async () => {
    // The shell no longer parses (C8), so the old "markdownToProseMirror not
    // called" spy is now vacuous (it is never called for fresh OR stale docs).
    // Pin the load-bearing property directly: a stale Document
    // (docVersion < displayed) must NOT change the editor's displayed content.
    // A direct sliceDoc() comparison — NOT an applyDocument call-spy — is
    // required: applyDocument is reachable via other paths (e.g. a `ready`
    // reseed) so a call-spy could false-pass.
    await mount();
    deliver(buildDocument({ docVersion: 5, content: "current", canWrite: true }));
    deliver(buildDocument({ docVersion: 2, content: "STALE", canWrite: true }));
    const view = EditorView.findFromDOM(container?.querySelector(".quoll-editor") as HTMLElement);
    expect(view?.state.sliceDoc()).toBe("current"); // stale (v2 < v5) ignored — unchanged
  });
});

describe("shell — S3b epoch-bounded acceptance ordering", () => {
  const readDoc = (): string | undefined =>
    EditorView.findFromDOM(
      container?.querySelector(".quoll-editor") as HTMLElement
    )?.state.sliceDoc();

  it("still drops a stale SAME-generation Document (ordering holds within one generation)", async () => {
    await mount();
    deliver(
      buildDocument({ docVersion: 5, content: "current", externalEpoch: 2, epochGeneration: 111 })
    );
    deliver(
      buildDocument({ docVersion: 2, content: "STALE", externalEpoch: 1, epochGeneration: 111 })
    );
    expect(readDoc()).toBe("current"); // same generation, lower version → dropped
  });

  it("(e) adopts a lower-version Document from a NEW generation, end-to-end through the reducer", async () => {
    // The reducer's inlined copy of the stale guard must ALSO adopt (via the
    // `adopt` flag) — otherwise state.docVersion stays high and the NEXT
    // same-generation Document is stale-dropped at the shell, leaving the webview
    // permanently deaf. Prove the reducer adopted docVersion 1 by delivering a
    // follow-up B Document at v2 and asserting it lands (v2 > adopted 1).
    await mount();
    deliver(
      buildDocument({ docVersion: 10, content: "A", externalEpoch: 0, epochGeneration: 111 })
    );
    deliver(buildDocument({ docVersion: 1, content: "B", externalEpoch: 0, epochGeneration: 222 }));
    expect(readDoc()).toBe("B"); // identity transition adopted despite v1 < v10
    deliver(
      buildDocument({ docVersion: 2, content: "B2", externalEpoch: 1, epochGeneration: 222 })
    );
    // If the reducer had NOT adopted v1, state.docVersion would be 10 and this
    // v2 Document would be stale-dropped at the shell → still "B".
    expect(readDoc()).toBe("B2");
  });

  it("(g) surfaces ONE resync-storm notice when identity transitions cluster", async () => {
    await mount();
    // Seed + three generation changes (3 identity transitions) within the window.
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 3 }));
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 4 }));
    await Promise.resolve(); // storm renders one microtask late (a discard wins the frame)
    const notices = container?.querySelectorAll(".quoll-resync-notice");
    expect(notices?.length).toBe(1);
    expect(notices?.[0].textContent).toContain("has repeatedly re-synced this document");
    // Latched: a further transition does not add a second notice.
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 5 }));
    await Promise.resolve();
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
    // Dismiss empties the slot — but the CONTAINER stays (it is the live region).
    const notice = container?.querySelector(".quoll-resync-notice") as HTMLElement;
    (notice.querySelector(".quoll-resync-notice-dismiss") as HTMLButtonElement).click();
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
    expect(container?.querySelectorAll(".quoll-notice-host").length).toBe(1);
    // The once-per-session latch OUTLIVES the dismiss: a later transition must
    // not resurrect the storm notice.
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 6 }));
    await Promise.resolve();
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
  });

  it("mounts an empty live-region notice slot before anything is announced", async () => {
    // W3C ARIA22: a live region inserted at the same moment as its text is not
    // reliably announced. The container must pre-exist and stay empty.
    await mount();
    // `aria-atomic` belongs to the same contract: happy-dom cannot verify actual
    // announcement, so pinning the attributes is the only mechanism available —
    // and an unpinned one silently drops out of this test's detection boundary.
    const host = container?.querySelector(".quoll-notice-host");
    expect(host).not.toBeNull();
    expect(host?.getAttribute("role")).toBe("status");
    expect(host?.getAttribute("aria-atomic")).toBe("true");
    expect(host?.childElementCount).toBe(0);
  });

  it("shows NO resync-storm notice for a single identity transition", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
  });

  it("forwards the Document's externalEpoch VALUE, not just its presence", async () => {
    // Pins the wire→applyDocument `snapshot.externalEpoch` BY VALUE. Every
    // other `externalEpoch` field in this file is inert with respect to that
    // field: those cases turn on a generation change (isIdentityTransition
    // reads generation only) or on docVersion ordering, so the epoch value could
    // be forwarded as a constant and they would all stay green. S3b's foldsOkAck
    // (the display path) is the first reader of the epoch VALUE, which is what
    // makes the gap load-bearing — hence a fold-refusal is the probe.
    // Revert-check: pin the `snapshot.externalEpoch` shell.ts hands to
    // applyDocument to a constant 0 → the incoming epoch matches the recorded one on the
    // same generation, the ok-ack folds, and the doc keeps "sxy" instead of
    // reseeding to "sx".
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({
          docVersion: 1,
          content: "s",
          canWrite: true,
          externalEpoch: 0,
          epochGeneration: 11,
        })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffers "sxy" — the editor is AHEAD
      expect(readDoc()).toBe("sxy");
      // Another writer produced byte-identical "sx": SAME generation, epoch 0→1.
      // Content-equal but foreign, so it is a reseed, not our ack.
      deliver(
        buildDocument({
          docVersion: 2,
          content: "sx",
          canWrite: true,
          externalEpoch: 1,
          epochGeneration: 11,
        })
      );
      expect(readDoc()).toBe("sx");
    } finally {
      vi.useRealTimers();
    }
  });

  // The drop arm these cover is the one place the webview THROWS AWAY bytes the
  // user typed: a foreign writer advanced the epoch, so the held pre-ack buffer
  // mirrors the host's external-wins policy instead of replaying over it. The
  // reseed carries addToHistory.of(false), so Undo cannot bring them back — which
  // is why a devtools-only console.warn was not an acceptable record.
  it("surfaces ONE visible notice when a same-generation epoch advance discards pending input", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffers "sxy" — pre-ack, stamped {epoch 0, gen 11}
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      // A foreign writer's bytes land: SAME generation, epoch 0→1 → the buffer is
      // discarded rather than replayed over them.
      deliver(
        buildDocument({ docVersion: 2, content: "external", externalEpoch: 1, epochGeneration: 11 })
      );
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].textContent).toContain("discarded pending edits");
      expect(shown?.[0].classList.contains("quoll-notice-discard")).toBe(true);
      expect(readDoc()).toBe("external"); // external-wins, unchanged by the notice
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies for input still inside the debounce window (the cancelPendingFlush capture path)", async () => {
    // The OTHER route into the drop arm, and the one a flush-first test cannot
    // reach: a keystroke typed <300 ms before a foreign Document arrives is
    // captured by applyDocument's cancelPendingFlush(), stamped with the OLD
    // identity, and then dropped on the drain. No Edit was ever posted here.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "z" } });
      // NO timer advance — the flush is still pending.
      deliver(
        buildDocument({ docVersion: 2, content: "external", externalEpoch: 1, epochGeneration: 11 })
      );
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].textContent).toContain("discarded pending edits");
      expect(readDoc()).toBe("external");
      // The discarded keystroke must not be posted later either.
      vi.advanceTimersByTime(300);
      const posted = postMessage.mock.calls
        .map(([m]) => m as { type?: string; content?: string })
        .filter((m) => m.type === "edit");
      expect(posted.some((m) => m.content === "sz")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aggregates a repeat discard into the notice already shown, and re-shows after dismiss", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const typeTwice = (a: string, b: string): void => {
        const view = mountedView();
        view.dispatch({ changes: { from: view.state.doc.length, insert: a } });
        vi.advanceTimersByTime(300); // posts — in flight
        view.dispatch({ changes: { from: view.state.doc.length, insert: b } });
        vi.advanceTimersByTime(300); // buffers — pre-ack
      };
      typeTwice("x", "y");
      deliver(
        buildDocument({ docVersion: 2, content: "e1", externalEpoch: 1, epochGeneration: 11 })
      );
      const first = container?.querySelector(".quoll-resync-notice") as HTMLElement;
      expect(first).not.toBeNull();
      // A SECOND discard while the notice is on screen → aggregated: SAME element.
      // Re-rendering an identical notice would read as a new, second loss.
      typeTwice("a", "b");
      deliver(
        buildDocument({ docVersion: 3, content: "e2", externalEpoch: 2, epochGeneration: 11 })
      );
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(first); // not re-created
      // Dismiss → the slot empties; a NEW discard shows it again (no session latch).
      (first.querySelector(".quoll-resync-notice-dismiss") as HTMLButtonElement).click();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      typeTwice("c", "d");
      deliver(
        buildDocument({ docVersion: 4, content: "e3", externalEpoch: 3, epochGeneration: 11 })
      );
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces ONE notice when a foreign epoch advance discards an Edit still in flight", async () => {
    // The sibling test above holds a BUFFER as well; this one holds only the
    // in-flight Edit (the debounce fired, nothing typed after), which is the path
    // that was silent end-to-end.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight, nothing buffered
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      deliver(
        buildDocument({ docVersion: 2, content: "external", externalEpoch: 1, epochGeneration: 11 })
      );
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].textContent).toContain("discarded pending edits");
      expect(shown?.[0].classList.contains("quoll-notice-discard")).toBe(true);
      expect(readDoc()).toBe("external");
      // The lost bytes are not smuggled back on the next keystroke either.
      view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
      vi.advanceTimersByTime(300);
      const posted = postMessage.mock.calls
        .map(([m]) => m as { type?: string; content?: string })
        .filter((m) => m.type === "edit");
      expect(posted.filter((m) => m.content === "sx").length).toBe(1); // posted once, never replayed
      expect(posted.some((m) => m.content === "external!")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows NO notice when the foreign write lands exactly the user's newest bytes", async () => {
    // The ordered-holders case end-to-end: the buffer holds "sxy" (newest), the
    // in-flight Edit holds the ancestor "sx", and the foreign Document carries
    // "sxy". The buffer is still dropped — it must be — but the user's text is
    // all there, so a notice would be a false alarm. This is the exact sequence
    // two reviewers measured against a per-holder disjunction.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffers "sxy" — the newest local bytes
      deliver(
        buildDocument({ docVersion: 2, content: "sxy", externalEpoch: 1, epochGeneration: 11 })
      );
      await Promise.resolve();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      expect(readDoc()).toBe("sxy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows NO notice when a pagehide flush is echoed back by the host", async () => {
    // The flush() variant of the same shape: flush force-posts "sxy" while "sx"
    // is in flight and RETAINS the buffer, so both holders hold "sxy" under a
    // stale stamp. `pagehide` is the trigger the file's existing teardown-flush
    // test uses.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } }); // in the debounce window
      window.dispatchEvent(new Event("pagehide")); // → flushPending → sync.flush()
      deliver(
        buildDocument({ docVersion: 2, content: "sxy", externalEpoch: 1, epochGeneration: 11 })
      );
      await Promise.resolve();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      expect(readDoc()).toBe("sxy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows NO notice when the host reposts different bytes on the SAME lineage", async () => {
    // The shape the host's stale / no-op repost arm produces routinely.
    // `resyncLiveVersion` (host-session-core) bumps `externalEpoch` only on a
    // genuine foreign advance, so a repost carries the SAME epoch and generation:
    // the lineage never moved, and the claim this notice makes ("something else
    // won, your bytes are not in the document") is not in evidence.
    // The view holds the in-flight Edit, so the Document FOLDS: the local bytes
    // stay on screen (and keep a carrier) and nothing is announced.
    // No longer a single-conjunct pin for the loss judgement — the view keeps
    // the bytes, so both of its conjuncts are false. The case that rests on the
    // SUPERSESSION conjunct alone is the readonly repost, which always reseeds:
    // the "the flip is silent" assertion of "shows ONE hold notice on blur…" in
    // the readonly-hold describe.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight, nothing buffered
      deliver(
        buildDocument({ docVersion: 2, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      await Promise.resolve();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      expect(readDoc()).toBe("sx"); // no rewind: the view keeps the local bytes
    } finally {
      vi.useRealTimers();
    }
  });

  it("the flush window no longer forks", async () => {
    // `flush()` force-posts while an Edit is in flight and keeps the buffer. The
    // earlier Edit's own ack then does not carry the bytes now in flight — but
    // the view shows the newest held bytes, so the ack FOLDS instead of
    // reseeding the view back to it, and a keystroke typed in that window
    // descends from the bytes in flight instead of branching off a rewound view.
    // (This test used to pin the fork as an ACCEPTED RESIDUAL: `readDoc()` was
    // "sxz" and the "y" was overwritten on disk with no notice.)
    // The SILENCE is unchanged, and still for the same reason: no lineage moved.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(
        buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 })
      );
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts "sx" — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } }); // in the debounce window
      window.dispatchEvent(new Event("pagehide")); // flush force-posts "sxy", keeps the buffer
      // The FIRST Edit's ack, same lineage. The view shows the held "sxy", so
      // it is folded — no rewind — and the drain replays "sxy" at the new base.
      deliver(
        buildDocument({ docVersion: 2, content: "sx", externalEpoch: 0, epochGeneration: 11 })
      );
      expect(readDoc()).toBe("sxy");
      // The user types on that view: the result DESCENDS from "sxy".
      view.dispatch({ changes: { from: view.state.doc.length, insert: "z" } });
      vi.advanceTimersByTime(300); // "sxy" is in flight, so "sxyz" only BUFFERS
      // The replayed Edit's ack, on the SAME lineage: folded again, and the
      // drain posts the buffered "sxyz" forward.
      deliver(
        buildDocument({ docVersion: 3, content: "sxy", externalEpoch: 0, epochGeneration: 11 })
      );
      await Promise.resolve();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      // MEASURED: the debounced post, the flush force-post, the retained
      // buffer's replay at the acked base, then the descendant.
      expect(editPairs()).toEqual([
        ["sx", 1],
        ["sxy", 1],
        ["sxy", 2],
        ["sxyz", 3],
      ]);
      expect(readDoc()).toBe("sxyz"); // every keystroke is still there
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows NO discard notice when a reseed discards nothing", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 }));
    // Foreign epoch advance with NO pending local input — nothing to discard.
    deliver(
      buildDocument({ docVersion: 2, content: "external", externalEpoch: 1, epochGeneration: 11 })
    );
    await Promise.resolve();
    expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
  });

  it("never inserts the storm notice — not even transiently — when a discard coincides", async () => {
    // Asserting only the FINAL state would pass even with the microtask deferral
    // deleted (storm inserted, then replaced by discard). Record the mutations so
    // a broken priority rule is actually red.
    //
    // ⚠️ The observer callback must ACCUMULATE: awaiting a microtask delivers the
    // pending records to the callback and EMPTIES the queue, so a
    // `new MutationObserver(() => {})` plus a post-await `takeRecords()` reads
    // empty and the discard assertion below fails against a CORRECT
    // implementation. Collect in the callback, then fold in the leftovers.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 3 }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300);
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffer held, stamped {gen 3}
      const addedClasses: string[] = [];
      const collect = (records: MutationRecord[]): void => {
        for (const record of records) {
          for (const node of Array.from(record.addedNodes)) {
            if (node instanceof HTMLElement) {
              addedClasses.push(node.className);
            }
          }
        }
      };
      const observer = new MutationObserver(collect);
      observer.observe(container as Node, { childList: true, subtree: true });
      // The 4th transition crosses the storm threshold AND supersedes the buffer.
      deliver(buildDocument({ docVersion: 1, content: "t", externalEpoch: 0, epochGeneration: 4 }));
      await Promise.resolve(); // let the deferred storm render run (or decline to)
      collect(observer.takeRecords()); // anything the callback has not drained yet
      observer.disconnect();
      expect(addedClasses.some((c) => c.includes("quoll-notice-storm"))).toBe(false);
      expect(addedClasses.some((c) => c.includes("quoll-notice-discard"))).toBe(true);
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].textContent).toContain("discarded pending edits");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a later discard REPLACES a storm notice already on screen", async () => {
    // The sibling test above only exercises null → "discard". This one pins the
    // OTHER direction of the shared slot: "storm" → "discard". Without it,
    // widening showNotice's aggregation guard from `noticeKind === kind` to
    // `noticeKind !== null` — the reading "never overwrite a filled slot" — keeps
    // the whole file green while leaving the user looking at the weaker storm
    // wording ("some may not have been saved") at the moment a loss is certain.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 3 }));
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 4 }));
      await Promise.resolve(); // the storm renders one microtask late
      const stormNotice = container?.querySelector(".quoll-resync-notice") as HTMLElement;
      expect(stormNotice).not.toBeNull();
      expect(stormNotice.classList.contains("quoll-notice-storm")).toBe(true);
      // Now produce a real discard while that storm notice still holds the slot.
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffer held, stamped {gen 4}
      deliver(
        buildDocument({ docVersion: 2, content: "external", externalEpoch: 1, epochGeneration: 4 })
      );
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].classList.contains("quoll-notice-discard")).toBe(true);
      expect(shown?.[0].textContent).toContain("discarded pending edits");
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a tagged error when the deferred storm render throws", async () => {
    // The render runs in a microtask, so a throw escapes as an UNATTRIBUTED
    // uncaught error — indistinguishable from the intentional discard-priority
    // decline beside it. The `[quoll]` tag is the whole point (same treatment as
    // edit-sync's onLocalEditDiscarded call site).
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 3 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const createElement = vi.spyOn(document, "createElement").mockImplementation((): never => {
      throw new Error("boom");
    });
    try {
      // Queues the deferred storm render; the microtask below is what throws.
      deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 4 }));
      await Promise.resolve();
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]?.[0])).toContain("[quoll]");
    } finally {
      createElement.mockRestore();
      errors.mockRestore();
    }
  });

  it("does not render a deferred storm notice after the shell is disposed", async () => {
    await mount();
    // Hold the slot itself: dispose() detaches `main`, so ANY query rooted at
    // `container` or `document` reads 0 whether or not the guard works — that is
    // exactly the vacuous assertion this test exists to avoid. The detached host
    // still receives children when the guard is missing, so assert on it.
    const host = container?.querySelector(".quoll-notice-host") as HTMLElement;
    expect(host).not.toBeNull();
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 1 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 2 }));
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 3 }));
    // The 4th transition queues the deferred storm render...
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 4 }));
    // ...and the webview is torn down before the microtask runs.
    handle?.dispose();
    handle = null; // afterEach must not dispose twice
    await Promise.resolve();
    expect(host.childElementCount).toBe(0);
  });
});

// Edits typed while the document was writable, and never applied by the host,
// survive a readonly flip in edit-sync's replay buffer — but they are off screen
// (a `canWrite: false` Document reseeds) and gone if the editor closes. The
// teardown-precursor flush is where the user is told, once per readonly episode.
describe("shell — readonly hold notice", () => {
  const holdNotices = (): NodeListOf<Element> | undefined =>
    container?.querySelectorAll(".quoll-resync-notice.quoll-notice-hold");
  const postedEdits = (): Array<{ type?: string; content?: string }> =>
    postMessage.mock.calls
      .map(([m]) => m as { type?: string; content?: string })
      .filter((m) => m.type === "edit");
  // Writable seed "s"; post "sx" (in flight); buffer "sxy"; then the host goes
  // readonly on the SAME lineage with content "s" — the view is reseeded to it.
  const holdThenReadonly = (): void => {
    deliver(buildDocument({ docVersion: 1, content: "s" }));
    bufferThenReadonly({ docVersion: 2, content: "s" });
    expect(mountedView().state.sliceDoc()).toBe("s");
  };
  // The hold half on its own, for a document that is already seeded: post one
  // keystroke (in flight), buffer a second, then deliver `readonlyDoc` with
  // write withdrawn. The caller keeps it on the lineage the buffer was typed on.
  const bufferThenReadonly = (
    readonlyDoc: Partial<Extract<HostToWebview, { type: "document" }>>
  ): void => {
    const view = mountedView();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    vi.advanceTimersByTime(300); // posts — in flight
    view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
    vi.advanceTimersByTime(300); // buffers
    deliver(buildDocument({ ...readonlyDoc, canWrite: false }));
  };
  const dismissNotice = (): void => {
    container!.querySelector<HTMLButtonElement>(".quoll-resync-notice-dismiss")!.click();
  };

  it("shows ONE hold notice on blur, latched for the episode, and replays on re-grant", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      holdThenReadonly();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0); // the flip is silent
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      const first = holdNotices()?.[0] as HTMLElement;
      expect(first).toBeDefined();
      expect(first.textContent).toContain("became read-only");
      // The wording promises a RETRY, never durability.
      expect(first.textContent).toContain("will retry");
      window.dispatchEvent(new Event("blur"));
      expect(holdNotices()?.length).toBe(1);
      expect(holdNotices()?.[0]).toBe(first); // not re-created
      // Dismissed stays dismissed: a hold is a state, and blur fires constantly.
      (first.querySelector(".quoll-resync-notice-dismiss") as HTMLButtonElement).click();
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      // Nothing was posted under readonly; the re-grant replays the held bytes.
      expect(postedEdits().map((m) => m.content)).toEqual(["sx"]);
      deliver(buildDocument({ docVersion: 2, content: "s", canWrite: true }));
      expect(postedEdits().map((m) => m.content)).toEqual(["sx", "sxy"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second episode's hold aggregated into the notice still on screen spends the latch", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      holdThenReadonly();
      window.dispatchEvent(new Event("blur"));
      const first = holdNotices()?.[0] as HTMLElement;
      expect(first).toBeDefined();
      // Episode 1 ends: re-grant replays, the host acks. The notice is NOT dismissed.
      deliver(buildDocument({ docVersion: 2, content: "s", canWrite: true }));
      expect(postedEdits().map((m) => m.content)).toEqual(["sx", "sxy"]);
      deliver(buildDocument({ docVersion: 3, content: "sxy", canWrite: true }));
      expect(holdNotices()?.[0]).toBe(first);
      // Episode 2: a fresh hold, announced into the slot that already says it.
      // (Typed bytes must differ from the readonly content, or the hold is
      // silent by the "host already carries these bytes" rule.)
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "p" } });
      vi.advanceTimersByTime(300); // posts — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "q" } });
      vi.advanceTimersByTime(300); // buffers
      deliver(buildDocument({ docVersion: 4, content: "sxy", canWrite: false }));
      window.dispatchEvent(new Event("blur"));
      expect(holdNotices()?.length).toBe(1);
      expect(holdNotices()?.[0]).toBe(first); // aggregated, not re-created
      // Aggregated counts as shown: dismissed stays dismissed.
      dismissNotice();
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a discard REPLACES a hold notice already on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      holdThenReadonly();
      window.dispatchEvent(new Event("blur"));
      expect(holdNotices()?.length).toBe(1);
      // Foreign bytes land while still readonly: the held buffer's lineage lost.
      deliver(
        buildDocument({ docVersion: 3, content: "external", canWrite: false, externalEpoch: 1 })
      );
      const shown = container?.querySelectorAll(".quoll-resync-notice");
      expect(shown?.length).toBe(1);
      expect(shown?.[0].classList.contains("quoll-notice-discard")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hold declined behind a discard is shown once the discard is dismissed", async () => {
    // The discard on screen is about an EARLIER loss; it says nothing about the
    // edits now held. Declining the hold must not use up its one announcement.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts — in flight
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // buffers
      deliver(buildDocument({ docVersion: 2, content: "external", externalEpoch: 1 }));
      const discard = container?.querySelector(".quoll-resync-notice") as HTMLElement;
      expect(discard.classList.contains("quoll-notice-discard")).toBe(true);
      // New edits on the new lineage, then readonly — a hold, behind that notice.
      bufferThenReadonly({ docVersion: 3, content: "external", externalEpoch: 1 });
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("blur"));
      expect(holdNotices()?.length).toBe(0);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(discard); // untouched
      dismissNotice();
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0); // no push on dismiss
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(holdNotices()?.length).toBe(1);
      // Shown now, so the episode's latch is spent: dismissed stays dismissed.
      dismissNotice();
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a hold REPLACES a storm notice already on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 1 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 2 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 3 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 4 }));
      await Promise.resolve(); // the storm renders one microtask late
      const storm = container?.querySelector(".quoll-resync-notice") as HTMLElement;
      expect(storm.classList.contains("quoll-notice-storm")).toBe(true);
      bufferThenReadonly({ docVersion: 2, content: "s", epochGeneration: 4 });
      window.dispatchEvent(new Event("blur"));
      // The hold names specific edits at risk; the storm only says some may be.
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(holdNotices()?.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a storm does NOT replace a hold notice already on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 1 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 2 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 3 }));
      bufferThenReadonly({ docVersion: 2, content: "s", epochGeneration: 3 });
      window.dispatchEvent(new Event("blur"));
      const hold = holdNotices()?.[0] as HTMLElement;
      expect(hold).toBeDefined();
      // Settle the hold first — re-grant replays it, the host acks — so the
      // transition below supersedes nothing: with bytes still held it would
      // raise a DISCARD, and the slot would change for a different reason.
      deliver(buildDocument({ docVersion: 2, content: "s", epochGeneration: 3 }));
      expect(postedEdits().map((m) => m.content)).toEqual(["sx", "sxy"]);
      deliver(buildDocument({ docVersion: 3, content: "sxy", epochGeneration: 3 }));
      // The transition that crosses the storm threshold.
      deliver(buildDocument({ docVersion: 3, content: "sxy", epochGeneration: 4 }));
      await Promise.resolve(); // the storm's deferred render runs — and is declined
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(hold);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a storm does NOT replace an unsaved notice already on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 1 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 2 }));
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 3 }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts — in flight
      // The host repeats the base the Edit was posted on: a refusal.
      deliver(buildDocument({ docVersion: 1, content: "s", epochGeneration: 3 }));
      const unsaved = container?.querySelector(".quoll-resync-notice") as HTMLElement;
      expect(unsaved.classList.contains("quoll-notice-unsaved")).toBe(true);
      // Settle the refused Edit first — blur retries it, the host acks — so the
      // transition below supersedes nothing (see the hold sibling above).
      window.dispatchEvent(new Event("blur"));
      expect(postedEdits().map((m) => m.content)).toEqual(["sx", "sx"]);
      deliver(buildDocument({ docVersion: 2, content: "sx", epochGeneration: 3 }));
      // The transition that crosses the storm threshold.
      deliver(buildDocument({ docVersion: 2, content: "sx", epochGeneration: 4 }));
      await Promise.resolve(); // the storm's deferred render runs — and is declined
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(unsaved);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unsaved does NOT replace a hold notice already on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      holdThenReadonly();
      window.dispatchEvent(new Event("blur"));
      const hold = holdNotices()?.[0] as HTMLElement;
      expect(hold).toBeDefined();
      // Re-grant replays the held bytes; the host then repeats that base: a refusal.
      deliver(buildDocument({ docVersion: 2, content: "s" }));
      expect(postedEdits().map((m) => m.content)).toEqual(["sx", "sxy"]);
      deliver(buildDocument({ docVersion: 2, content: "s" }));
      expect(mountedView().state.sliceDoc()).toBe("sxy"); // refused, so kept on screen
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(hold);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows NO notice for a programmatic change under a readonly document", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s", canWrite: false }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      window.dispatchEvent(new Event("blur"));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new Event("blur"));
      expect(container?.querySelectorAll(".quoll-resync-notice").length).toBe(0);
      expect(postedEdits()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Fired as BOTH the Ctrl and the Meta variant: happy-dom's platform detection
  // is not deterministic, and exactly one of them matches `Mod-j`.
  const pressCodexChord = (): void => {
    const view = mountedView();
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "j", code: "KeyJ", ...mod }),
        "editor"
      );
    }
  };
  const handoffsPosted = (): number =>
    postMessage.mock.calls.filter(
      ([m]) => (m as { type?: string }).type === "codex-context-handoff"
    ).length;

  it("an unsynced handoff shows a notice and posts nothing; a later synced one clears it", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      pressCodexChord(); // flushes → Edit in flight, never acked
      expect(postedEdits().map((m) => m.content)).toEqual(["sx"]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(container?.querySelector(".quoll-notice-handoff-unsynced")).not.toBeNull();
      expect(handoffsPosted()).toBe(0);
      deliver(buildDocument({ docVersion: 2, content: "sx" })); // the ack, late
      pressCodexChord();
      await vi.advanceTimersByTimeAsync(0);
      expect(handoffsPosted()).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unsynced handoff is declined under a loss notice, and says so in the console", async () => {
    await mount();
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts — in flight
      deliver(buildDocument({ docVersion: 1, content: "s" })); // a refusal → `unsaved`
      const unsaved = container?.querySelector(".quoll-notice-unsaved");
      expect(unsaved).not.toBeNull();
      pressCodexChord(); // view ahead, nothing on its way → unsynced at once
      await vi.advanceTimersByTimeAsync(0);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(unsaved);
      expect(handoffsPosted()).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("handoff not sent"));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a synced handoff posts and leaves a loss notice on screen", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      const view = mountedView();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300); // posts — in flight
      deliver(buildDocument({ docVersion: 1, content: "s" })); // a refusal → `unsaved`
      const unsaved = container?.querySelector(".quoll-notice-unsaved");
      expect(unsaved).not.toBeNull();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
      vi.advanceTimersByTime(300); // the retry
      deliver(buildDocument({ docVersion: 2, content: "sxy" })); // acked
      pressCodexChord(); // synced: only its own notice kind is its to clear
      await vi.advanceTimersByTimeAsync(0);
      expect(handoffsPosted()).toBe(1);
      expect(container?.querySelector(".quoll-resync-notice")).toBe(unsaved);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The host does not answer Edits one-to-one: the ack of an EARLIER Edit, a stale
// repost, a refusal of the Edit in flight and a Document produced before the
// host judged it all arrive as "our lineage, not the bytes in flight". None of
// them may rewind the view behind bytes this
// webview still holds, and those bytes must keep a carrier until the host has
// them — otherwise the next keystroke forks off the rewound view and the fork is
// what reaches disk.
describe("shell — own-lineage Documents never rewind un-acked bytes", () => {
  // The view after every Document delivered through `drive`.
  const views: string[] = [];
  // Whether the caret sat at the document end after each of those deliveries.
  // The text alone cannot show a rewind that is repaired inside ONE delivery (a
  // reseed back to the host's bytes, then the drain's view advance): the view
  // ends up identical. The caret does not — a reseed clamps it to the shorter
  // document and the advance leaves it BEFORE the restored bytes.
  const caretAtEnd: boolean[] = [];
  beforeEach(() => {
    views.length = 0;
    caretAtEnd.length = 0;
  });
  const drive = (message: HostToWebview): void => {
    deliver(message);
    views.push(viewText());
    const { state } = mountedView();
    caretAtEnd.push(state.selection.main.head === state.doc.length);
  };
  // A keystroke at the end with the caret following it, as real typing does.
  const typeWithCaret = (text: string): void => {
    typeAtEnd(text);
    const view = mountedView();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  };
  const neverShrank = (): boolean =>
    views.every((v, i) => i === 0 || v.length >= views[i - 1].length);

  // The REAL host reducer (host-session-core is pure) behind a minimal
  // executor: a TextDocument stand-in, one apply at a time, Documents queued in
  // post order. The webview under test is the real shell; only the VS Code
  // plumbing between the two is stood in for.
  function realHost(seed: string) {
    const core = createHostSessionCore(
      { uriString: "file:///t.md", fsPath: "/t.md" },
      {
        mintEpochGeneration: () => 11,
      }
    );
    let state: HostSessionState = core.initialState(1);
    const doc: { version: number; content: string; eol: "\n" | "\r\n" } = {
      version: 1,
      content: seed,
      eol: "\n",
    };
    let canWrite = true;
    let saved = seed;
    let taken = 0;
    let applying: { content: string; pre: string } | null = null;
    const out: HostToWebview[] = [];
    const toasts: string[] = [];
    const run = (event: HostSessionEvent): void => {
      const r = core.transition(state, event);
      state = r.state;
      for (const e of r.effects) {
        if (e.type === "postDocument") {
          out.push(
            buildDocument({
              docVersion: e.docVersion,
              content: doc.content,
              eol: doc.eol,
              canWrite,
              externalEpoch: e.externalEpoch,
              epochGeneration: e.epochGeneration,
              settledEditId: e.settledEditId,
            })
          );
        } else if (e.type === "applyEdit") {
          applying = { content: e.content, pre: doc.content };
        } else if (e.type === "showError") {
          toasts.push(sessionNoticeText(e.notice));
        }
      }
    };
    const host = {
      toasts,
      disk: () => doc.content,
      save() {
        saved = doc.content;
      },
      saved: () => saved,
      changeEol() {
        const previous = doc.version;
        doc.content = doc.content.replace(/\r?\n/g, "\r\n");
        doc.eol = "\r\n";
        doc.version++;
        run({ type: "documentChanged", documentVersion: doc.version, lineageSince: previous });
      },
      setCanWrite(v: boolean) {
        canWrite = v;
      },
      // Another writer replaced the document's text: the version advances and
      // no lineage covers it.
      externalWrite(content: string, eol: "\n" | "\r\n" = "\n") {
        doc.content = content;
        doc.eol = eol;
        doc.version++;
        run({ type: "documentChanged", documentVersion: doc.version, lineageSince: null });
      },
      ready() {
        run({ type: "ready", documentVersion: doc.version, lineageSince: null });
      },
      // The panel became visible again: an unsolicited repost.
      visible() {
        run({ type: "viewStateVisible", documentVersion: doc.version, lineageSince: null });
      },
      // Edits the webview has posted that the host has not been handed yet.
      unread: () => editMessages().length - taken,
      // The next posted Edit never arrived (its postMessage threw).
      lose() {
        taken++;
      },
      // Hand the next posted Edit to the host.
      receive() {
        const e = editMessages()[taken];
        if (!e) {
          throw new Error("no unread edit");
        }
        taken++;
        run({
          type: "edit",
          baseDocVersion: e.baseDocVersion,
          editId: e.editId,
          content: e.content,
          documentVersion: doc.version,
          canWrite,
          currentContent: doc.content,
          lineageSince: null,
        });
      },
      // Settle the apply in flight.
      settle(kind: "ok" | "refused" = "ok") {
        const a = applying;
        if (!a) {
          throw new Error("nothing applying");
        }
        applying = null;
        if (kind === "ok" && a.content !== doc.content) {
          doc.content = a.content;
          doc.version++;
        }
        run({
          type: "applyEditSettled",
          outcome: { kind },
          settledVersion: doc.version,
          canWrite,
          currentContent: doc.content,
          preApplyContent: a.pre,
        });
      },
      // Deliver every queued message to the webview, in order.
      pump() {
        while (out.length > 0) {
          drive(out.shift() as HostToWebview);
        }
      },
      // Run host and webview to quiescence.
      quiesce() {
        for (let i = 0; i < 50; i++) {
          if (applying) {
            host.settle();
          } else if (host.unread() > 0) {
            host.receive();
          } else if (out.length > 0) {
            host.pump();
          } else {
            return;
          }
        }
        throw new Error("did not quiesce");
      },
    };
    return host;
  }

  async function start(seed: string) {
    vi.useFakeTimers();
    await mount();
    const host = realHost(seed);
    host.ready();
    host.pump();
    expect(viewText()).toBe(seed);
    return host;
  }

  it("saves unsafe text, reloads authoritative bytes, changes EOL and retains a refused correction", async () => {
    const host = await start("seed");
    typeAtEnd("\n[x](javascript:1)");
    vi.advanceTimersByTime(300);
    host.quiesce();
    host.save();
    const saved = "seed\n[x](javascript:1)";
    expect(host.saved()).toBe(saved);
    expect(viewText()).toBe(saved);
    expect(noticeCount()).toBe(0);
    host.ready();
    host.pump();
    expect(viewText()).toBe(saved);
    host.changeEol();
    host.ready();
    host.pump();
    typeAtEnd(" correction");
    vi.advanceTimersByTime(300);
    expect(editMessages().at(-1)?.content).toBe("seed\r\n[x](javascript:1) correction");
    host.receive();
    host.settle("refused");
    host.pump();
    expect(viewText()).toBe(`${saved} correction`);
    expect(host.disk()).toBe("seed\r\n[x](javascript:1)");
    expect(noticeCount(".quoll-notice-discard")).toBe(0);
    expect(noticeCount(".quoll-notice-unsaved")).toBe(1);
  });

  it("successive unsafe edits settle and save, then an ordinary external edit needs no discard notice", async () => {
    const host = await start("seed");
    for (const addition of [
      "\n[x](javascript:1)",
      "\n![x](data:image/png,x)",
      "\n---\ntitle: unfinished",
    ]) {
      const expected = viewText() + addition;
      typeAtEnd(addition);
      vi.advanceTimersByTime(300);
      expect(editMessages().at(-1)?.content).toBe(expected);
      host.quiesce();
      host.save();
      expect(host.saved()).toBe(expected);
      expect(viewText()).toBe(expected);
      expect(noticeCount()).toBe(0);
    }
    host.externalWrite("external X");
    host.pump();
    expect(viewText()).toBe("external X");
    expect(noticeCount()).toBe(0);
  });

  // A transport failure keeps the visible draft in edit-sync until retry or resync.
  async function startWithFailedSend() {
    const host = await start("a\nb");
    postMessage.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type === "edit") {
        throw new Error("transport failed");
      }
    });
    typeAtEnd("x");
    vi.advanceTimersByTime(300);
    host.lose();
    expect(viewText()).toBe("a\nbx");
    expect(container?.querySelector(".quoll-banner.error")).not.toBeNull();
    return host;
  }

  it("an unsent draft replaced by an external write is announced exactly once", async () => {
    const host = await startWithFailedSend();
    expect(noticeCount(".quoll-notice-discard")).toBe(0);
    host.externalWrite("theirs");
    host.pump();
    expect(viewText()).toBe("theirs");
    expect(noticeCount(".quoll-notice-discard")).toBe(1);
  });

  it("a throwing discard notifier does not stop the replacing Document from landing", async () => {
    const host = await startWithFailedSend();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const realSetAttribute = Element.prototype.setAttribute;
    // showNotice builds the dismiss button with this exact attribute, so this
    // throws from inside the notifier and nowhere else.
    const setAttribute = vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (
      this: Element,
      name: string,
      value: string
    ) {
      if (name === "aria-label" && value === "Dismiss") {
        throw new Error("notice boom");
      }
      realSetAttribute.call(this, name, value);
    });
    try {
      host.externalWrite("theirs");
      expect(() => host.pump()).not.toThrow();
      expect(viewText()).toBe("theirs");
      // The reducer received the `document` (it clears sendFailure) — the
      // view and the reducer did not diverge.
      expect(container?.querySelector(".quoll-banner.error")).toBeNull();
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
      expect(consoleError).toHaveBeenCalledWith(
        "[quoll] onLocalEditDiscarded threw",
        expect.any(Error)
      );
    } finally {
      setAttribute.mockRestore();
      consoleError.mockRestore();
    }
  });

  describe("Copy draft on the discard notice", () => {
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn<(text: string) => Promise<void>>();
    beforeEach(() => {
      writeText.mockReset();
      writeText.mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
    });
    afterEach(() => {
      if (clipboardBefore) {
        Object.defineProperty(navigator, "clipboard", clipboardBefore);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    });

    const copyButtons = (): HTMLButtonElement[] =>
      Array.from(
        (container as HTMLElement).querySelectorAll<HTMLButtonElement>(".quoll-copy-draft")
      );
    const copyButton = (): HTMLButtonElement => {
      const [button] = copyButtons();
      if (!button) {
        throw new Error("no Copy draft button");
      }
      return button;
    };
    // Let the clipboard promise's settle handlers run (promises are not faked).
    const settled = async (): Promise<void> => {
      await Promise.resolve();
      await Promise.resolve();
    };
    function deferred() {
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }
    async function startWithReplacedDraft() {
      const host = await startWithFailedSend();
      host.externalWrite("theirs");
      host.pump();
      expect(viewText()).toBe("theirs");
      return host;
    }
    function replaceSecondDraft(host: ReturnType<typeof realHost>): void {
      typeAtEnd("y");
      vi.advanceTimersByTime(300);
      host.lose();
      expect(viewText()).toBe("theirsy");
      host.externalWrite("theirs again");
      host.pump();
      expect(viewText()).toBe("theirs again");
    }

    it("copies exactly the replaced draft and then reads Copied", async () => {
      await startWithReplacedDraft();
      const notice = (container as HTMLElement).querySelector(".quoll-notice-discard");
      expect(notice?.querySelectorAll(".quoll-copy-draft").length).toBe(1);
      const button = copyButton();
      expect(button.textContent).toBe("Copy draft");
      // The dismiss control stays the last thing in the notice.
      expect(notice?.lastElementChild?.classList.contains("quoll-resync-notice-dismiss")).toBe(
        true
      );
      button.click();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("a\nbx");
      await settled();
      expect(button.textContent).toBe("Copied");
    });

    it("a second replaced draft reuses the notice and its one button, which now copies the second draft", async () => {
      const host = await startWithReplacedDraft();
      const notice = (container as HTMLElement).querySelector(".quoll-notice-discard");
      const button = copyButton();
      button.click();
      await settled();
      expect(button.textContent).toBe("Copied");
      replaceSecondDraft(host);
      expect((container as HTMLElement).querySelector(".quoll-notice-discard")).toBe(notice);
      expect(copyButtons()).toEqual([button]);
      // "Copied" was about the first draft; it must not claim the second one.
      expect(button.textContent).toBe("Copy draft");
      button.click();
      expect(writeText).toHaveBeenLastCalledWith("theirsy");
    });

    it("says that the earlier draft is gone once another one replaced it, until dismissed", async () => {
      const text = () =>
        (container as HTMLElement).querySelector(".quoll-notice-discard span")?.textContent;
      const gone = "earlier drafts are no longer available";
      const host = await startWithReplacedDraft();
      expect(text()).not.toContain(gone);
      replaceSecondDraft(host);
      expect(text()).toContain(gone);
      (
        (container as HTMLElement).querySelector(".quoll-resync-notice-dismiss") as HTMLElement
      ).click();
      // The dismissed draft was given up knowingly: the next loss is a first one.
      typeAtEnd("z");
      vi.advanceTimersByTime(300);
      host.lose();
      host.externalWrite("theirs at last");
      host.pump();
      expect(text()).toContain("discarded pending edits");
      expect(text()).not.toContain(gone);
    });

    it("the same draft lost twice is still there to copy, so nothing is called gone", async () => {
      const host = await startWithReplacedDraft();
      // Type the first draft again, over the text that replaced it.
      host.externalWrite("a\nb");
      host.pump();
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      host.lose();
      host.externalWrite("theirs again");
      host.pump();
      const notice = (container as HTMLElement).querySelector(".quoll-notice-discard");
      expect(notice?.textContent).not.toContain("no longer available");
      copyButton().click();
      expect(writeText).toHaveBeenLastCalledWith("a\nbx");
    });

    it("dismiss clears the draft before a later loss", async () => {
      const host = await startWithReplacedDraft();
      const first = copyButton();
      (
        (container as HTMLElement).querySelector(".quoll-resync-notice-dismiss") as HTMLElement
      ).click();
      expect(noticeCount()).toBe(0);
      replaceSecondDraft(host);
      expect(copyButtons()).toHaveLength(1);
      expect(copyButton()).not.toBe(first);
      copyButton().click();
      expect(writeText).toHaveBeenLastCalledWith("theirsy");
    });

    it("reads Copy failed when the clipboard refuses, without an unhandled rejection", async () => {
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        await startWithReplacedDraft();
        const refusal = new Error("denied");
        writeText.mockRejectedValue(refusal);
        const button = copyButton();
        button.click();
        await settled();
        expect(button.textContent).toBe("Copy failed");
        expect(consoleWarn).toHaveBeenCalledWith("[quoll] copy draft failed", refusal);
        // A clipboard API that is missing altogether reads the same way.
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
        button.textContent = "";
        expect(() => button.click()).not.toThrow();
        expect(button.textContent).toBe("Copy failed");
        vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it.each(["resolve", "reject"] as const)(
      "a copy of the first draft that settles (%s) after a second draft arrived does not label the second",
      async (outcome) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const host = await startWithReplacedDraft();
        const first = deferred();
        writeText.mockReturnValueOnce(first.promise);
        const button = copyButton();
        button.click();
        replaceSecondDraft(host);
        expect(button.textContent).toBe("Copy draft");
        if (outcome === "resolve") {
          first.resolve();
        } else {
          first.reject(new Error("late"));
        }
        await settled();
        expect(button.textContent).toBe("Copy draft");
      }
    );

    it("two clicks on one draft: a late rejection of the first does not undo the second's Copied", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await startWithReplacedDraft();
      const first = deferred();
      writeText.mockReturnValueOnce(first.promise);
      const button = copyButton();
      button.click();
      button.click(); // resolves
      await settled();
      expect(button.textContent).toBe("Copied");
      first.reject(new Error("late"));
      await settled();
      expect(button.textContent).toBe("Copied");
    });
  });

  describe("against the real host reducer", () => {
    // Against the REAL host, no legitimate own-lineage flow may read as
    // foreign: a discard notice in any of these columns means a Document
    // carried content the webview failed to recognise as its own state.
    afterEach(() => {
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
    });

    it("a buffer held after a failed send is not announced as discarded when the external write differs in line endings only", async () => {
      const host = await startWithFailedSend();
      host.externalWrite("a\r\nbx", "\r\n");
      host.pump();
      expect(viewText()).toBe("a\nbx");
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
    });

    it("a buffer held after a failed send is not announced as discarded by a readonly Document, and reaches the host on re-grant", async () => {
      const host = await start("s");
      let failNextEdit = true;
      postMessage.mockImplementation((m: unknown) => {
        if (failNextEdit && (m as { type?: string }).type === "edit") {
          failNextEdit = false;
          throw new Error("channel closed");
        }
      });
      typeAtEnd("x");
      vi.advanceTimersByTime(300); // the send throws: "sx" stays buffered
      host.lose();
      expect(host.unread()).toBe(0);
      expect(container?.querySelector(".quoll-banner.error")).not.toBeNull();
      host.setCanWrite(false);
      host.visible();
      host.pump();
      expect(viewText()).toBe("s"); // a readonly Document always shows the host's bytes
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
      host.setCanWrite(true);
      host.visible();
      host.pump();
      host.quiesce();
      expect(host.disk()).toBe("sx");
      expect(viewText()).toBe("sx");
    });

    it("flush window: a keystroke typed after a force-post the host answers with a STALE repost still reaches disk", async () => {
      const host = await start("s");
      typeWithCaret("x");
      vi.advanceTimersByTime(300); // E1 "sx"
      typeWithCaret("y");
      window.dispatchEvent(new Event("pagehide")); // E2 "sxy", force-posted
      host.receive(); // E1 accepted
      host.settle(); // ack v2 "sx"
      host.pump();
      typeWithCaret("z");
      vi.advanceTimersByTime(300);
      host.receive(); // E2 carries base 1 → stale repost of v2 "sx"
      host.pump();
      host.quiesce();
      vi.advanceTimersByTime(300);
      host.quiesce();
      expect(host.disk()).toBe("sxyz");
      expect(viewText()).toBe("sxyz");
      expect(neverShrank()).toBe(true);
      // No Document rewound the view even transiently: the caret never left
      // the end of the typed bytes.
      // [revert: make viewHoldsUnackedEdit return false → the ack reseeds and
      // the drain repairs the text, but the caret is left behind]
      expect(caretAtEnd.length).toBeGreaterThan(2);
      expect(caretAtEnd.slice(1)).not.toContain(false);
      expect(noticeCount()).toBe(0);
    });

    it("flush window: a force-post STASHED behind the write lock converges without a rewind", async () => {
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      typeAtEnd("y");
      window.dispatchEvent(new Event("pagehide"));
      host.receive(); // E1 accepted, lock held
      host.receive(); // E2 stashed
      typeAtEnd("z");
      vi.advanceTimersByTime(300);
      host.quiesce();
      vi.advanceTimersByTime(300);
      host.quiesce();
      expect(host.disk()).toBe("sxyz");
      expect(viewText()).toBe("sxyz");
      expect(neverShrank()).toBe(true);
      expect(noticeCount()).toBe(0);
    });

    it("a host that was silent until the page paused gets each Edit once, and no more after it", async () => {
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300); // E1 "sx", which the host does not read yet
      typeAtEnd("y");
      vi.advanceTimersByTime(15_000);
      typeAtEnd("z");
      expect(viewText()).toBe("sxy"); // paused
      deliver(buildAliveMessage());
      host.quiesce();
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new Event("blur"));
      host.quiesce();
      expect(editMessages().map((m) => m.content)).toEqual(["sx", "sxy"]);
      expect(host.disk()).toBe("sxy");
      expect(viewText()).toBe("sxy");
      typeAtEnd("z");
      vi.advanceTimersByTime(300);
      host.quiesce();
      expect(host.disk()).toBe("sxyz");
      expect(noticeCount()).toBe(0);
    });

    it("an ack, the replay, a stale repost and the final ack never rewind the view", async () => {
      const host = await start("s");
      typeWithCaret("x");
      vi.advanceTimersByTime(300);
      typeWithCaret("y");
      window.dispatchEvent(new Event("blur"));
      host.receive();
      host.settle();
      host.pump(); // ack of E1 → the retained buffer is replayed
      host.receive(); // E2 is stale → repost
      host.pump();
      host.quiesce();
      expect(views.length).toBeGreaterThan(2);
      expect(views.slice(1).every((v) => v === "sxy")).toBe(true);
      // …and not transiently either (see `caretAtEnd`): a rewind repaired
      // inside one delivery leaves the same text but strands the caret.
      // [revert: make viewHoldsUnackedEdit return false → red here only]
      expect(caretAtEnd.slice(1)).not.toContain(false);
      expect(host.disk()).toBe("sxy");
      expect(noticeCount()).toBe(0);
    });

    it("a REFUSED Edit with a newer buffer behind it converges on the newest bytes", async () => {
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      typeAtEnd("y");
      vi.advanceTimersByTime(300);
      host.receive();
      host.settle("refused");
      host.quiesce();
      expect(host.toasts.length).toBe(1);
      expect(viewText()).toBe("sxy");
      expect(host.disk()).toBe("sxy");
      expect(views.slice(1).every((v) => v === "sxy")).toBe(true);
      expect(noticeCount()).toBe(0); // the newer bytes went out: nothing is left un-saved
    });

    it("a force-post drained from the stash and then REFUSED is not read as a foreign write", async () => {
      // The first Document the webview sees after posting E1 and E2 shows E1's
      // bytes with a mark that already covers E2. Those bytes are ours — E1 is
      // still in the sent list — so E2 is replayed, not discarded.
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300); // E1 "sx"
      typeAtEnd("y");
      window.dispatchEvent(new Event("pagehide")); // E2 "sxy", force-posted
      host.receive(); // E1 accepted, lock held
      host.receive(); // E2 stashed
      host.settle(); // E1 applied; the stash drains — no Document for E1
      host.settle("refused"); // first Document: (v2, "sx", settledEditId 2)
      host.pump();
      expect(viewText()).toBe("sxy");
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
      host.quiesce();
      expect(host.disk()).toBe("sxy");
      expect(viewText()).toBe("sxy");
      expect(neverShrank()).toBe(true);
    });

    it("a REFUSED Edit with nothing newer keeps its bytes on screen, is not re-posted in a loop, and retries on blur", async () => {
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      host.receive();
      host.settle("refused");
      host.pump();
      expect(host.unread()).toBe(0); // no automatic identical retry
      expect(viewText()).toBe("sx");
      expect(noticeCount(".quoll-notice-unsaved")).toBe(1);
      // No present-state claim: the notice stays up after the retry below saves.
      expect(container?.querySelector(".quoll-notice-unsaved")?.textContent).not.toContain(
        "not in the file"
      );
      host.visible(); // an unsolicited identical repost: still no loop
      host.pump();
      expect(host.unread()).toBe(0);
      expect(viewText()).toBe("sx");
      window.dispatchEvent(new Event("blur")); // a teardown signal IS a new trigger
      expect(host.unread()).toBe(1);
      host.quiesce();
      expect(host.disk()).toBe("sx");
      expect(viewText()).toBe("sx");
      expect(noticeCount(".quoll-notice-unsaved")).toBe(1); // not withdrawn by the ack
    });

    it("a readonly verdict followed by a re-grant brings the view forward and converges", async () => {
      const host = await start("D1");
      typeAtEnd("2");
      vi.advanceTimersByTime(300); // E1 "D12"
      typeAtEnd("3"); // in the debounce window
      host.setCanWrite(false);
      host.receive(); // readonly verdict
      host.pump();
      expect(viewText()).toBe("D1"); // a readonly Document always shows the host's bytes
      window.dispatchEvent(new Event("blur"));
      host.setCanWrite(true);
      host.visible();
      host.pump();
      expect(viewText()).toBe("D123"); // forward again BEFORE the replay is acked
      host.quiesce();
      expect(host.disk()).toBe("D123");
      expect(viewText()).toBe("D123");
    });

    it("a no-op flush ack does not swallow a later Edit that is still pending", async () => {
      const host = await start("s");
      typeAtEnd("q");
      deleteAtEnd();
      window.dispatchEvent(new Event("blur")); // E0 "s" — a no-op for the host
      typeAtEnd("y");
      window.dispatchEvent(new Event("blur")); // E1 "sy"
      deleteAtEnd(); // the view is back at "s", inside the debounce window
      host.receive(); // E0 → no-op repost of v1 "s"
      host.pump();
      host.quiesce();
      vi.advanceTimersByTime(300);
      host.quiesce();
      expect(viewText()).toBe("s");
      expect(host.disk()).toBe("s");
    });

    it("a keystroke in the debounce window survives a drain that is not a Document's (theme change)", async () => {
      const host = await start("s");
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      host.receive();
      host.settle("refused");
      host.pump(); // "sx" is held, not re-posted
      expect(host.unread()).toBe(0);
      typeAtEnd("y");
      deliver({ protocol: PROTOCOL_VERSION, type: "theme", themeKind: "dark" });
      expect(viewText()).toBe("sxy"); // not pulled back to the held "sx"
      vi.advanceTimersByTime(300);
      host.quiesce();
      expect(host.disk()).toBe("sxy");
      expect(viewText()).toBe("sxy");
    });
  });

  describe("scripted Document sequences", () => {
    const G11 = { externalEpoch: 0, epochGeneration: 11 } as const;
    const seedS = (): HostToWebview => buildDocument({ docVersion: 1, content: "s", ...G11 });

    async function startScripted(): Promise<void> {
      await mount();
      vi.useFakeTimers();
      drive(seedS());
    }

    it("a refusal does not outlive an identity transition", async () => {
      await startScripted();
      typeAtEnd("x");
      vi.advanceTimersByTime(300); // (sx, base 1) on generation 11
      drive(seedS()); // refusal: held, not re-posted
      expect(editPairs()).toEqual([["sx", 1]]);
      // A new host session restarts at the SAME version with the SAME text.
      drive(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 12 }));
      expect(viewText()).toBe("s");
      typeAtEnd("x"); // the same character again, in the window
      drive(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 12 }));
      expect(viewText()).toBe("sx");
      // The same (content, base) pair — but on a lineage that never answered it.
      expect(editPairs()).toEqual([
        ["sx", 1],
        ["sx", 1],
      ]);
    });

    it("a held Edit lost to a FOREIGN EPOCH is dropped and still raises the discard notice", async () => {
      await startScripted();
      typeAtEnd("x");
      vi.advanceTimersByTime(300);
      drive(seedS()); // refusal: held
      drive(
        buildDocument({ docVersion: 2, content: "FOREIGN", externalEpoch: 1, epochGeneration: 11 })
      );
      expect(viewText()).toBe("FOREIGN");
      expect(noticeCount(".quoll-notice-discard")).toBe(1);
      expect(editPairs()).toEqual([["sx", 1]]);
    });

    it("a saved Document does not make a refused correction read as foreign", async () => {
      await startScripted();
      typeAtEnd("x");
      vi.advanceTimersByTime(300); // A = E(1, sx): the host applies it
      typeAtEnd("!");
      window.dispatchEvent(new Event("blur")); // B = E(1, sx!): stashed, then saved
      // The host settles B with its authoritative bytes.
      drive(buildDocument({ docVersion: 2, content: "sx!", ...G11 }));
      deleteAtEnd(); // the user fixes the draft: "sx"…
      typeAtEnd("c"); // …"sxc"
      vi.advanceTimersByTime(300); // C = E(2, sxc)
      typeAtEnd("?");
      vi.advanceTimersByTime(300); // buffered "sxc?"
      // C is refused: the host reposts its real document, B.
      drive(buildDocument({ docVersion: 2, content: "sx!", ...G11 }));
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
      expect(viewText()).toBe("sxc?");
      expect(editPairs().at(-1)).toEqual(["sxc?", 2]);
    });

    it("a long-delayed ack of an early Edit is not treated as foreign, however many posts followed", async () => {
      await startScripted();
      typeAtEnd("1");
      vi.advanceTimersByTime(300); // E(1, s1) — applied, its ack is delayed
      for (let i = 0; i < 33; i++) {
        typeAtEnd(String.fromCharCode(97 + (i % 26)));
        window.dispatchEvent(new Event("blur")); // 33 distinct force-posts, no Document
      }
      const newest = viewText();
      drive(buildDocument({ docVersion: 2, content: "s1", ...G11 }));
      expect(noticeCount(".quoll-notice-discard")).toBe(0);
      expect(viewText()).toBe(newest);
      expect(editPairs().at(-1)).toEqual([newest, 2]);
    });
  });
});

// The host has paths that deliver FOREIGN bytes without an epoch advance
// (host-session-core's own ACCEPTED RESIDUALs: an unobserved settle, a failed
// settlement transition). The webview recognises such a Document by content —
// the version advanced and the text is neither the host's last text nor an Edit
// this webview posted — and treats it like a counted foreign write: the view
// takes the host's bytes, held bytes are dropped, and the loss is announced.
describe("shell — a same-epoch foreign write wins and the discarded bytes are announced", () => {
  const G11 = { externalEpoch: 0, epochGeneration: 11 } as const;
  const unrecognised = (): HostToWebview =>
    buildDocument({ docVersion: 2, content: "X", settledEditId: 1, ...G11 });

  async function startSeeded(): Promise<void> {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "s", ...G11 }));
  }

  it("a lone in-flight Edit is discarded, not re-posted over the foreign content", async () => {
    await startSeeded();
    typeAtEnd("x");
    vi.advanceTimersByTime(300); // E(1, sx)
    deliver(unrecognised());
    expect(viewText()).toBe("X");
    expect(editPairs()).toEqual([["sx", 1]]);
    expect(noticeCount(".quoll-notice-discard")).toBe(1);
  });

  it("an in-flight Edit plus a keystroke in the debounce window are discarded together", async () => {
    await startSeeded();
    typeAtEnd("x");
    vi.advanceTimersByTime(300); // E(1, sx)
    typeAtEnd("y"); // in the window
    deliver(unrecognised());
    expect(viewText()).toBe("X");
    expect(editPairs()).toEqual([["sx", 1]]);
    expect(noticeCount(".quoll-notice-discard")).toBe(1);
  });

  it("an Edit held after a refusal is discarded, and the discard replaces the unsaved notice", async () => {
    await startSeeded();
    typeAtEnd("x");
    vi.advanceTimersByTime(300); // E(1, sx)
    deliver(buildDocument({ docVersion: 1, content: "s", ...G11 })); // a refusal repeating the base: held
    expect(editPairs()).toEqual([["sx", 1]]);
    expect(noticeCount(".quoll-notice-unsaved")).toBe(1);
    deliver(unrecognised());
    expect(viewText()).toBe("X");
    expect(editPairs()).toEqual([["sx", 1]]);
    expect(noticeCount(".quoll-notice-discard")).toBe(1);
    expect(noticeCount(".quoll-notice-unsaved")).toBe(0);
  });
});

describe("shell — theme toggles <html> classList", () => {
  it("dark theme → html has dark-theme class", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, themeKind: "dark" }));
    expect(document.documentElement.classList.contains("dark-theme")).toBe(true);
    expect(document.documentElement.classList.contains("light-theme")).toBe(false);
  });

  it("theme message flips classes without a new Document", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, themeKind: "dark" }));
    deliver({ protocol: PROTOCOL_VERSION, type: "theme", themeKind: "light" });
    expect(document.documentElement.classList.contains("light-theme")).toBe(true);
    expect(document.documentElement.classList.contains("dark-theme")).toBe(false);
  });

  it("both HC kinds collapse to .hc-theme (never .light-theme) — the robustness fix", async () => {
    await mount();
    // HC Black arrives as a Document seed …
    deliver(buildDocument({ docVersion: 1, themeKind: "hc-dark" }));
    expect(document.documentElement.classList.contains("hc-theme")).toBe(true);
    expect(document.documentElement.classList.contains("dark-theme")).toBe(false);
    expect(document.documentElement.classList.contains("light-theme")).toBe(false);
    // … and HC Light arrives as a live theme flip — still .hc-theme, not .light-theme.
    deliver({ protocol: PROTOCOL_VERSION, type: "theme", themeKind: "hc-light" });
    expect(document.documentElement.classList.contains("hc-theme")).toBe(true);
    expect(document.documentElement.classList.contains("light-theme")).toBe(false);
  });

  // The React-era useEffect with [state.theme] dep ran on mount even when
  // the theme had not changed. The vanilla shell applies initialState's
  // theme class at mount time so this never silently regresses.
  it("initialState theme class is applied at mount (before any host message)", async () => {
    await mount();
    // initialState.theme === "dark" → dark-theme is set on <html> from
    // mount, BEFORE any Document arrives.
    expect(document.documentElement.classList.contains("dark-theme")).toBe(true);
  });

  it("same-theme first Document leaves the class set (initial-apply at mount survives same-theme Document)", async () => {
    await mount();
    // initialState.theme === "dark"; first Document also "dark". The
    // dispatch-time syncTheme short-circuits on prev===next, so the
    // initial-apply at mount must carry the class.
    deliver(buildDocument({ docVersion: 1, themeKind: "dark" }));
    expect(document.documentElement.classList.contains("dark-theme")).toBe(true);
    expect(document.documentElement.classList.contains("light-theme")).toBe(false);
  });
});

describe("shell — raw HTML seeds inert (parse-warning coupling retired)", () => {
  const RAW = "<div>raw</div>\n\nbody";
  it("seeds raw HTML verbatim with no blocking banner", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: RAW, canWrite: true, themeKind: "dark" }));
    const bannerHost = container?.querySelector(".quoll-banner-host") as HTMLElement;
    // (1) No "Save anyway" warning banner, no parse-error banner.
    expect(bannerHost.querySelector("button")).toBeNull();
    expect(bannerHost.textContent ?? "").not.toContain("could not be parsed");
    // (2) The editor actually seeded the raw bytes VERBATIM — not a banner-only
    //     check (Codex r3 #1: a banner-only assertion would still pass if
    //     applyDocument were dropped). Read the mounted CM doc directly.
    const view = EditorView.findFromDOM(container?.querySelector(".quoll-editor") as HTMLElement);
    expect(view?.state.sliceDoc()).toBe(RAW);
  });
});

describe("shell — banner host is the editor's preceding sibling (renders above, not beside)", () => {
  // The save-policy banner must occupy TOP chrome, not a left-hand row item.
  // `main` is a `flex-direction: column` stack (styles.css), so DOM order IS
  // visual order: the banner host must precede the .quoll-editor mount inside
  // <main>. This pins the shell.ts append order (bannerHost before mountEditor)
  // that the column CSS relies on. Real-pixel "above vs beside" is a browser
  // smoke (happy-dom does no layout); this pins the structural half.
  it("appends .quoll-banner-host before .quoll-editor within <main>", async () => {
    await mount();
    const main = container?.querySelector("main") as HTMLElement;
    const bannerHost = main.querySelector(".quoll-banner-host") as HTMLElement;
    const editor = main.querySelector(".quoll-editor") as HTMLElement;
    expect(bannerHost).not.toBeNull();
    expect(editor).not.toBeNull();
    // Both are direct children of <main> and the banner precedes the editor.
    expect(bannerHost.parentElement).toBe(main);
    expect(editor.parentElement).toBe(main);
    const children = Array.from(main.children);
    expect(children.indexOf(bannerHost)).toBeLessThan(children.indexOf(editor));
  });
});

describe("shell — save-flush", () => {
  const saveFlush = (requestId: string): void => {
    deliver({ protocol: PROTOCOL_VERSION, type: "save-flush", requestId });
  };
  // Posted message types in post order (edits and acks only).
  const trail = (): string[] =>
    postMessage.mock.calls
      .map(([m]) => (m as { type?: string }).type ?? "")
      .filter((t) => t === "edit" || t === "save-flush-done");

  it("flushes the pending Edit, then acks only once the host has settled it", async () => {
    // Removing shell.ts's `case "save-flush"` leaves the Edit sitting in the
    // debounce and never acks — both assertions below go red.
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      typeAtEnd("x"); // debounce pending: nothing posted yet
      expect(trail()).toEqual([]);
      saveFlush("7");
      await vi.advanceTimersByTimeAsync(0);
      expect(editMessages().map((m) => m.content)).toEqual(["sx"]);
      expect(trail()).toEqual(["edit"]); // in flight, not yet acked
      deliver(buildDocument({ docVersion: 2, content: "sx" })); // the host's ack
      await vi.advanceTimersByTimeAsync(0);
      expect(trail()).toEqual(["edit", "save-flush-done"]);
      expect(postMessage).toHaveBeenLastCalledWith({
        protocol: PROTOCOL_VERSION,
        type: "save-flush-done",
        requestId: "7",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("acks at once, with no new Edit, when nothing is pending", async () => {
    await mount();
    vi.useFakeTimers();
    try {
      deliver(buildDocument({ docVersion: 1, content: "s" }));
      saveFlush("8");
      await vi.advanceTimersByTimeAsync(0);
      expect(trail()).toEqual(["save-flush-done"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shell — format-document routing", () => {
  it("routes a format-document message to editor.runFormatDocument", async () => {
    // Reverting shell.ts's `case "format-document"` leaves the doc unformatted →
    // this assertion goes red. Uses the real editor (the formatter is pure string
    // logic, no layout), using the shared findFromDOM harness.
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n1. b\n" }));

    const mountEl = (container as HTMLElement).querySelector(".quoll-editor") as HTMLElement;
    const view = EditorView.findFromDOM(mountEl);
    if (!view) {
      throw new Error("EditorView not found via findFromDOM");
    }
    expect(view.state.doc.toString()).toBe("1. a\n1. b\n");

    deliver({ protocol: PROTOCOL_VERSION, type: "format-document" });

    expect(view.state.doc.toString()).toBe("1. a\n2. b\n");
    // A format that changed the document says nothing.
    expect(noticeCount()).toBe(0);
  });
});

describe("shell — format-document feedback", () => {
  const formatDocument = (): void => {
    deliver({ protocol: PROTOCOL_VERSION, type: "format-document" });
  };
  const notice = (): HTMLElement => {
    const el = (container as HTMLElement).querySelector<HTMLElement>(".quoll-resync-notice");
    if (!el) {
      throw new Error("no notice on screen");
    }
    return el;
  };

  it("says no changes were needed on an already-formatted document", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n2. b\n" }));
    formatDocument();
    expect(noticeCount()).toBe(1);
    expect(notice().textContent).toContain("no changes were needed");
    expect(notice().textContent).not.toContain("failed");
    expect(notice().classList.contains("quoll-notice-format-unchanged")).toBe(true);
    expect(viewText()).toBe("1. a\n2. b\n");
  });

  it("says the document is read-only when it is", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n1. b\n", canWrite: false }));
    formatDocument();
    expect(notice().textContent).toContain("read-only");
    expect(notice().classList.contains("quoll-notice-format-readonly")).toBe(true);
    expect(viewText()).toBe("1. a\n1. b\n");
  });

  it("says the result would exceed the size limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "a" }));
    vi.spyOn(fmtIndex, "formatDocumentEdits").mockReturnValue([
      { from: 0, to: 0, insert: "x".repeat(MAX_CONTENT_LENGTH + 1) },
    ]);
    formatDocument();
    expect(notice().textContent).toContain("size limit");
    expect(notice().classList.contains("quoll-notice-format-too-large")).toBe(true);
    expect(viewText()).toBe("a");
  });

  it("a failure is reported without claiming that nothing was changed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n" }));
    vi.spyOn(fmtIndex, "formatDocumentEdits").mockImplementation(() => {
      throw new Error("boom");
    });
    formatDocument();
    expect(notice().classList.contains("quoll-notice-format-failed")).toBe(true);
    expect(notice().textContent).toContain("Format Document failed");
    // "failed" also covers a dispatch that threw after updating the document.
    expect(notice().textContent).not.toContain("nothing was changed");
  });

  it("a successful format clears an earlier format notice", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n2. b\n" }));
    formatDocument();
    expect(noticeCount(".quoll-notice-format-unchanged")).toBe(1);
    typeAtEnd("1. c\n");
    formatDocument();
    expect(viewText()).toBe("1. a\n2. b\n3. c\n");
    expect(noticeCount()).toBe(0);
  });

  it("a newer format result replaces an older one", async () => {
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n2. b\n" }));
    formatDocument();
    expect(noticeCount(".quoll-notice-format-unchanged")).toBe(1);
    deliver(buildDocument({ docVersion: 2, content: "1. a\n2. b\n", canWrite: false }));
    formatDocument();
    expect(noticeCount()).toBe(1);
    expect(noticeCount(".quoll-notice-format-readonly")).toBe(1);
  });

  it("never displaces a loss notice, and a successful format does not clear one", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "s", externalEpoch: 0, epochGeneration: 11 }));
    typeAtEnd("z"); // still in the debounce window when the foreign write lands
    deliver(
      buildDocument({
        docVersion: 2,
        content: "1. a\n2. b\n",
        externalEpoch: 1,
        epochGeneration: 11,
      })
    );
    const discard = notice();
    expect(discard.classList.contains("quoll-notice-discard")).toBe(true);
    formatDocument(); // unchanged — declined behind the discard
    expect(noticeCount()).toBe(1);
    expect(notice()).toBe(discard);
    typeAtEnd("1. c\n");
    formatDocument(); // formatted — clears format notices only
    expect(viewText()).toBe("1. a\n2. b\n3. c\n");
    expect(notice()).toBe(discard);
  });

  // The discard above is the top rank, so nothing could displace it anyway. The
  // three weaker loss kinds are where the format kinds' rank actually decides.
  // Each test puts `loss` on screen over a document Format Document would leave
  // alone, then: a result that changes nothing is declined, and one that does
  // format clears nothing.
  const expectFormatLeaves = (loss: HTMLElement): void => {
    const before = viewText();
    formatDocument(); // changes nothing — declined behind the loss notice
    expect(viewText()).toBe(before);
    expect(noticeCount()).toBe(1);
    expect(notice()).toBe(loss);
    typeAtEnd("1. z\n");
    formatDocument(); // formatted — clears format notices only
    expect(viewText()).not.toBe(`${before}1. z\n`);
    expect(noticeCount()).toBe(1);
    expect(notice()).toBe(loss);
  };

  it("never displaces an unsaved notice, and a successful format does not clear it", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n" }));
    typeAtEnd("2. b\n");
    vi.advanceTimersByTime(300); // posts — in flight
    // The host repeats the base the Edit was posted on: a refusal.
    deliver(buildDocument({ docVersion: 1, content: "1. a\n" }));
    const unsaved = notice();
    expect(unsaved.classList.contains("quoll-notice-unsaved")).toBe(true);
    expectFormatLeaves(unsaved);
  });

  it("never displaces a hold notice, and a successful format does not clear it", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n" }));
    typeAtEnd("2. b\n");
    vi.advanceTimersByTime(300); // posts — in flight
    typeAtEnd("3. c\n");
    vi.advanceTimersByTime(300); // buffers
    deliver(buildDocument({ docVersion: 2, content: "1. a\n", canWrite: false }));
    window.dispatchEvent(new Event("blur"));
    const hold = notice();
    expect(hold.classList.contains("quoll-notice-hold")).toBe(true);
    formatDocument(); // read-only — declined behind the hold
    expect(notice()).toBe(hold);
    // Re-grant: the held bytes are replayed and acked; the notice stays.
    deliver(buildDocument({ docVersion: 2, content: "1. a\n" }));
    deliver(buildDocument({ docVersion: 3, content: "1. a\n2. b\n3. c\n" }));
    expect(notice()).toBe(hold);
    expectFormatLeaves(hold);
  });

  it("never displaces a storm notice, and a successful format does not clear it", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "1. a\n", epochGeneration: 1 }));
    deliver(buildDocument({ docVersion: 1, content: "1. a\n", epochGeneration: 2 }));
    deliver(buildDocument({ docVersion: 1, content: "1. a\n", epochGeneration: 3 }));
    deliver(buildDocument({ docVersion: 1, content: "1. a\n", epochGeneration: 4 }));
    await Promise.resolve(); // the storm renders one microtask late
    const storm = notice();
    expect(storm.classList.contains("quoll-notice-storm")).toBe(true);
    expectFormatLeaves(storm);
  });
});

describe("shell — format-command routing", () => {
  it("routes a format-command message to the editor and marks the selection", async () => {
    // The webview end of the `quoll.format` chord path: message arm -> the
    // editor handle -> a real CodeMirror transaction producing bold markers.
    // The host end is pinned by test/extension/e2e/format-command-dispatch.test.ts,
    // which explains (at its top) why it deliberately stops at the wire instead
    // of asserting document text.
    // Reverting shell.ts's `case "format-command"` leaves "word" unmarked.
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "word\n" }));

    const mountEl = (container as HTMLElement).querySelector(".quoll-editor") as HTMLElement;
    const view = EditorView.findFromDOM(mountEl);
    if (!view) {
      throw new Error("EditorView not found via findFromDOM");
    }
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    // Stub the guard's input rather than calling view.focus(): a real focus()
    // fires a selectionchange that happy-dom flushes back through CodeMirror's
    // DOMObserver mid-test. Same technique (and reason) as
    // test/webview/inline/cm-inline-formatting-run-command.test.ts.
    Object.defineProperty(view, "hasFocus", { get: () => true, configurable: true });

    deliver({ protocol: PROTOCOL_VERSION, type: "format-command", action: "bold" });

    expect(view.state.doc.toString()).toBe("**word**\n");
    // The post back to the host is edit-sync's debounced job (300 ms), pinned by
    // test/webview/cm-edit-sync.test.ts for every doc change — not re-asserted
    // here, where a timer wait would only add flake.
  });
});

describe("shell — paste-plain routing", () => {
  it("routes a paste-plain message to the editor and inserts the text verbatim", async () => {
    // The webview end of the plain-paste chord path: message arm -> the editor
    // handle -> clipboardPaste.pastePlain. The host end stops at the wire
    // (test/extension/e2e), so this is the only pin on shell.ts's forwarding.
    // A URL over a selection would become `[word](url)` on a normal paste; plain
    // paste must replace the selection byte-for-byte.
    // Reverting shell.ts's `case "paste-plain"` leaves "word" in place.
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "word\n" }));

    const view = mountedView();
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    // Same focus-stub technique (and reason) as the format-command test above.
    Object.defineProperty(view, "hasFocus", { get: () => true, configurable: true });

    deliver({ protocol: PROTOCOL_VERSION, type: "paste-plain", text: "https://example.com" });

    expect(view.state.doc.toString()).toBe("https://example.com\n");
  });
});

describe("shell — editor-config routing", () => {
  it("routes every editor-config field to its own applied outcome", async () => {
    // This pins two separate risks under one `editor-config` delivery pipeline:
    //
    // 1. The 4-field editor-prefs mapping (fontFamily/fontSize/lineHeight/
    //    contentWidth): the shell hand-copies `message.{...}` into one object
    //    literal passed to `editor.setEditorPrefs`. A same-field-name swap
    //    here is NOT a silent risk: each field's type is a distinct string
    //    literal union (protocol.ts EDITOR_PREF_ENUMS), and for every one of
    //    the 6 field pairs neither union is a subset of the other, so `tsc`
    //    rejects a swap with TS2322 (verified by hand: swapping
    //    fontSize↔lineHeight in shell.ts breaks `pnpm compile` with exactly
    //    that error). What the type system can't catch is a dropped
    //    `editor?.set*` call — asserting the applied CSS custom property (the
    //    outcome, not "was setEditorPrefs called") is what makes a dropped
    //    route red. Expected values are derived from editorPrefToCssValue
    //    rather than hand-written, so this test cannot drift from the preset
    //    table. Every id below is deliberately NON-default: a default id
    //    makes the applier REMOVE the var, which would leave a dropped route
    //    indistinguishable from a routed one.
    //
    // 2. The 3 boolean siblings (lintGutter/proseLint/spellcheck →
    //    setLintGutter/setProseLint/setSpellcheck): unlike the 4 pref fields
    //    above, these are all bare `boolean`, so a swap type-checks. The
    //    second `deliver` below (with a comment on the fixture design) is
    //    what makes each of the 3 possible swaps red.
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "word\n" }));

    const view = mountedView();
    const cssVar = (key: keyof typeof EDITOR_PREF_CSS_VARS): string =>
      view.dom.style.getPropertyValue(EDITOR_PREF_CSS_VARS[key]);
    // Baseline: nothing applied yet, so a test that never delivered the message
    // could not pass by accident.
    expect(cssVar("quoll.editor.fontSize")).toBe("");
    expect(view.contentDOM.getAttribute("spellcheck")).toBe("true");
    expect(view.dom.querySelector(".quoll-lint-gutter")).toBeNull();
    expect(view.state.facet(proseLintEnabled)).toBe(false);

    // The 4 pref fields are identical in both deliveries below; only the
    // booleans vary (see the fixture-design note on the second delivery).
    const prefs = {
      fontFamily: "sans",
      fontSize: "large",
      lineHeight: "roomy",
      contentWidth: "narrow",
    } as const;

    deliver({
      protocol: PROTOCOL_VERSION,
      type: "editor-config",
      lintGutter: true,
      proseLint: true,
      spellcheck: false,
      ...prefs,
    });

    expect(cssVar("quoll.editor.fontFamily")).toBe(
      editorPrefToCssValue("quoll.editor.fontFamily", prefs.fontFamily)
    );
    expect(cssVar("quoll.editor.fontSize")).toBe(
      editorPrefToCssValue("quoll.editor.fontSize", prefs.fontSize)
    );
    expect(cssVar("quoll.editor.lineHeight")).toBe(
      editorPrefToCssValue("quoll.editor.lineHeight", prefs.lineHeight)
    );
    expect(cssVar("quoll.editor.contentWidth")).toBe(
      editorPrefToCssValue("quoll.editor.contentWidth", prefs.contentWidth)
    );
    expect(view.contentDOM.getAttribute("spellcheck")).toBe("false");
    expect(view.dom.querySelector(".quoll-lint-gutter")).not.toBeNull();
    expect(view.state.facet(proseLintEnabled)).toBe(true);

    // Second delivery with a DIFFERENT boolean combination. One delivery
    // alone can't distinguish all 3 possible pairwise swaps among
    // lintGutter/proseLint/spellcheck: each field only has 2 possible values,
    // so in any single message some pair is bound to share a value, and
    // swapping two fields that hold the SAME value in that message is a
    // no-op there. The combination below is chosen so every pair differs in
    // at least one of the two deliveries:
    //   field        | delivery 1 | delivery 2
    //   lintGutter   |    true    |   false
    //   proseLint    |    true    |    true
    //   spellcheck   |   false    |    true
    // lintGutter/proseLint only differ in delivery 2 (both true in delivery
    // 1); lintGutter/spellcheck differ in both; proseLint/spellcheck only
    // differ in delivery 1 (both true in delivery 2). So swapping any one
    // pair changes at least one applied outcome in at least one delivery.
    // A wholly DROPPED setter is caught by delivery 1 alone, whichever of the
    // three it is: every delivery-1 value differs from that setter's default
    // (gutter false→true, prose false→true, spellcheck true→false), so a
    // dropped call leaves the default in place and delivery 1 goes red — and
    // no setter's same-value no-op guard can absorb that, because each
    // delivery-1 value is a real change away from the default. It is also why
    // proseLint may stay true here: delivery 1 already pinned that route, so
    // delivery 2's prose push being a guard no-op costs this test nothing.
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "editor-config",
      lintGutter: false,
      proseLint: true,
      spellcheck: true,
      ...prefs,
    });

    expect(view.contentDOM.getAttribute("spellcheck")).toBe("true");
    expect(view.dom.querySelector(".quoll-lint-gutter")).toBeNull();
    expect(view.state.facet(proseLintEnabled)).toBe(true);
  });
});

describe("shell — HostToWebview exhaustiveness guard", () => {
  it("throws on an unknown message type (fail loud, not silent drop)", async () => {
    // Mirrors the reducer's exhaustiveness guard (state.test.ts). The default
    // arm is unreachable by type — HostToWebview is a closed union — so the
    // cast is necessary to exercise the runtime guard at all. `deliver()`
    // calls the subscribeToHost handler synchronously (this test file's
    // handler shim bypasses the isHostToWebview wire-boundary validator,
    // which would normally reject an unknown type before it ever reaches the
    // switch), so the throw happens synchronously inside deliver() and
    // `expect(() => ...).toThrow` catches it directly.
    await mount();
    const unknown = {
      protocol: PROTOCOL_VERSION,
      type: "no-such-message",
    } as unknown as HostToWebview;

    expect(() => deliver(unknown)).toThrow(/unhandled HostToWebview: no-such-message/);
  });
});

describe("shell — image-write-result routing", () => {
  async function requestAt(view: EditorView, anchor: number) {
    view.dispatch({ selection: { anchor } });
    const before = postMessage.mock.calls.length;
    firePasteAt(view.contentDOM, { files: IMAGE_FILE });
    await vi.waitFor(() =>
      expect(
        postMessage.mock.calls
          .slice(before)
          .some(([message]) => (message as { type: string }).type === "image-write")
      ).toBe(true)
    );
    return (
      postMessage.mock.calls
        .slice(before)
        .map(([message]) => message)
        .find((message) => (message as { type: string }).type === "image-write") as {
        requestId: string;
      }
    ).requestId;
  }
  it("filter-vetoed paste shows failure notice with unchanged document", async () => {
    await mount();
    deliver(buildDocument({ content: "keep" }));
    const view = mountedView();
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    firePasteAt(view.contentDOM, { text: "caption", files: IMAGE_FILE });
    await vi.waitFor(() =>
      expect(
        postMessage.mock.calls.some(
          ([message]) => (message as { type: string }).type === "image-write"
        )
      ).toBe(true)
    );
    const request = postMessage.mock.calls
      .map(([message]) => message)
      .find((message) => (message as { type: string }).type === "image-write") as {
      requestId: string;
    };
    expect(view.state.field(pendingPasteOperations)).toHaveLength(1);
    view.dispatch({
      effects: StateEffect.appendConfig.of(EditorState.transactionFilter.of(() => [])),
    });
    const selection = view.state.selection;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "image-write-result",
      requestId: request.requestId,
      ok: true,
      relativePath: "./assets/unlinked.png",
    });
    expect(view.state.doc.toString()).toBe("keep");
    expect(view.state.selection.eq(selection)).toBe(true);
    expect(view.state.field(pendingPasteOperations)).toEqual([]);
    expect(warn).toHaveBeenCalledWith("[quoll] pasted image written but not linked", {
      relativePath: "./assets/unlinked.png",
    });
    const notice = container?.querySelector(".quoll-notice-paste-failed");
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("Paste could not be completed");
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "image-write-result",
      requestId: request.requestId,
      ok: true,
      relativePath: "./assets/unlinked.png",
    });
    expect(view.state.doc.toString()).toBe("keep");
    expect(container?.querySelectorAll(".quoll-resync-notice")).toHaveLength(1);
  });
  it("stronger notice survives declined paste notice", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ content: "keep" }));
    const view = mountedView();
    view.dispatch({ changes: { from: 4, insert: "x" } });
    vi.advanceTimersByTime(300);
    deliver(buildDocument({ content: "keep", docVersion: 1 }));
    const stronger = container?.querySelector(".quoll-notice-unsaved");
    expect(stronger).not.toBeNull();
    const text = stronger?.textContent;
    const before = view.state.doc.toString();
    const requestId = await requestAt(view, 0);
    view.dispatch({
      effects: StateEffect.appendConfig.of(EditorState.transactionFilter.of(() => [])),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "image-write-result",
      requestId,
      ok: true,
      relativePath: "./assets/unlinked.png",
    });
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.field(pendingPasteOperations)).toEqual([]);
    expect(container?.querySelector(".quoll-resync-notice")).toBe(stronger);
    expect(stronger?.textContent).toBe(text);
    expect(container?.querySelector(".quoll-notice-paste-failed")).toBeNull();
    container!.querySelector<HTMLButtonElement>(".quoll-resync-notice-dismiss")!.click();
    vi.advanceTimersByTime(31_000);
    expect(container?.querySelector(".quoll-resync-notice")).toBeNull();
    expect(view.state.doc.toString()).toBe(before);
  });
  it("production editor uses one paste owner", async () => {
    await mount();
    deliver(buildDocument({ content: "old" }));
    const view = mountedView();
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    let edits = 0;
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            edits++;
          }
        })
      ),
    });
    firePasteAt(view.contentDOM, {
      html: "<table><tr><th>A</th></tr><tr><td>B</td></tr></table>",
      text: "wrong",
      files: IMAGE_FILE,
    });
    expect(view.state.doc.toString()).toBe("old");
    expect(view.state.field(pendingPasteOperations)).toHaveLength(1);
    await vi.waitFor(() =>
      expect(
        postMessage.mock.calls.some(
          ([message]) => (message as { type: string }).type === "image-write"
        )
      ).toBe(true)
    );
    const request = postMessage.mock.calls
      .map(([message]) => message)
      .find((message) => (message as { type: string }).type === "image-write") as {
      requestId: string;
    };
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "image-write-result",
      requestId: request.requestId,
      ok: true,
      relativePath: "./assets/shot.png",
    });
    expect(view.state.doc.toString()).toBe("| A |\n| --- |\n| B |\n![](./assets/shot.png)\n");
    expect(edits).toBe(1);
    expect(view.state.field(pendingPasteOperations)).toEqual([]);
  });
  it("routes ok:true to the matching pending operation", async () => {
    await mount();
    deliver(buildDocument({ content: "alpha\n" }));
    const view = mountedView();
    await requestAt(view, 0);
    const requestId = await requestAt(view, 6);
    deliver({
      protocol: PROTOCOL_VERSION,
      type: "image-write-result",
      requestId,
      ok: true,
      relativePath: "./assets/shot.png",
    });
    expect(view.state.doc.toString()).toBe("alpha\n![](./assets/shot.png)\n");
    expect(view.state.field(pendingPasteOperations)).toHaveLength(1);
  });
  it("routes ok:false to a null path without inserting", async () => {
    await mount();
    deliver(buildDocument({ content: "alpha\n" }));
    const view = mountedView();
    const requestId = await requestAt(view, 6);
    deliver({ protocol: PROTOCOL_VERSION, type: "image-write-result", requestId, ok: false });
    expect(view.state.doc.toString()).toBe("alpha\n");
    expect(view.state.field(pendingPasteOperations)).toEqual([]);
  });
});

describe("shell — caret-apply routing", () => {
  it("routes caret-apply to the selection offset for {line, character}", async () => {
    // A pure side channel: the arm moves the caret and touches nothing else.
    // The fixture's line index and character offset are DIFFERENT numbers on
    // lines of unequal length, so transposing them in the shell's object literal
    // (the one mistake the wire's two same-typed `number` fields allow) resolves
    // to a different offset and this goes red.
    await mount();
    deliver(buildDocument({ docVersion: 1, content: "alpha\nbravo charlie\ndelta\n" }));
    const view = mountedView();
    const docBefore = view.state.doc.toString();
    expect(view.state.selection.main.head).toBe(0); // seed caret — not already at the target

    deliver({ protocol: PROTOCOL_VERSION, type: "caret-apply", line: 1, character: 3 });

    // line 1 ("bravo charlie") starts at offset 6 → 6 + 3.
    expect(view.state.selection.main.head).toBe(9);
    expect(view.state.selection.main.empty).toBe(true);
    // Selection-only: the handoff must never mutate the document.
    expect(view.state.doc.toString()).toBe(docBefore);
  });
});

describe("shell — relative image read-path seam (shell → editor → facet)", () => {
  it("resolves a relative image src against the injected resourceBaseUri", async () => {
    // End-to-end passthrough of the read-path spine: mountShell({resourceBaseUri})
    // → mountEditor({resourceBaseUri}) → quollResourceBaseUri.of(...). Both ENDS
    // are covered elsewhere (host emits data-resource-base-uri; imageBlockField
    // resolves when the facet is injected directly); this pins the MIDDLE
    // passthrough. A regression dropping resourceBaseUri from the mountEditor
    // call would leave the facet "" and render the relative image inert with the
    // suite otherwise green.
    await mount({ resourceBaseUri: "https://csp/ws/notes/a.md" });
    // Image on line 3 so the seed caret (position 0) does not reveal it → the
    // block widget (live <img>) is emitted rather than the raw source revealed.
    deliver(buildDocument({ docVersion: 1, content: "text\n\n![d](./img.png)\n" }));
    const img = container?.querySelector("img.quoll-image") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("https://csp/ws/notes/img.png");
  });
});

describe("shell — teardown flush (close-without-save data loss)", () => {
  it("flushes pending content to the host on visibilitychange:hidden (before the debounce fires)", async () => {
    vi.useFakeTimers();
    try {
      await mount();
      deliver(buildDocument({ docVersion: 1, canWrite: true, themeKind: "light" }));
      const view = EditorView.findFromDOM(container?.querySelector(".quoll-editor") as HTMLElement);
      if (!view) {
        throw new Error("EditorView not found");
      }
      view.dispatch({ changes: { from: 0, insert: "edited" } });
      // Debounce NOT advanced — nothing posted yet on the normal path.
      expect(sequence.filter((s) => s === "post:edit").length).toBe(0);
      // Tab hidden (close / switch-away) → teardown flush posts immediately.
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sequence.filter((s) => s === "post:edit").length).toBe(1);
      // The posted edit carries the current CM bytes.
      const lastEdit = postMessage.mock.calls
        .map((c) => c[0] as { type?: string; content?: string })
        .reverse()
        .find((m) => m.type === "edit");
      expect(lastEdit?.content).toContain("edited");
    } finally {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      vi.useRealTimers();
    }
  });

  it("flushes pending content to the host on pagehide", async () => {
    vi.useFakeTimers();
    try {
      await mount();
      deliver(buildDocument({ docVersion: 1, canWrite: true, themeKind: "light" }));
      const view = EditorView.findFromDOM(container?.querySelector(".quoll-editor") as HTMLElement);
      if (!view) {
        throw new Error("EditorView not found");
      }
      view.dispatch({ changes: { from: 0, insert: "more" } });
      expect(sequence.filter((s) => s === "post:edit").length).toBe(0);
      window.dispatchEvent(new Event("pagehide"));
      expect(sequence.filter((s) => s === "post:edit").length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shell — Edit ids on the wire", () => {
  it("each posted Edit carries the next editId (1, 2, …)", async () => {
    vi.useFakeTimers();
    try {
      await mount();
      deliver(buildDocument({ docVersion: 1, canWrite: true, themeKind: "light" }));
      const view = mountedView();
      view.dispatch({ changes: { from: 0, insert: "a" } });
      window.dispatchEvent(new Event("pagehide")); // teardown flush: post #1
      view.dispatch({ changes: { from: 0, insert: "b" } });
      window.dispatchEvent(new Event("pagehide")); // buffered behind #1, force-posted: post #2
      expect(editMessages().map((m) => m.editId)).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shell — init-failure teardown (no leaked pagehide listener)", () => {
  // Pins the "an init failure never leaks a teardown listener on the dead page"
  // contract asserted by the shell's own comments. The teardown listeners
  // (flushPending's pagehide/blur, onVisibilityChange, and the perf
  // onPageHide session-report listener) register ONLY after the ready-post
  // succeeds, so a mount that throws mid-init must leave no pagehide listener
  // pinning the dead shell/editor closures.
  //
  // Scope note: under the unit suite's QUOLL_PERF=false define (vitest.config
  // .ts) the perf onPageHide listener is compiled out, so these tests exercise
  // the surviving flushPending pagehide listener — the realistic regression
  // surface (moving a teardown registration back above the ready-post throw).

  it("propagates the ready-post throw, tears down the subscription, and registers no pagehide listener", async () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    postMessage.mockImplementationOnce(() => {
      throw new Error("synthetic ready-post failure");
    });
    // mountShell rethrows so index.ts can paint the init-error banner; `handle`
    // is never assigned, so afterEach's dispose() does not run for this test.
    expect(() => mountShell(container as HTMLElement, { nonce: "test-nonce" })).toThrow(
      "synthetic ready-post failure"
    );
    // Host subscription torn down — no dangling handler on the dead page.
    expect(subscribers.length).toBe(0);
    // No pagehide listener registered during the failed init.
    const pagehideAdds = winAdd.mock.calls.filter(([type]) => type === "pagehide");
    expect(pagehideAdds.length).toBe(0);
    winAdd.mockRestore();
  });

  it("registers the pagehide flush listener only after init succeeds and removes it on dispose", async () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");
    await mount();
    // Init succeeded → the pagehide flush listener is now registered.
    expect(winAdd.mock.calls.filter(([type]) => type === "pagehide").length).toBeGreaterThanOrEqual(
      1
    );
    handle?.dispose();
    handle = null;
    // dispose() removes it symmetrically — no leak on teardown.
    expect(
      winRemove.mock.calls.filter(([type]) => type === "pagehide").length
    ).toBeGreaterThanOrEqual(1);
    winAdd.mockRestore();
    winRemove.mockRestore();
  });
});

describe("attachTeardownListeners — perf onPageHide rides the after-init set", () => {
  // These pin the actual leak fix directly, independent of the QUOLL_PERF build
  // flag: the mountShell integration tests above cannot observe the perf
  // onPageHide listener because the unit config compiles it out (onPageHide is
  // null when QUOLL_PERF=false). Driving the seam with an explicit non-null
  // onPageHide exercises the branch that, in a perf build, must ride the
  // after-init teardown set rather than a mount-time registration. If the fix
  // regressed (onPageHide dropped from this set / registered elsewhere), the
  // first test goes red.

  it("registers onPageHide on pagehide (once) and the remover takes it back off", async () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");
    const onPageHide = vi.fn();
    const flushPending = vi.fn();
    const keepText = vi.fn();
    const remove = attachTeardownListeners({
      onPageHide,
      flushPending,
      keepText,
      onVisibilityChange: vi.fn(),
    });
    // onPageHide is registered on pagehide with { once: true }.
    const onPageHideAdds = winAdd.mock.calls.filter(
      ([type, fn]) => type === "pagehide" && fn === onPageHide
    );
    expect(onPageHideAdds.length).toBe(1);
    expect(onPageHideAdds[0][2]).toEqual({ once: true });
    // Its fire order precedes flushPending's pagehide listener (perf report,
    // then flush); keepText comes last, since it keeps what the flush left.
    const pagehideFns = winAdd.mock.calls
      .filter(([type]) => type === "pagehide")
      .map(([, fn]) => fn);
    expect(pagehideFns).toEqual([onPageHide, flushPending, keepText]);
    // The remover unwinds onPageHide symmetrically.
    remove();
    expect(
      winRemove.mock.calls.filter(([type, fn]) => type === "pagehide" && fn === onPageHide).length
    ).toBe(1);
    winAdd.mockRestore();
    winRemove.mockRestore();
  });

  it("registers no perf pagehide listener when onPageHide is null (the QUOLL_PERF=false build)", async () => {
    const winAdd = vi.spyOn(window, "addEventListener");
    const flushPending = vi.fn();
    const keepText = vi.fn();
    // Capture the remover and call it in a finally — otherwise this test would
    // leak the flushPending/blur/visibilitychange listeners onto the shared
    // happy-dom window/document (the exact add/remove asymmetry this fix guards
    // against, in test code).
    const remove = attachTeardownListeners({
      onPageHide: null,
      flushPending,
      keepText,
      onVisibilityChange: vi.fn(),
    });
    try {
      // Only the flush and the keeping are registered — no extra perf one.
      const pagehideAdds = winAdd.mock.calls.filter(([type]) => type === "pagehide");
      expect(pagehideAdds.map(([, fn]) => fn)).toEqual([flushPending, keepText]);
    } finally {
      remove();
      winAdd.mockRestore();
    }
  });
});

describe("shell — local send failure", () => {
  it("shows the string banner, retains the view, and retries only the latest bytes", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ docVersion: 1, content: "seed" }));
    let fail = true;
    postMessage.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type === "edit" && fail) {
        throw new Error("transport failed");
      }
    });
    typeAtEnd("x");
    vi.advanceTimersByTime(300);
    expect(viewText()).toBe("seedx");
    expect(container?.querySelector(".quoll-banner.error")?.textContent).toContain(
      "transport failed"
    );
    expect(editMessages()).toHaveLength(1);
    vi.advanceTimersByTime(600);
    expect(editMessages()).toHaveLength(1);
    fail = false;
    typeAtEnd("y");
    expect(container?.querySelector(".quoll-banner.error")).toBeNull();
    expect(editMessages()).toHaveLength(1);
    vi.advanceTimersByTime(300);
    expect(editMessages()).toHaveLength(2);
    expect(editMessages().at(-1)?.content).toBe("seedxy");
    deliver(buildDocument({ docVersion: 2, content: "seedxy" }));
    expect(viewText()).toBe("seedxy");
    expect(noticeCount()).toBe(0);
    expect(container?.querySelector(".quoll-banner.error")).toBeNull();
  });
});

describe("shell — switch with unsent edits", () => {
  const switchPosts = () =>
    postMessage.mock.calls.filter(([m]) => (m as { type?: string }).type === "switch-to-text");

  function requestSwitch(entry: string): void {
    if (entry === "button") {
      container?.querySelector<HTMLButtonElement>(".quoll-switch-editor-toggle")?.click();
    } else if (entry === "chord") {
      mountedView().contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          code: "KeyE",
          key: "Dead",
          metaKey: true,
          altKey: true,
        })
      );
    } else {
      deliver({ protocol: PROTOCOL_VERSION, type: "switch-command" });
    }
  }

  it.each(["abort", "post failure"])("restores editing and retries after %s", async (failure) => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ content: "seed" }));
    let fail = failure === "post failure";
    postMessage.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type === "switch-to-text" && fail) {
        throw new Error("switch transport failed");
      }
    });
    requestSwitch("button");
    await vi.advanceTimersByTimeAsync(0);
    if (failure === "abort") {
      deliver({ protocol: PROTOCOL_VERSION, type: "switch-aborted" });
    }
    expect(container?.querySelector(".quoll-notice-switch-unsynced")).not.toBeNull();
    typeAtEnd("x");
    expect(viewText()).toBe("seedx");
    fail = false;
    requestSwitch("button");
    deliver(buildDocument({ docVersion: 2, content: "seedx" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(switchPosts()).toHaveLength(2);
    requestSwitch("button");
    await vi.advanceTimersByTimeAsync(0);
    expect(switchPosts()).toHaveLength(2);
  });

  it("keeps a host read-only editor read-only after an abort", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ content: "seed", canWrite: false }));
    requestSwitch("button");
    await vi.advanceTimersByTimeAsync(0);
    expect(switchPosts()).toHaveLength(1);
    deliver({ protocol: PROTOCOL_VERSION, type: "switch-aborted" });
    expect(mountedView().state.readOnly).toBe(true);
    expect(mountedView().state.facet(EditorView.editable)).toBe(false);
    requestSwitch("button");
    await vi.advanceTimersByTimeAsync(0);
    expect(switchPosts()).toHaveLength(2);
  });

  it("allows retry when the switch post fails", async () => {
    await mount();
    deliver(buildDocument({ content: "seed" }));
    let fail = true;
    postMessage.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type === "switch-to-text" && fail) {
        throw new Error("switch transport failed");
      }
    });
    requestSwitch("button");
    await vi.waitFor(() => expect(switchPosts()).toHaveLength(1));
    expect(container?.querySelector(".quoll-notice-switch-unsynced")).not.toBeNull();
    fail = false;
    requestSwitch("button");
    await vi.waitFor(() => expect(switchPosts()).toHaveLength(2));
  });

  it("ignores repeated requests while waiting and shows a switch notice on timeout", async () => {
    await mount();
    vi.useFakeTimers();
    deliver(buildDocument({ content: "seed" }));
    typeAtEnd("x");
    requestSwitch("button");
    requestSwitch("command");
    expect(editMessages()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(switchPosts()).toHaveLength(0);
    expect(container?.querySelector(".quoll-notice-switch-unsynced")?.textContent).toContain(
      "stayed in Quoll"
    );
    deliver(buildDocument({ docVersion: 2, content: "seedx" }));
    requestSwitch("command");
    await vi.advanceTimersByTimeAsync(0);
    requestSwitch("button");
    await vi.advanceTimersByTimeAsync(0);
    expect(switchPosts()).toHaveLength(1);
  });

  it.each(["button", "chord", "command"])(
    "blocks %s for oversized content and retries",
    async (entry) => {
      const shell = await mount();
      vi.useFakeTimers();
      deliver(buildDocument({ content: "seed" }));
      const oversized = "x".repeat(MAX_CONTENT_LENGTH + 1);
      const view = mountedView();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: oversized } });
      requestSwitch(entry);
      await shell.advanceTimers(2000);
      expect(viewText()).toBe(oversized);
      expect(container?.querySelector(".quoll-banner.error")?.textContent).toContain(
        "too large to send"
      );
      expect(switchPosts()).toHaveLength(0);

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "recovered" },
        selection: { anchor: 9 },
      });
      requestSwitch(entry);
      deliver(buildDocument({ docVersion: 2, content: "recovered" }));
      await shell.advanceTimers(0);
      expect(switchPosts()).toHaveLength(1);
      const types = postMessage.mock.calls.map(([m]) => (m as { type?: string }).type);
      expect(types.lastIndexOf("caret-report")).toBeLessThan(types.lastIndexOf("switch-to-text"));
      expect(types).toContain("caret-report");
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );

  // The interleaving a timed-out oversized body produces under load, replayed in
  // order: afterEach and the next test's setup run, then the old body resumes
  // from its await and goes on to deliver "recovered". It must stop at the
  // resume instead of writing into the next test's view.
  // Both orderings: (entry) the stale body calls advanceTimers after teardown —
  // it must not move the next test's fake clock; (in-flight) teardown lands while
  // the advance is awaiting — it must stop on resume.
  it.each(["entry", "in-flight"] as const)(
    "stops a body that resumes after the next test has mounted (%s)",
    async (ordering) => {
      vi.useFakeTimers();
      const stale = await mount();
      const teardownAndRemount = async () => {
        // afterEach, then the next test's beforeEach and mount.
        handle?.dispose();
        handle = null;
        container?.remove();
        container = document.createElement("div");
        document.body.appendChild(container);
        await mount();
        deliver(buildDocument({ content: "next" }));
      };
      const resume = () =>
        stale
          .advanceTimers(ordering === "entry" ? 5000 : 0)
          .then(() => deliver(buildDocument({ docVersion: 2, content: "recovered" })));

      let staleBody: Promise<void>;
      let clockBefore = 0;
      if (ordering === "entry") {
        await teardownAndRemount();
        clockBefore = Date.now();
        staleBody = resume();
      } else {
        staleBody = resume();
        await teardownAndRemount();
      }
      await expect(staleBody).rejects.toThrow("stale test body");
      if (ordering === "entry") {
        expect(Date.now()).toBe(clockBefore);
      }
      expect(viewText()).toBe("next");
    }
  );

  it.each(["button", "chord", "command"])(
    "blocks %s when edit transport fails and retries",
    async (entry) => {
      await mount();
      vi.useFakeTimers();
      deliver(buildDocument({ content: "seed" }));
      let fail = true;
      postMessage.mockImplementation((message: unknown) => {
        if ((message as { type?: string }).type === "edit" && fail) {
          throw new Error("transport failed");
        }
      });
      typeAtEnd("x");
      requestSwitch(entry);
      await vi.advanceTimersByTimeAsync(2000);
      expect(viewText()).toBe("seedx");
      expect(container?.querySelector(".quoll-banner.error")?.textContent).toContain(
        "transport failed"
      );
      expect(switchPosts()).toHaveLength(0);

      fail = false;
      typeAtEnd("y");
      mountedView().dispatch({ selection: { anchor: 6 } });
      requestSwitch(entry);
      deliver(buildDocument({ docVersion: 2, content: "seedxy" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(switchPosts()).toHaveLength(1);
      const types = postMessage.mock.calls.map(([m]) => (m as { type?: string }).type);
      expect(types.lastIndexOf("caret-report")).toBeLessThan(types.lastIndexOf("switch-to-text"));
      expect(types).toContain("caret-report");
    }
  );
});

describe("shell — text that no host confirmed", () => {
  const kept = () =>
    [local, session].flatMap((storage) =>
      [...storage.items]
        .filter(([key]) => key.startsWith("quoll.kept."))
        .map(([, json]) => JSON.parse(json))
    );
  const keptTexts = () => kept().flatMap((entry) => entry.texts);
  const banner = () => container?.querySelector(".quoll-banner-host")?.textContent ?? "";
  const posted = (type: string) =>
    postMessage.mock.calls
      .map(([m]) => m as { type?: string } & Record<string, unknown>)
      .filter((m) => m.type === type);
  const seed = () => deliver(buildDocument({ docVersion: 1, content: "abc" }));
  const typedAndSent = async (timers: { advanceTimers(ms: number): Promise<void> }) => {
    typeAtEnd("X");
    await timers.advanceTimers(300);
  };
  /** Another page of this window ended and left `texts`. */
  const leave = (texts: string[]) =>
    local.setItem(
      `quoll.kept.${session.getItem("quoll.window")}.dead`,
      JSON.stringify({ place: "local", name: "b.md", texts, complete: true })
    );

  beforeEach(() => vi.useFakeTimers());

  it("is kept while the host does not answer, and removed when it does", async () => {
    const m = await mount();
    seed();
    await typedAndSent(m);
    await m.advanceTimers(3000);
    expect(kept()).toEqual([
      { place: "local", name: "notes/a.md", texts: ["abcX"], complete: false },
    ]);
    deliver(buildDocument({ docVersion: 2, content: "abcX" }));
    await m.advanceTimers(1000);
    expect(kept()).toEqual([]);
  });

  it("is kept at pagehide, after the flush, also from inside the debounce", async () => {
    await mount();
    seed();
    typeAtEnd("X");
    window.dispatchEvent(new Event("pagehide"));
    expect(editPairs()).toEqual([["abcX", 1]]);
    expect(kept()).toMatchObject([{ texts: ["abcX"], complete: true }]);
  });

  it("a settled page leaves nothing, also when its changes are thrown away", async () => {
    const m = await mount();
    seed();
    await typedAndSent(m);
    deliver(buildDocument({ docVersion: 2, content: "abcX" }));
    // Don't Save: the host document returns to the file's text.
    deliver(buildDocument({ docVersion: 3, content: "abc", externalEpoch: 1 }));
    window.dispatchEvent(new Event("pagehide"));
    expect(kept()).toEqual([]);
  });

  it("blur and hide never write, even when the storage refuses all", async () => {
    const m = await mount();
    seed();
    await typedAndSent(m);
    local.refuses = () => true;
    window.dispatchEvent(new Event("blur"));
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expect(kept()).toEqual([]);
    window.dispatchEvent(new Event("pagehide"));
    expect(kept()).toMatchObject([{ texts: [] }]);
  });

  it("a discarded draft is kept until its notice is dismissed, whatever the host confirms", async () => {
    const m = await mount();
    seed();
    await typedAndSent(m);
    deliver(buildDocument({ docVersion: 2, content: "foreign", externalEpoch: 1 }));
    expect(noticeCount(".quoll-notice-discard")).toBe(1);
    // An Edit confirmed between any two looks.
    for (let i = 0; i < 4; i++) {
      typeAtEnd("y");
      await m.advanceTimers(800);
      deliver(buildDocument({ docVersion: 3 + i, content: viewText(), externalEpoch: 1 }));
    }
    expect(keptTexts()).toContain("abcX");
    container?.querySelector<HTMLElement>(".quoll-resync-notice-dismiss")?.click();
    await m.advanceTimers(1000);
    expect(kept()).toEqual([]);
  });

  it("text held under a read-only document is kept, and the notice no longer calls it lost", async () => {
    const m = await mount();
    seed();
    await typedAndSent(m);
    deliver(buildDocument({ docVersion: 1, content: "abc", canWrite: false }));
    window.dispatchEvent(new Event("blur"));
    expect(container?.querySelector(".quoll-notice-hold")?.textContent).not.toContain("lost");
    await m.advanceTimers(3000);
    expect(keptTexts()).toEqual(["abcX"]);
  });

  it("the first Document hands over what another page left; the answer removes it", async () => {
    session.setItem("quoll.window", "w1");
    leave(["left"]);
    session.setItem("quoll.window", "w2");
    const m = await mount();
    deliver({ protocol: PROTOCOL_VERSION, type: "alive" });
    await m.advanceTimers(0);
    expect(posted("kept-text")).toEqual([]);
    seed();
    await m.advanceTimers(0);
    expect(posted("kept-text")).toEqual([
      {
        protocol: PROTOCOL_VERSION,
        type: "kept-text",
        id: "dead",
        name: "b.md",
        texts: ["left"],
        complete: true,
      },
    ]);
    deliver({ protocol: PROTOCOL_VERSION, type: "kept-text-done", id: "dead", ok: true });
    expect(kept()).toEqual([]);
  });

  it("each `alive` looks again in this window, later Documents do not", async () => {
    const m = await mount();
    seed();
    await m.advanceTimers(0);
    leave(["left"]);
    deliver(buildDocument({ docVersion: 2, content: "abc" }));
    await m.advanceTimers(0);
    expect(posted("kept-text")).toEqual([]);
    deliver({ protocol: PROTOCOL_VERSION, type: "alive" });
    await m.advanceTimers(0);
    expect(posted("kept-text")).toHaveLength(1);
  });

  it("the banner follows whether the text can be stored", async () => {
    const m = await mount();
    seed();
    expect(banner()).toBe("");
    const told = () => posted("can-store").map((m) => m.value);
    expect(told()).toEqual([true]);
    local.refuses = (_key, value) => value.includes("abcX");
    await typedAndSent(m);
    await m.advanceTimers(3000);
    expect(banner()).toContain("cannot keep a recovery copy");
    expect(told()).toEqual([true, false]);
    // Typing goes on, and a Document does not take the banner away.
    typeAtEnd("Y");
    expect(viewText()).toBe("abcXY");
    deliver(buildDocument({ docVersion: 2, content: "abcX" }));
    expect(banner()).toContain("cannot keep a recovery copy");
    local.refuses = () => false;
    await m.advanceTimers(300);
    await m.advanceTimers(3000);
    expect(banner()).toBe("");
    expect(told()).toEqual([true, false, true]);
  });

  it("the host hears whether the page can store right after `ready`, once", async () => {
    await mount({ place: undefined });
    expect(sequence.filter((entry) => entry.startsWith("post:"))).toEqual([
      "post:ready",
      "post:can-store",
    ]);
    expect(posted("can-store")).toEqual([
      { protocol: PROTOCOL_VERSION, type: "can-store", value: false },
    ]);
  });

  it("a page without a place says so and sends nothing", async () => {
    local.setItem(
      "quoll.kept.w1.dead",
      JSON.stringify({ place: "local", name: "b.md", texts: ["left"], complete: true })
    );
    const m = await mount({ place: undefined });
    seed();
    await m.advanceTimers(0);
    expect(banner()).toContain("cannot keep a recovery copy");
    expect(posted("kept-text")).toEqual([]);
  });
});

describe("shell — the focus of a page that is replaced", () => {
  const seed = () => deliver(buildDocument({ docVersion: 1, content: "abc" }));
  const noViewState = () =>
    deliver({ protocol: PROTOCOL_VERSION, type: "view-state-restore", state: null });
  const editorHasFocus = () => document.activeElement === mountedView().contentDOM;
  const note = () => session.getItem("quoll.focus");
  const endPage = (hasFocus: boolean) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(hasFocus);
    window.dispatchEvent(new Event("pagehide"));
  };

  it("a page that ends with the focus leaves a note; one without removes only its own", async () => {
    await mount();
    seed();
    endPage(true);
    expect(note()).toBe("notes/a.md");
    endPage(false);
    expect(note()).toBeNull();
    session.setItem("quoll.focus", "b.md");
    endPage(false);
    expect(note()).toBe("b.md");
  });

  it.each([
    ["with its note", "notes/a.md", true, true, null],
    ["not without `takeFocus`, but uses the note up", "notes/a.md", false, false, null],
    ["not with the note of another file", "b.md", true, false, "b.md"],
    ["not without a note", null, true, false, null],
  ])("the next page takes the focus: %s", async (_label, left, takeFocus, takes, remains) => {
    if (left !== null) {
      session.setItem("quoll.focus", left);
    }
    await mount({ takeFocus });
    seed();
    noViewState();
    expect(editorHasFocus()).toBe(takes);
    expect(note()).toBe(remains);
  });

  // A key that comes before the stored caret would go to the top of the file.
  it.each([
    ["the document first", [seed, noViewState]],
    ["the view state first", [noViewState, seed]],
  ])("takes it with the document and the view state: %s", async (_label, [first, second]) => {
    session.setItem("quoll.focus", "notes/a.md");
    await mount({ takeFocus: true });
    first();
    expect(editorHasFocus()).toBe(false);
    second();
    expect(editorHasFocus()).toBe(true);
  });

  it("a storage that throws costs the focus only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(session, "getItem").mockImplementation(() => {
      throw new Error("refused");
    });
    await mount({ takeFocus: true });
    seed();
    noViewState();
    expect(viewText()).toBe("abc");
    expect(editorHasFocus()).toBe(false);
  });
});

describe("shell — a host that falls silent", () => {
  const banners = () =>
    [...(container?.querySelectorAll(".quoll-banner") ?? [])].map((b) =>
      b.textContent?.slice(0, 16)
    );
  const PAUSE = "Quoll lost its c";
  const copyButton = () => container?.querySelector<HTMLButtonElement>(".quoll-banner button");
  const pause = async (m: { advanceTimers(ms: number): Promise<void> }) => {
    await m.advanceTimers(15_000);
    expect(banners()).toContain(PAUSE);
  };

  beforeEach(() => vi.useFakeTimers());

  it("pauses the page after 15 ticks; any message ends the pause", async () => {
    const m = await mount();
    deliver(buildDocument({ content: "abc" }));
    const messages: HostToWebview[] = [
      buildAliveMessage(),
      { protocol: PROTOCOL_VERSION, type: "theme", themeKind: "dark" },
      buildDocument({ content: "abc", docVersion: 0 }), // stale: dropped, but heard
    ];
    for (const message of messages) {
      await m.advanceTimers(14_000);
      expect(banners()).toEqual([]);
      await m.advanceTimers(1000);
      expect(banners()).toEqual([PAUSE]);
      typeAtEnd("X");
      expect(viewText()).toBe("abc");
      deliver(message);
      expect(banners()).toEqual([]);
    }
    typeAtEnd("X");
    expect(viewText()).toBe("abcX");
  });

  it("stays unpaused as long as `alive` comes", async () => {
    const m = await mount();
    deliver(buildDocument({ content: "abc" }));
    for (let i = 0; i < 12; i++) {
      await m.advanceTimers(5000);
      deliver(buildAliveMessage());
      expect(banners()).toEqual([]);
    }
  });

  it("copies the whole text that is shown, also what was typed last", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const m = await mount();
      deliver(buildDocument({ content: "a\r\nb", eol: "\r\n" }));
      await m.advanceTimers(14_900);
      typeAtEnd("X");
      await m.advanceTimers(100);
      copyButton()?.click();
      expect(writeText).toHaveBeenCalledWith("a\r\nbX");
      await m.advanceTimers(0);
      expect(copyButton()?.textContent).toBe("Copied");
      // The Edit goes out meanwhile: the banner stays the same element.
      const button = copyButton();
      await m.advanceTimers(300);
      expect(editMessages()).toHaveLength(1);
      expect(copyButton()).toBe(button);
    } finally {
      if (clipboard) {
        Object.defineProperty(navigator, "clipboard", clipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("without any message from the start there is no draft to copy", async () => {
    const m = await mount();
    await pause(m);
    expect(copyButton()).toBeNull();
    deliver(buildDocument({ content: "abc" }));
    expect(banners()).toEqual([]);
    expect(viewText()).toBe("abc");
  });

  it("the storage banner and a failed send stand beside it, and outlive it", async () => {
    const m = await mount();
    deliver(buildDocument({ content: "abc" }));
    local.refuses = () => true;
    postMessage.mockImplementation((message: unknown) => {
      if ((message as { type?: string }).type === "edit") {
        throw new Error("transport failed");
      }
    });
    await m.advanceTimers(13_000);
    typeAtEnd("X");
    await m.advanceTimers(2000);
    expect(banners()).toEqual([PAUSE, "Cannot send edit"]);
    await m.advanceTimers(1000);
    expect(banners()).toEqual([PAUSE, "Quoll cannot kee", "Cannot send edit"]);
    local.refuses = () => false;
    await m.advanceTimers(3000);
    expect(banners()).toEqual([PAUSE, "Cannot send edit"]);
    deliver(buildAliveMessage());
    expect(banners()).toEqual(["Cannot send edit"]);
  });

  it("keeps the text of a paused page at pagehide", async () => {
    const m = await mount();
    deliver(buildDocument({ content: "abc" }));
    await m.advanceTimers(14_900);
    typeAtEnd("X");
    await m.advanceTimers(100);
    window.dispatchEvent(new Event("pagehide"));
    const [entry] = [...local.items].filter(([key]) => key.startsWith("quoll.kept."));
    expect(JSON.parse(entry?.[1] ?? "null")).toMatchObject({ texts: ["abcX"], complete: true });
  });

  it("a paste that was waiting for its image is said to be incomplete, not dropped in silence", async () => {
    const m = await mount();
    deliver(buildDocument({ content: "abc" }));
    firePasteAt(mountedView().contentDOM, { text: "caption", files: IMAGE_FILE });
    await m.advanceTimers(31_000);
    expect(banners()).toEqual([PAUSE]);
    expect(viewText()).toBe("abc");
    expect(noticeCount(".quoll-notice-paste-failed")).toBe(1);
  });

  it("a page that failed to start has no clock", async () => {
    postMessage.mockImplementation(() => {
      throw new Error("no host");
    });
    await expect(mount()).rejects.toThrow("no host");
    expect(vi.getTimerCount()).toBe(0);
  });
});
