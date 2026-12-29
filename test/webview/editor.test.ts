// @vitest-environment happy-dom
import {
  codeFolding,
  foldable,
  foldEffect,
  foldedRanges,
  syntaxTreeAvailable,
} from "@codemirror/language";
import { EditorSelection, EditorState, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CONTENT_LENGTH, PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { applyCaret } from "../../src/webview/cm/caret.js";
import {
  blockquoteRule,
  buildBlockquoteRule,
  fencedCodePanel,
} from "../../src/webview/cm/decorations/block-style.js";
import { editorPrefsField } from "../../src/webview/cm/editor-prefs.js";
import { quollTableLinkOpen } from "../../src/webview/cm/link-handlers.js";
import { buildListHangIndent, listHangIndent } from "../../src/webview/cm/list/list-hang-indent.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { quollDocumentEol, serializeDocument } from "../../src/webview/cm/seed.js";
import { type EditorHandle, mountEditor } from "../../src/webview/editor.js";
import { type Action, initialState, reducer, type WebviewState } from "../../src/webview/state.js";
import { HEAVY_FIXTURE_TIMEOUT_MS } from "../shared/heavy-fixture-timeout.js";
import { fullTree } from "./helpers/full-tree.js";
import { settledState } from "./helpers/settled-state.js";
import { settledView } from "./helpers/settled-view.js";

// editor.ts CodeMirror-view integration tests (post C3 vanilla mount).
//
// These tests assert at the CodeMirror state-level — view.state.sliceDoc(),
// view.state.facet(...), view.state.readOnly, and the post-Edit message
// trail — because happy-dom does not faithfully fire CM's contenteditable
// input events. Programmatic transactions via view.dispatch(...) stand in
// for keystrokes for the plain-typing / paste round-trip assertions.
//
// The test group (o) "nonce-stability dev assertion" from the React era
// is DELETED in C3: vanilla mount has no rerender concept, so a "nonce
// changed across renders" assertion is unreachable and moot.

const postMessage = vi.fn();
// Filters the raw postMessage trail to only `edit`-type posts so that
// orthogonal `lint-diagnostics` posts from the debounced compute do not
// invalidate assertions about Edit traffic.
const editPosts = () =>
  postMessage.mock.calls.map((c) => c[0]).filter((m) => (m as { type?: string })?.type === "edit");

vi.mock("../../src/webview/host.js", () => ({
  getHost: () => ({ postMessage }),
  subscribeToHost: () => () => {},
  readPersistedState: () => ({}),
  patchPersistedState: () => {},
}));

let container: HTMLElement | null = null;
// Every editor mounted in a test is tracked here and disposed in afterEach.
// Without this, an undisposed editor keeps a live updateListener whose
// edit-sync debounce timer (DEBOUNCE_MS=300, real `setTimeout` in tests that
// run without fake timers) outlives the test. When a later test awaits real
// time (e.g. the "synchronous drain" test's `advanceTimersByTimeAsync`), that
// orphaned timer fires and posts a stray Edit into the next test's freshly
// reset postMessage trail — a cross-test leak that made the full parallel
// suite non-deterministically red. dispose() cancels the pending flush.
// The identity pair for fixtures that stay on one host lineage throughout.
const PAIR = {
  externalEpoch: 0,
  epochGeneration: 1,
  // A host that has received every Edit posted so far.
  get settledEditId(): number {
    return Math.max(0, ...editPosts().map((m) => (m as { editId: number }).editId));
  },
};
const mounted: EditorHandle[] = [];

function makeState(overrides: Partial<WebviewState> = {}): WebviewState {
  return { ...initialState, ready: true, docVersion: 1, canWrite: true, ...overrides };
}

/** What the HOST would receive for this view — the document rendered with its
 *  own EOL.
 *
 *  ⚠️ Not `view.state.sliceDoc()`. That used to answer this because
 *  `EditorState.lineSeparator` rendered it, but Quoll no longer provides that
 *  facet (it would downgrade CodeMirror's insert splitter and corrupt the line
 *  model — see src/webview/cm/seed.ts), so `sliceDoc()` now renders LF for every
 *  document. The interior line model and the outbound bytes are two different
 *  questions; assert each with the reader that answers it. */
function hostBytes(view: EditorView): string {
  return serializeDocument(view.state.doc, view.state.facet(quollDocumentEol));
}

beforeEach(() => {
  postMessage.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  // Dispose BEFORE useRealTimers so clearTimeout in dispose() runs in the
  // same timer context the debounce was scheduled in. dispose() is
  // idempotent (CodeMirror's destroy + cancelPendingFlush + mount.remove all
  // no-op on a second call), so the few tests that dispose/unmount mid-body
  // are safe to dispose again here.
  for (const handle of mounted.splice(0)) {
    handle.dispose();
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type MountResult = {
  handle: EditorHandle;
  view: EditorView;
  setState: (next: WebviewState) => void;
  commit: (editInFlight: boolean) => void;
  unmount: () => void;
};

function mount(
  opts: {
    state?: WebviewState;
    onDispatch?: (action: Action) => void;
    nonce?: string;
    onLocalEditDiscarded?: (draft: string) => void;
    onHandoffSynced?: (synced: boolean) => void;
  } = {}
): MountResult {
  let state = opts.state ?? makeState();
  const dispatch: (action: Action) => void = opts.onDispatch ?? (() => {});
  const handle = mountEditor({
    parent: container as HTMLElement,
    nonce: opts.nonce ?? "test-nonce",
    getState: () => state,
    dispatch,
    onLocalEditDiscarded: opts.onLocalEditDiscarded,
    onHandoffSynced: opts.onHandoffSynced,
  });
  mounted.push(handle);
  const mountEl = container?.querySelector(".quoll-editor") as HTMLElement | null;
  if (!mountEl) {
    throw new Error("Editor mount node missing");
  }
  const view = EditorView.findFromDOM(mountEl);
  if (!view) {
    throw new Error("EditorView not found via findFromDOM");
  }
  return {
    handle,
    view,
    setState(next) {
      state = next;
    },
    commit(editInFlight) {
      handle.onReducerCommit(editInFlight);
    },
    unmount() {
      handle.dispose();
    },
  };
}

// (a) applyDocument({ content, eol, canWrite: true, docVersion: 1 }) puts content into view.state.sliceDoc().
describe("editor — applyDocument seeds the CM doc (a)", () => {
  it("rawText reaches the CM document (LF seed, so sliceDoc() is byte-identical)", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "# hello\n\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    expect(view.state.sliceDoc()).toBe("# hello\n\nworld");
  });
});

// (S3b) applyDocument threads the (externalEpoch, epochGeneration) pair into
// edit-sync, so editor.isIdentityTransition reflects the recorded pair. Pins the
// editor.ts threading by value: a constant, swapped, or stale pair would make a
// same-generation query below report a transition.
describe("editor — applyDocument threads the identity pair (S3b)", () => {
  it("isIdentityTransition reflects the recorded pair after seeding", () => {
    const { handle } = mount();
    handle.applyDocument({
      content: "seed",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 111,
      settledEditId: PAIR.settledEditId,
    });
    expect(handle.isIdentityTransition(0, 222)).toBe(true); // new generation
    expect(handle.isIdentityTransition(9, 111)).toBe(false); // same generation
    // A same-generation advance re-records the pair; the predicate tracks it.
    handle.applyDocument({
      content: "seed2",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 5,
      epochGeneration: 111,
      settledEditId: PAIR.settledEditId,
    });
    expect(handle.isIdentityTransition(5, 111)).toBe(false);
    expect(handle.isIdentityTransition(0, 333)).toBe(true);
  });
});

// (a2) quollTokenMarkers is wired into the PRODUCTION editor extension list.
// The render test (cm-decoration-setext-nascent-render) mounts its own extension
// list, so it proves the marker+keep-rule MECHANISM but not that editor.ts still
// mounts the marker layer. This guards that seam: a strong span in the real editor
// must carry the stable `quoll-tok-strong` class the nascent-setext keep-rule binds
// to. Non-vacuous: drop `quollTokenMarkers` from editor.ts and this reds.
describe("editor — nascent-setext token markers wired (production mount)", () => {
  it("a strong span carries the quoll-tok-strong marker class", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "Foo **bar**",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    const line = view.contentDOM.querySelector(".cm-line");
    const bar = [...(line?.querySelectorAll("span") ?? [])]
      .reverse()
      .find((s) => s.textContent?.includes("bar"));
    expect(bar?.classList.contains("quoll-tok-strong")).toBe(true);
  });
});

// (b) Host reseed of identical bytes posts no Edit (seeding + cancelPendingFlush).
describe("editor — idempotent reseed posts no Edit (b)", () => {
  it("identical rawText reseed produces no Edit on the post trail", () => {
    vi.useFakeTimers();
    const { handle } = mount();
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    expect(editPosts()).toHaveLength(0);
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    vi.advanceTimersByTime(1000);
    expect(editPosts()).toHaveLength(0);
  });
});

// (c) Readonly via BOTH facets driven by the canWrite PARAM directly.
describe("editor — canWrite param drives BOTH editable + readOnly facets (c)", () => {
  it("canWrite:false flips readOnly+editable WITHOUT changing state.canWrite, then canWrite:true flips back", () => {
    const heldState = makeState({ canWrite: true });
    const { handle, view } = mount({ state: heldState });
    handle.applyDocument({ content: "body", eol: "\n", canWrite: false, docVersion: 1, ...PAIR });
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    handle.applyDocument({ content: "body", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.readOnly).toBe(false);
    expect(view.state.facet(EditorView.editable)).toBe(true);
  });
});

// (d) Fresh-canWrite seed: applyDocument fires BEFORE getState would see the
// next reducer commit, so the Compartment + replay gate must use the param.
describe("editor — fresh canWrite from applyDocument drives Compartment + replay (d)", () => {
  it("applyDocument({ canWrite: true, ..., ...PAIR }) with stale state.canWrite=false leaves view writable AND drains buffered Edit on commit", () => {
    vi.useFakeTimers();
    const { handle, view, setState, commit } = mount({
      state: makeState({ canWrite: false }),
    });
    // applyDocument with FRESH canWrite=true — drives the Compartment off
    // the PARAM regardless of the stale state.canWrite reader.
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    expect(view.state.readOnly).toBe(false);
    expect(view.state.facet(EditorView.editable)).toBe(true);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    const call = editPosts()[0] as {
      type: string;
      content: string;
      baseDocVersion: number;
    };
    expect(call.type).toBe("edit");
    expect(call.baseDocVersion).toBe(1);
    expect(call.content).toBe("seedx");
    // Simulate the shell's post-dispatch drain after the host ack.
    setState(makeState({ canWrite: true, editInFlight: true, docVersion: 1 }));
    commit(true);
  });
});

// (d2) ok-ack while ahead must NOT reseed backwards over newer keystrokes.
// A settlement ack Document merely ECHOES the in-flight edit's bytes back; if
// the user kept typing during the in-flight window a wholesale reseed would
// visibly rewind those keystrokes (and lose one typed during the revert
// round-trip). applyDocument folds such an ack into version bookkeeping only.
describe("editor — ok-ack while ahead does not reseed backwards (d2)", () => {
  it("an ok-ack echoing the in-flight edit does NOT visibly rewind newer keystrokes", () => {
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    handle.applyDocument({ content: "D1", eol: "\n", canWrite: true, docVersion: 1, ...PAIR }); // seed at v1
    // User types "2" → the debounced Edit posts (editInFlight in edit-sync).
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    expect((editPosts()[0] as { content: string }).content).toBe("D12");
    // User keeps typing "3" during the in-flight window → buffered (single-flight).
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1); // still one — "D123" buffered, not posted
    expect(view.state.sliceDoc()).toBe("D123");
    // The ok-ack: host applied "D12", echoes it back at v2. It must NOT reseed
    // the doc back to "D12" (which would erase the visible "3").
    handle.applyDocument({ content: "D12", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.sliceDoc()).toBe("D123"); // no visible rewind
    // The shell's post-dispatch commit clears editInFlight and replays "D123".
    commit(false);
    expect(editPosts()).toHaveLength(2);
    const replay = editPosts()[1] as { content: string; baseDocVersion: number };
    expect(replay.content).toBe("D123");
    expect(replay.baseDocVersion).toBe(2);
    expect(view.state.sliceDoc()).toBe("D123");
  });

  it("a keystroke typed during the ack round-trip is preserved end-to-end (no fork off a rewound base)", () => {
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    handle.applyDocument({ content: "D1", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300); // posts "D12"
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300); // buffers "D123"
    // ok-ack #1 echoes "D12" back; the user is ahead at "D123".
    handle.applyDocument({ content: "D12", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    // Before the commit replays, the user types "4" — it must build on the live
    // "D123", not a rewound "D12" base (which would fork off "D124", dropping 3).
    view.dispatch({ changes: { from: view.state.doc.length, insert: "4" } });
    expect(view.state.sliceDoc()).toBe("D1234");
    commit(false); // replays "D123" at v2; "D1234" now buffers behind it
    vi.advanceTimersByTime(300);
    // ok-ack #2 echoes "D123" back; the user is ahead at "D1234".
    handle.applyDocument({ content: "D123", eol: "\n", canWrite: true, docVersion: 3, ...PAIR });
    commit(false); // replays "D1234" at v3
    expect(view.state.sliceDoc()).toBe("D1234");
    const contents = editPosts().map((m) => (m as { content: string }).content);
    expect(contents).toContain("D1234"); // the full content reached the host
    expect(contents).not.toContain("D124"); // the fork that drops "3" never posted
  });

  it("a genuine external divergence (content not our in-flight edit) still reseeds", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "D1", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300); // posts "D12", in flight
    expect(view.state.sliceDoc()).toBe("D12");
    // An EXTERNAL edit changed the file to unrelated content at a newer version.
    // The host reports a foreign write as an EPOCH ADVANCE, and that — not the
    // content — is what tells it apart from a Document on our own lineage: the
    // view holds the in-flight "D12", but that lineage no longer leads, so the
    // reseed must still apply.
    handle.applyDocument({
      content: "EXTERNAL",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: PAIR.externalEpoch + 1,
      epochGeneration: PAIR.epochGeneration,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("EXTERNAL");
  });

  it("an ok-ack that also revokes write access still reseeds (does not fold)", () => {
    // The `canWrite` conjunct in `foldsOkAck` is load-bearing, but ONLY matters
    // when the editor is ahead — so the user MUST have typed past the acked bytes
    // for this to exercise the gate (an ack with live == acked never folds
    // regardless of canWrite). When write access is revoked simultaneously with
    // the echo ack, nothing can post until write is re-granted — edit-sync only
    // HOLDS the buffer under readonly; folding must be suppressed so the doc
    // reseeds to the host's authoritative readonly bytes rather than leaving
    // unsaved content on screen ahead of a host that will not take it.
    // Revert-check: strip `&& canWrite` from foldsOkAck → this test goes red
    // (foldsOkAck becomes true, the doc keeps the live-ahead "D123").
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "D1", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300); // posts "D12", in flight
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300); // buffers "D123" — editor is now AHEAD of the ack
    expect(view.state.sliceDoc()).toBe("D123");
    // ok-ack echoing "D12" back BUT canWrite=false now → must reseed, not fold.
    handle.applyDocument({ content: "D12", eol: "\n", canWrite: false, docVersion: 2, ...PAIR });
    expect(view.state.readOnly).toBe(true);
    expect(view.state.sliceDoc()).toBe("D12");
  });
});

// (d2b) An ack that crossed an EOL-mode switch echoes our bytes in the
// document's new line endings; the ok-ack fold must still recognise it and
// fold instead of rewinding the keystrokes typed after it was posted.
describe("editor — an ack that crossed an EOL-mode switch still folds (d2b)", () => {
  it("does not rewind the ahead keystroke when the ack carries the new line endings", () => {
    // EOL switched to CRLF while "a\nbc" was in flight; the host canonicalises
    // and echoes "a\r\nbc". Revert-check: compare the ack byte-for-byte again
    // and the view rewinds to "a\nbc" (the buffered "d" is lost on screen).
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    handle.applyDocument({
      content: "a\nb",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "c" } });
    vi.advanceTimersByTime(300); // posts "a\nbc" — in flight
    view.dispatch({ changes: { from: view.state.doc.length, insert: "d" } });
    vi.advanceTimersByTime(300); // buffers "a\nbcd"
    expect(editPosts()).toHaveLength(1);
    handle.applyDocument({
      content: "a\r\nbc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("a\nbcd"); // folded, no rewind
    commit(false);
    const replay = editPosts()[1] as { content: string; baseDocVersion: number };
    // The buffer keeps the bytes it was stamped with; the host canonicalises.
    expect(replay.content).toBe("a\nbcd");
    expect(replay.baseDocVersion).toBe(2);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });
});

// (d3) The ok-ack fold must ALSO require identity-lineage continuity, not just
// a content match. A host Document whose content happens to equal our in-flight
// bytes but which arrives on a DIFFERENT lineage (same-generation epoch advance,
// or a new epochGeneration) is a foreign snapshot, not our ack: edit-sync's
// replay buffer is dropped for exactly that pair (shouldDropBufferedForEpoch),
// so folding the visible reseed away would strand the user's ahead-of-host
// keystrokes on screen with nothing left to post them — they look saved, are
// not, and resurface on the NEXT keystroke as bytes the host already superseded
// (external-wins; no send-failure banner is involved).
// Display and replay must agree on one rule; see ARCHITECTURE.md §3/§5/§7.
describe("editor — ok-ack fold requires identity-lineage continuity (d3)", () => {
  // Types "2" (posted) then "3" (buffered) on top of a "D1" seed carrying the
  // given identity pair, leaving the editor AHEAD of the in-flight "D12".
  function seedAndRunAhead(handle: EditorHandle, view: EditorView, epoch: number, gen: number) {
    handle.applyDocument({
      content: "D1",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: epoch,
      epochGeneration: gen,
      settledEditId: PAIR.settledEditId,
    });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300); // posts "D12" — in flight
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300); // buffers "D123" (single-flight)
    expect(editPosts()).toHaveLength(1);
    expect(view.state.sliceDoc()).toBe("D123");
  }

  it("a content-equal Document on a same-generation EPOCH ADVANCE reseeds instead of folding", () => {
    // Revert-check: drop the lineage conjunct from foldsOkAck → this reds
    // (the doc keeps the unsavable "D123").
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    seedAndRunAhead(handle, view, 0, 11);
    // Another writer produced the same "D12" bytes → epoch 0→1, same generation.
    // Content matches our in-flight edit, but it is NOT our ack.
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("D12"); // reseeded to the host's bytes
    // The drain drops the stale-lineage buffer, so nothing replays "D123".
    commit(false);
    expect(editPosts()).toHaveLength(1);
  });

  it("the discarded keystroke does not resurface on the next input after an epoch advance", () => {
    // The display/replay agreement is what makes this hold: because the reseed
    // ran, the next Edit is built off the host's "D12", not a live buffer still
    // carrying the dropped "3".
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    seedAndRunAhead(handle, view, 0, 11);
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    commit(false); // buffer dropped — no replay
    view.dispatch({ changes: { from: view.state.doc.length, insert: "4" } });
    vi.advanceTimersByTime(300);
    const contents = editPosts().map((m) => (m as { content: string }).content);
    expect(contents).toContain("D124");
    expect(contents).not.toContain("D1234"); // the dropped "3" stays dropped
    expect(contents).not.toContain("D123");
  });

  it("a content-equal Document on a NEW GENERATION reseeds instead of folding", () => {
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    seedAndRunAhead(handle, view, 0, 11);
    // Host restarted: fresh generation, epoch back at 0. Identity transition.
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 22,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("D12");
    // ...and the stale-lineage buffer is dropped with it, so nothing replays
    // "D123" over the new host session. Asserting BOTH halves is the point:
    // display (the reseed) and replay (the drop) must agree on one rule, and
    // a test that stops at sliceDoc() pins only the display half.
    commit(false);
    expect(editPosts()).toHaveLength(1);
  });

  it("a normal SAME-LINEAGE ack still folds and keeps the ahead keystrokes", () => {
    // The own-edit ack never bumps the epoch (host-session-core), so the fold
    // path — the whole point of (d2) — must survive the new conjunct.
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    seedAndRunAhead(handle, view, 0, 11);
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("D123"); // no visible rewind
    commit(false);
    expect(editPosts()).toHaveLength(2);
    expect((editPosts()[1] as { content: string }).content).toBe("D123");
  });
});

// (d4) The in-flight holder end-to-end: applyDocument reseeds over an Edit that
// was posted and never acked, and the drain reports it exactly once. The (d3)
// block above covers the buffered holder on the same Documents; what is new here
// is that NOTHING is buffered — the debounce had already fired — and that the
// notice fires only when the authoritative document does not carry the bytes.
describe("editor — a superseded in-flight Edit is reported once (d4)", () => {
  function seedAndPost(handle: EditorHandle, view: EditorView, epoch: number, gen: number) {
    handle.applyDocument({
      content: "D1",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: epoch,
      epochGeneration: gen,
      settledEditId: PAIR.settledEditId,
    });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    vi.advanceTimersByTime(300); // posts "D12" — in flight, nothing buffered
    expect(editPosts()).toHaveLength(1);
  }

  it("notifies once when a foreign epoch advance reseeds over the in-flight Edit", () => {
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "FOREIGN",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("FOREIGN"); // the reseed really happened
    commit(false);
    expect(onLocalEditDiscarded).toHaveBeenCalledTimes(1);
    // ...and nothing re-posts the lost bytes afterwards.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    vi.advanceTimersByTime(300);
    const contents = editPosts().map((m) => (m as { content: string }).content);
    expect(contents).toContain("FOREIGN!");
    // "D12" was legitimately posted ONCE by seedAndPost; what must not happen is
    // a REPLAY of it after the reseed. Assert the count, not absence.
    expect(contents.filter((c) => c === "D12").length).toBe(1);
  });

  it("does NOT notify when a newer buffered keystroke survives the epoch advance", () => {
    // The ordered-holders case through the real seam: the user typed once more
    // after the post, so the buffer holds the newest bytes — and the foreign
    // write landed exactly those. Nothing to reapply, so nothing to say.
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300); // buffers "D123" (single-flight)
    handle.applyDocument({
      content: "D123",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // foreign write == the newest bytes
    commit(false);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });

  it("does NOT notify when the epoch advance carries the in-flight bytes", () => {
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // content IS ours
    commit(false);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });

  it("notifies on a readonly Document that supersedes the in-flight Edit", () => {
    // The reseed does not care about canWrite (needsReseed = aheadOfHost &&
    // !foldsOkAck), so the bytes are just as gone. The buffered holder already
    // notifies here — its drop runs before the drain's !canWrite guard — and the
    // two holders must not disagree about whether a loss is worth naming.
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "FOREIGN",
      eol: "\n",
      canWrite: false,
      docVersion: 2,
      externalEpoch: 1,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("FOREIGN");
    commit(false);
    expect(onLocalEditDiscarded).toHaveBeenCalledTimes(1);
  });

  it("notifies on a NEW GENERATION Document that does not carry the in-flight Edit", () => {
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "RESTARTED",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 22,
      settledEditId: PAIR.settledEditId,
    }); // identity transition
    commit(false);
    expect(onLocalEditDiscarded).toHaveBeenCalledTimes(1);
  });

  it("does NOT notify when the host reposts different bytes on the SAME lineage", () => {
    // The shape the host's stale / no-op repost arm produces routinely: the
    // lineage is unmoved and the Document does not carry our bytes. The view
    // holds the in-flight Edit, so the Document FOLDS — the local bytes stay on
    // screen (demoted into the replay buffer) and nothing is announced.
    // Not a single-conjunct pin for the loss judgement any more: the view keeps
    // the bytes, so BOTH of its conjuncts are false here. The readonly variant
    // below is the one that isolates the lineage conjunct.
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "D1", // the host's own text: on our lineage it has nothing else to show
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // same pair, different bytes
    expect(view.state.sliceDoc()).toBe("D12"); // no rewind: the local bytes stay
    commit(false);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
    expect(view.state.sliceDoc()).toBe("D12");
  });

  it("does NOT notify when a READONLY repost on the SAME lineage rewinds the view", () => {
    // The seam-level pin for the supersession conjunct of the loss judgement. A
    // readonly Document never folds, so the view really is reseeded and is NOT
    // carrying our bytes: the CONTENT conjunct is already true and only the
    // lineage test keeps this quiet. The bytes are not lost either — they are
    // held for a re-grant.
    // [revert: drop `shouldDropBufferedForEpoch(held) &&` from
    // lostToSupersession → this notifies of a loss that did not happen]
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "D1",
      eol: "\n",
      canWrite: false,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // same pair, write revoked
    // The reseed really happened, so the silence cannot be the content conjunct
    // standing in for the lineage one.
    expect(view.state.sliceDoc()).toBe("D1");
    commit(false);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });

  it("CHARACTERISATION: the ordinary same-lineage ack notifies nothing", () => {
    // Labelled honestly: BOTH conjuncts are false here (the lineage did not move
    // AND the document carries exactly the bytes we posted), so no single-conjunct
    // regression can red it — it is not a pin for either half. It stays because it
    // documents the everyday path end-to-end and would still catch a gross
    // regression that notifies unconditionally. The single-conjunct detectors at
    // this seam are the test above (lineage) and the "epoch advance carries the
    // in-flight bytes" test (content).
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    seedAndPost(handle, view, 0, 11);
    handle.applyDocument({
      content: "D12",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // our own ack
    commit(false);
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });

  it("a readonly ack + re-grant brings the view forward and replays", () => {
    // A readonly Document always reseeds to the host's bytes while the drain's
    // `!canWrite` guard retains the buffer. When write comes back the drain
    // first makes the view SHOW the held bytes (`showHeld`), then replays them
    // — so screen and disk converge, and a keystroke typed next builds on the
    // held bytes instead of forking off the rewound view.
    // The view is asserted IMMEDIATELY after the re-grant's commit, before the
    // replay's own ack: that final Document carries "sxy" and would reseed the
    // view by itself, so an end-state-only assertion stays green without
    // showHeld.
    // [revert: make editor.ts's `showHeld` a no-op → the view is still "s"
    // after the re-grant commit]
    vi.useFakeTimers();
    const onLocalEditDiscarded = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded });
    handle.applyDocument({
      content: "s",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    vi.advanceTimersByTime(300); // posts "sx" — in flight
    view.dispatch({ changes: { from: view.state.doc.length, insert: "y" } });
    vi.advanceTimersByTime(300); // buffers "sxy"
    handle.applyDocument({
      content: "s",
      eol: "\n",
      canWrite: false,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // write revoked: reseed, buffer held
    commit(false);
    expect(view.state.sliceDoc()).toBe("s");
    handle.applyDocument({
      content: "s",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // re-granted
    expect(view.state.sliceDoc()).toBe("s"); // not yet: the drain does it
    commit(false); // the drain shows "sxy", then posts it
    expect(view.state.sliceDoc()).toBe("sxy");
    expect(editPosts().map((m) => (m as { content: string }).content)).toEqual(["sx", "sxy"]);
    expect((editPosts()[1] as { baseDocVersion: number }).baseDocVersion).toBe(2);
    // The advance is a reseed, not a user edit: it is not read back as a local
    // change, so nothing further is posted once the debounce would have fired.
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(2);
    handle.applyDocument({
      content: "sxy",
      eol: "\n",
      canWrite: true,
      docVersion: 3,
      externalEpoch: 0,
      epochGeneration: 11,
      settledEditId: PAIR.settledEditId,
    }); // the replay's ack
    commit(false);
    expect(editPosts()).toHaveLength(2);
    expect(view.state.sliceDoc()).toBe("sxy");
    expect(onLocalEditDiscarded).not.toHaveBeenCalled();
  });
});

// The two outbound serializer reads — `getDoc` and `liveDoc` — which no
// fixture-level assertion can see.
//
// ⚠️ The two reads are NOT symmetric, so one test cannot gate both (measured by
// two independent reviewers):
//   - `getDoc()` supplies the bytes edit-sync posts. The ok-ack fold is
//     EOL-insensitive (`sameTextIgnoringEol`, edit-sync.ts viewHoldsUnackedEdit), so
//     a wrong-EOL getDoc no longer shows up as a rewind — it shows up on the WIRE:
//     the posted Edit carries the wrong separator. Hence this test asserts the
//     posted bytes literally.
//   - `liveDoc` feeds `aheadOfHost` (editor.ts, `applyDocument`:
//     `const aheadOfHost = liveDoc !== content`) and the same EOL-insensitive
//     fold. An LF-only liveDoc gives a FALSE aheadOfHost on an identical
//     snapshot, but nothing visible follows: the diff against that snapshot is
//     empty, and `replaceViewText` treats an empty change as no reseed. No test
//     here goes red for that fault; the second test pins the outcome (the
//     selection survives), not the comparison.
describe("editor — the outbound serializer pairing (getDoc / liveDoc)", () => {
  it("an ok-ack on a CRLF document folds instead of rewinding (getDoc side)", () => {
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    handle.applyDocument({
      content: "D1\r\n2",
      eol: "\r\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    // The wire carries the document's own EOL.
    expect((editPosts()[0] as { content: string }).content).toBe("D1\r\n23");
    // Keep typing during the in-flight window: buffered, not posted.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "4" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    // ⚠️ The ack must be written out as LITERAL CRLF bytes. Feeding back
    // editPosts()[0].content would compare the serializer against itself and the
    // test would pass whatever getDoc does — the one thing this test exists to
    // catch.
    handle.applyDocument({
      content: "D1\r\n23",
      eol: "\r\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    // No visible rewind: the "4" is still on screen. Read the interior here
    // (sliceDoc() renders LF now), and the wire separately.
    expect(view.state.doc.toString()).toBe("D1\n234");
    commit(false);
    expect(editPosts()).toHaveLength(2);
    expect((editPosts()[1] as { content: string }).content).toBe("D1\r\n234");
  });

  it("an identical CRLF snapshot does not reseed, so multi-range selection survives (liveDoc side)", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "a\r\nb\r\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(4, 5)]),
    });
    expect(view.state.selection.ranges).toHaveLength(2);
    // Byte-identical host snapshot: no text is replaced, so the selection is left
    // alone. An LF-only `liveDoc` alone does not turn this red (the empty-change
    // check in `replaceViewText` still stops the reseed). Restoring the main range
    // when no text was replaced does, and so does an LF-only `liveDoc` with that
    // check removed.
    handle.applyDocument({
      content: "a\r\nb\r\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.selection.ranges).toHaveLength(2);
    expect(view.state.doc.lines).toBe(3);
  });

  it("a sync cycle typed past its ack renders each document once", () => {
    vi.useFakeTimers();
    const { handle, view, commit } = mount();
    // CRLF, so the "\r\n" separator tells the outbound render apart from
    // CodeMirror's own LF reads of the same document.
    const rendered: Text[] = [];
    const proto = Object.getPrototypeOf(view.state.doc) as Text;
    const sliceString = proto.sliceString;
    vi.spyOn(proto, "sliceString").mockImplementation(function (this: Text, from, to, lineSep) {
      if (lineSep === "\r\n") {
        rendered.push(this);
      }
      return sliceString.call(this, from, to, lineSep);
    });
    const seed = { eol: "\r\n", canWrite: true } as const;
    handle.applyDocument({ ...seed, content: "D1\r\n2", docVersion: 1, ...PAIR });
    rendered.length = 0;
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    const posted = view.state.doc;
    vi.advanceTimersByTime(300);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "4" } });
    const ahead = view.state.doc;
    handle.applyDocument({ ...seed, content: "D1\r\n23", docVersion: 2, ...PAIR });
    commit(false);
    vi.advanceTimersByTime(300);
    expect(editPosts().map((m) => (m as { content: string }).content)).toEqual([
      "D1\r\n23",
      "D1\r\n234",
    ]);
    expect(rendered).toHaveLength(2);
    expect(rendered[0]).toBe(posted);
    expect(rendered[1]).toBe(ahead);
  });
});

// (e) CRLF round-trip — uniform CRLF + LF round-trip + DEFENSIVE mixed/CR-only
// seam normalization. The host seeds canonicalDocumentText(document) (see
// document-canonical.ts), so these raw mixed/CR-only inputs never reach the
// seam in production (pinned by document-canonical.test.ts + the
// mixed-eol-roundtrip e2e); these cases characterize that the seam serialises
// under the WIRE eol whatever the content holds, not a user-facing path.
describe("editor — CRLF/LF round-trip uniform scope (e)", () => {
  it("CRLF seed is byte-identical and the line model is clean (no stray \\r in line 1)", () => {
    // Two separate questions now, where sliceDoc() used to answer both: the CM
    // INTERIOR is LF-only, and the OUTBOUND bytes carry the document's own EOL.
    // sliceDoc() answers neither any more — EditorState.lineSeparator is never
    // provided, so it renders LF like doc.toString().
    const { handle, view } = mount();
    handle.applyDocument({
      content: "a\r\nb\r\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    expect(hostBytes(view)).toBe("a\r\nb\r\nc");
    expect(view.state.doc.lines).toBe(3);
    expect(view.state.doc.line(1).text).toBe("a");
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\r\nd" } });
    expect(hostBytes(view)).toBe("a\r\nb\r\nc\r\nd");
    expect(view.state.doc.lines).toBe(4);
  });

  it("LF seed round-trips byte-identically", () => {
    const { handle, view } = mount();
    handle.applyDocument({ content: "a\nb\nc", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // Outbound bytes, not sliceDoc(): EditorState.lineSeparator is never
    // provided, so sliceDoc() always renders LF regardless of the wire eol
    // (see the sibling CRLF/CR-only cases below).
    expect(hostBytes(view)).toBe("a\nb\nc");
    expect(view.state.doc.lines).toBe(3);
    expect(view.state.doc.line(1).text).toBe("a");
  });

  it("mixed-EOL seed serialises under the WIRE eol regardless of content", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "a\r\nb\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Interior: three real lines, no separator inside any of them.
    expect(view.state.doc.lines).toBe(3);
    expect(view.state.doc.line(1).text).toBe("a");
    // Outbound: one uniform EOL — the wire eol the host sent (for a mixed
    // document that is TextDocument.eol, CRLF here), never inferred from content.
    expect(hostBytes(view)).toBe("a\r\nb\r\nc");
  });

  it("CR-only seed serialises under the WIRE eol regardless of content (host seeds canonical; raw CR-only is unreachable in prod)", () => {
    const { handle, view } = mount();
    handle.applyDocument({ content: "a\rb\rc", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // The split on /\r\n?|\n/ drops the lone CRs, so the CM interior is LF.
    // ⚠️ sliceDoc() cannot observe the EOL: with EditorState.lineSeparator never
    // provided it renders LF whatever the facet holds, so an assertion on it would
    // stay green even for "\r\n". Assert the OUTBOUND read, which can see it: the
    // wire eol is "\n" (what the host would send), so the bytes are LF.
    expect(view.state.doc.lines).toBe(3);
    expect(hostBytes(view)).toBe("a\nb\nc");
  });
});

// (f) Plain typing / paste round-trip — dispatch posts the exact Edit content.
describe("editor — plain typing + paste round-trip posts the exact Edit (f)", () => {
  it("a programmatic insert round-trips through sliceDoc + posts the exact Edit content", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "typed" } });
    expect(view.state.sliceDoc()).toBe("seedtyped");
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    const call = editPosts()[0] as {
      type: string;
      content: string;
      baseDocVersion: number;
    };
    expect(call.type).toBe("edit");
    expect(call.content).toBe("seedtyped");
    expect(call.baseDocVersion).toBe(1);
  });

  it("a paste-shaped insert (large block) round-trips and posts the exact pasted content", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    const paste = "Para one.\n\nPara two with `code`.\n\n- list a\n- list b\n";
    view.dispatch({ changes: { from: 0, insert: paste } });
    expect(view.state.sliceDoc()).toBe(paste);
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    const call = editPosts()[0] as { content: string };
    expect(call.content).toBe(paste);
  });
});

// (g) Parse-failure-shaped seed: identical snapshot-object shape, same flip pattern.
describe("editor — parse-failure-shaped seed still tracks canWrite (g)", () => {
  it("applyDocument({ content, eol, canWrite: false, docVersion: v, ...PAIR }) → readOnly+editable=false; canWrite:true, docVersion:v+1 → readOnly+editable=true", () => {
    const { handle, view } = mount({ state: makeState({ canWrite: true }) });
    handle.applyDocument({
      content: "raw with [broken",
      eol: "\n",
      canWrite: false,
      docVersion: 1,
      ...PAIR,
    });
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    handle.applyDocument({
      content: "raw with [broken",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.readOnly).toBe(false);
    expect(view.state.facet(EditorView.editable)).toBe(true);
  });
});

// (k) dispose() cancels the pending flush — no empty-string Edit.
describe("editor — dispose cancels pending flush (k)", () => {
  it("typing then dispose BEFORE debounce fires posts NO Edit", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    expect(postMessage).not.toHaveBeenCalled();
    handle.dispose();
    vi.advanceTimersByTime(1000);
    expect(postMessage).not.toHaveBeenCalled();
  });
});

// dispose() also cancels a handoff still waiting on an ack: the wait must not
// outlive the view, and a teardown is not reported to the shell as "unsynced".
describe("editor — dispose cancels a waiting handoff", () => {
  it("a handoff waiting at dispose posts nothing, tells the shell nothing, and leaves no timer", async () => {
    const { runScopeHandlers } = await import("@codemirror/view");
    vi.useFakeTimers();
    const onHandoffSynced = vi.fn();
    const { handle, view } = mount({ onHandoffSynced });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    // happy-dom's CM platform detection is non-deterministic, so fire BOTH
    // Ctrl-j and Cmd-j; exactly one resolves to Mod-j.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "j", ...mods, bubbles: true, cancelable: true }),
        "editor"
      );
    }
    // The chord flushed the Edit; it is in flight, un-acked, so the handoff waits.
    expect(editPosts().map((m) => (m as { content: string }).content)).toEqual(["seedx"]);
    handle.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(onHandoffSynced).not.toHaveBeenCalled();
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string })?.type === "codex-context-handoff"
      )
    ).toEqual([]);
  });
});

// V-M13(a) (C3): debounce-driven first-post path throw surface.
// postEditMessage catches a throw and dispatches send-failure; without
// this guard, editInFlight would stay true forever (no Document arrives
// because the host never received the Edit). Pin via injecting a host
// mock whose postMessage throws on the FIRST call only.
describe("editor — postEditMessage debounce-path throw surface (V-M13(a))", () => {
  it("dispatches send-failure + logs console.error when the first debounced post throws", async () => {
    vi.useFakeTimers();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Replace the postMessage mock for this test only — throws on the first
    // edit post. Scoped to type==="edit" so orthogonal lint-diagnostics posts
    // (from the debounced compute that fires in the same timer window) do not
    // consume the throw slot before the edit arrives.
    let calls = 0;
    postMessage.mockImplementation((m) => {
      if ((m as { type?: string })?.type === "edit") {
        calls++;
        if (calls === 1) {
          throw new Error("structuredClone failed");
        }
      }
    });
    const dispatchSpy = vi.fn();
    const { handle, view } = mount({ onDispatch: dispatchSpy });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    vi.advanceTimersByTime(300);
    // send-failure dispatched (catch arm) and NO post-edit: the reducer's
    // in-flight flag is raised only for an Edit that actually left.
    const types = dispatchSpy.mock.calls.map(([a]) => (a as { type: string }).type);
    expect(types).not.toContain("post-edit");
    expect(types).toContain("send-failure");
    // The send-failure action carries the host's throw message.
    const errAction = dispatchSpy.mock.calls.find(
      ([a]) => (a as { type: string }).type === "send-failure"
    )?.[0] as { message: string };
    expect(errAction.message).toContain("structuredClone failed");
    // One [quoll] log surfaces the throw.
    const quollLogs = consoleSpy.mock.calls.filter(
      (args) => typeof args[0] === "string" && args[0].includes("[quoll] postMessage(edit) failed")
    );
    expect(quollLogs.length).toBe(1);
    consoleSpy.mockRestore();
  });
});

// V-M13(b): a throw from `dispatch` itself, inside postEditMessage's onError
// callback, must not propagate out of the debounce-driven flush. Without a
// guard around this inner dispatch call, editInFlight (set true by the prior
// post-edit dispatch) would never be cleared by send-failure, silently
// blocking all further edits (state.ts's post-edit case: `if (editInFlight)
// return state`).
describe("editor — postEditMessage survives a throwing send-failure dispatch (V-M13(b))", () => {
  it("logs and does not propagate when the send-failure dispatch itself throws", () => {
    vi.useFakeTimers();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    postMessage.mockImplementation((m) => {
      if ((m as { type?: string })?.type === "edit") {
        calls++;
        if (calls === 1) {
          throw new Error("structuredClone failed");
        }
      }
    });
    const dispatchSpy = vi.fn((action: Action) => {
      if (action.type === "send-failure") {
        throw new Error("dispatch exploded");
      }
    });
    const { handle, view } = mount({ onDispatch: dispatchSpy });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    // Must not throw out of the debounce-driven flush.
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    const quollLogs = consoleSpy.mock.calls.filter(
      (args) =>
        typeof args[0] === "string" &&
        args[0].includes("[quoll] send-failure dispatch itself failed")
    );
    expect(quollLogs.length).toBe(1);
    // The inner catch must fully absorb the throw — safePostMessage's own
    // outer onError catcher (safe-post-message.ts) must never see it, or the
    // error would surface twice.
    const outerLogs = consoleSpy.mock.calls.filter(
      (args) =>
        typeof args[0] === "string" &&
        args[0].includes("[quoll] onError for postMessage(edit) failed")
    );
    expect(outerLogs.length).toBe(0);
    consoleSpy.mockRestore();
  });
});

// V-M14: a throw from `dispatch` on the post-edit action itself (the FIRST
// dispatch call in postEditMessage, before the Edit message is even built)
// must not propagate out of the debounce-driven flush. Symmetric with
// V-M13(b)'s guard around the send-failure dispatch.
describe("editor — postEditMessage survives a throwing post-edit dispatch (V-M14)", () => {
  it("logs and does not propagate when the post-edit dispatch itself throws, and still posts the edit", () => {
    vi.useFakeTimers();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dispatchSpy = vi.fn((action: Action) => {
      if (action.type === "post-edit") {
        throw new Error("post-edit dispatch exploded");
      }
    });
    const { handle, view } = mount({ onDispatch: dispatchSpy });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    // Must not throw out of the debounce-driven flush.
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    const quollLogs = consoleSpy.mock.calls.filter(
      (args) =>
        typeof args[0] === "string" && args[0].includes("[quoll] post-edit dispatch itself failed")
    );
    expect(quollLogs.length).toBe(1);
    // The dispatch throw is swallowed, not a short-circuit — the Edit message
    // still ships to the host afterward.
    expect(editPosts()).toHaveLength(1);
    consoleSpy.mockRestore();
  });
});

// Oversized doc: an edit whose content exceeds MAX_CONTENT_LENGTH would be
// silently dropped by the host boundary validator (isBoundedContent →
// console.warn, no acknowledgement), so the webview MUST intercept it on the
// post path and route it to the send-failure banner. Without the gate the
// over-limit `edit` posts, editInFlight latches on the ack that never comes,
// and every later keystroke replay-drops with NO user-visible signal.
describe("editor — oversized edit is gated to the send-failure banner (oversized-doc)", () => {
  it(
    "an over-limit doc posts NO edit, dispatches send-failure, and never latches post-edit",
    () => {
      vi.useFakeTimers();
      let state = makeState();
      const dispatchSpy = vi.fn((action: Action) => {
        state = reducer(state, action);
        m.setState(state);
        m.commit(state.editInFlight);
      });
      const m = mount({ state, onDispatch: dispatchSpy });
      const { handle, view } = m;
      handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
      // Replace the whole doc with an over-limit body (one code unit past the cap).
      const oversized = "a".repeat(MAX_CONTENT_LENGTH + 1);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: oversized } });
      vi.advanceTimersByTime(300);
      // The over-limit edit is intercepted on the post path — nothing reaches the host.
      expect(editPosts()).toHaveLength(0);
      const types = dispatchSpy.mock.calls.map(([a]) => (a as { type: string }).type);
      // send-failure surfaces the banner; post-edit is NEVER dispatched, so the
      // reducer's editInFlight cannot latch.
      expect(types).toContain("send-failure");
      expect(types).not.toContain("post-edit");
      const errAction = dispatchSpy.mock.calls.find(
        ([a]) => (a as { type: string }).type === "send-failure"
      )?.[0] as { message: string };
      expect(errAction.message).toMatch(/too large/i);
      expect(state.editInFlight).toBe(false);
      expect(hostBytes(view)).toBe(oversized);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "smaller" } });
      expect(state.sendFailure).toBeNull();
      expect(editPosts()).toHaveLength(0);
      vi.advanceTimersByTime(300);
      expect(editPosts()).toHaveLength(1);
      expect((editPosts()[0] as { content: string }).content).toBe("smaller");
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );

  it(
    "an at-limit doc (exactly MAX_CONTENT_LENGTH) still posts a normal edit",
    () => {
      vi.useFakeTimers();
      const { handle, view } = mount();
      handle.applyDocument({ content: "", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
      // Exactly the cap is BOUNDED (isBoundedContent uses `<=`), so it must post.
      const atLimit = "a".repeat(MAX_CONTENT_LENGTH);
      view.dispatch({ changes: { from: 0, insert: atLimit } });
      vi.advanceTimersByTime(300);
      expect(editPosts()).toHaveLength(1);
      const call = editPosts()[0] as { content: string };
      expect(call.content.length).toBe(MAX_CONTENT_LENGTH);
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );
});

// (l) Atomic seed transaction — no readonly-empty intermediate.
describe("editor — atomic seed transaction (l)", () => {
  it("seeding from a readonly prior state lands BOTH the new doc AND editable=true in ONE update", async () => {
    const { handle, view } = mount();
    handle.applyDocument({ content: "old", eol: "\n", canWrite: false, docVersion: 1, ...PAIR });
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    const observed: Array<{ doc: string; editable: boolean; readOnly: boolean }> = [];
    const { StateEffect } = await import("@codemirror/state");
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        EditorView.updateListener.of((u) => {
          observed.push({
            doc: u.state.sliceDoc(),
            editable: u.state.facet(EditorView.editable),
            readOnly: u.state.readOnly,
          });
        })
      ),
    });
    observed.length = 0;
    handle.applyDocument({ content: "new", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(observed.length).toBe(1);
    expect(observed[0]).toEqual({ doc: "new", editable: true, readOnly: false });
  });
});

// (m) CSP nonce reaches EditorView.cspNonce facet.
describe("editor — nonce reaches EditorView.cspNonce facet (m)", () => {
  it("nonce param is on view.state.facet(EditorView.cspNonce)", () => {
    const { view } = mount({ nonce: "test-nonce" });
    expect(view.state.facet(EditorView.cspNonce)).toBe("test-nonce");
  });
});

// (n) GFM tree is active (Strikethrough / Table / TaskMarker nodes present).
describe("editor — GFM tree active (n)", () => {
  it("strike + table + task fixture produces Strikethrough / Table / TaskMarker nodes", () => {
    const { handle, view } = mount();
    const fixture = "~~s~~\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n- [ ] task";
    handle.applyDocument({ content: fixture, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // fullTree, not a bare ensureSyntaxTree + null check: only the RETURNED tree is
    // walked here, and fullTree throws with the coverage numbers instead of leaving the
    // caller to hand-roll the guard.
    const tree = fullTree(view.state);
    const seen = new Set<string>();
    tree.iterate({
      enter: (node) => {
        seen.add(node.name);
      },
    });
    expect(seen).toContain("Strikethrough");
    expect(seen).toContain("Table");
    expect(seen).toContain("TaskMarker");
  });
});

// (p) Host-seed transactions are excluded from undo history.
describe("editor — host-seed dispatch excluded from undo history (p)", () => {
  it("undo returns false after seed; real edits are undoable; reseed does not add to history", async () => {
    const { undo } = await import("@codemirror/commands");
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    expect(undo(view)).toBe(false);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    expect(undo(view)).toBe(true);
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(undo(view)).toBe(false);
  });
});

// (q) Caret survives a reseed where view doc diverged past the host snapshot.
// Repro: user keeps typing during an accept round-trip; the host's ack carries
// the pre-typing snapshot; applyDocument's needsReseed branch fires a wholesale
// 0..doc.length replace which collapses the selection through CM's default
// change mapping. The caret is captured before the reseed and re-applied
// (clamped to the new doc bounds) so the user keeps editing where they were.
describe("editor — caret preserved across accept-and-reseed (q)", () => {
  it("caret at mid-doc stays put when reseed shrinks the doc past the user's typing", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Move caret to position 3 (between "hel" and "lo world").
    view.dispatch({ selection: { anchor: 3 } });
    expect(view.state.selection.main.head).toBe(3);
    // User typed 'X' at the tail — still inside the debounce window, so the
    // view doc diverges past the rawText we're about to reseed with.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "X" } });
    expect(view.state.sliceDoc()).toBe("hello worldX");
    // A FOREIGN write (epoch advance) arrives without the in-window 'X'. A
    // Document on our own lineage would fold over the held keystroke; a
    // foreign one supersedes it, so needsReseed = true.
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: PAIR.externalEpoch + 1,
      epochGeneration: PAIR.epochGeneration,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("hello world");
    // The user's caret was at position 3 — well within the new doc
    // length (11). It must stay at 3 rather than being remapped to the
    // change boundary.
    expect(view.state.selection.main.head).toBe(3);
    expect(view.state.selection.main.anchor).toBe(3);
  });

  it("caret past the new doc end is clamped to the end instead of resetting to 0", () => {
    const { handle, view } = mount();
    handle.applyDocument({ content: "hi", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // User types two characters at end; caret follows the typing.
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "ab" },
      selection: { anchor: 4 },
    });
    expect(view.state.sliceDoc()).toBe("hiab");
    expect(view.state.selection.main.head).toBe(4);
    // Reseed to the shorter host snapshot — caret was past new end. A FOREIGN
    // write (epoch advance): on our own lineage the held "ab" would fold.
    handle.applyDocument({
      content: "hi",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: PAIR.externalEpoch + 1,
      epochGeneration: PAIR.epochGeneration,
      settledEditId: PAIR.settledEditId,
    });
    expect(view.state.sliceDoc()).toBe("hi");
    // Clamp to new doc length (2). NOT zero, NOT the original 4.
    expect(view.state.selection.main.head).toBe(2);
  });

  it("caret is clamped to 0 when reseed empties the doc", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 5 } });
    expect(view.state.selection.main.head).toBe(5);
    handle.applyDocument({ content: "", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.sliceDoc()).toBe("");
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.selection.main.anchor).toBe(0);
  });

  it("caret inside the replaced span keeps its offset", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Between "wo" and "rld" — strictly inside the "world" → "earth" change.
    view.dispatch({ selection: { anchor: 8 } });
    handle.applyDocument({
      content: "hello earth",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.sliceDoc()).toBe("hello earth");
    // CM's default mapping would collapse it to 6, the start of the change.
    expect(view.state.selection.main.head).toBe(8);
    expect(view.state.selection.main.anchor).toBe(8);
  });

  it("range selection is preserved when both endpoints fit in the new doc", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 1, head: 5 } });
    handle.applyDocument({
      content: "hello worldX",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.selection.main.anchor).toBe(1);
    expect(view.state.selection.main.head).toBe(5);
  });

  it("range selection is clamped when the reseed doc is shorter than head", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 3, head: 8 } });
    handle.applyDocument({ content: "hello", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.selection.main.anchor).toBe(3);
    expect(view.state.selection.main.head).toBe(5);
  });

  it("range selection is clamped when both anchor and head exceed the reseed doc length", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 7, head: 9 } });
    handle.applyDocument({ content: "hi", eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.selection.main.anchor).toBe(2);
    expect(view.state.selection.main.head).toBe(2);
  });

  it("same-content reseed (needsReseed=false) does NOT disturb the selection", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 3, head: 6 } });
    expect(view.state.selection.main.anchor).toBe(3);
    expect(view.state.selection.main.head).toBe(6);
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.sliceDoc()).toBe("hello world");
    expect(view.state.selection.main.anchor).toBe(3);
    expect(view.state.selection.main.head).toBe(6);
  });

  it("multi-cursor is collapsed to main-only on reseed (KISS intentional)", async () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    const { EditorSelection } = await import("@codemirror/state");
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(7)]),
    });
    expect(view.state.selection.ranges.length).toBe(2);
    handle.applyDocument({
      content: "hello world!",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.selection.ranges.length).toBe(1);
    expect(view.state.selection.main.head).toBe(3);
  });

  it("an EOL-only reseed keeps every cursor (no change, so no selection to restore)", () => {
    const { handle, view } = mount();
    handle.applyDocument({ content: "a\nb\nc", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(3)]),
    });
    handle.applyDocument({
      content: "a\r\nb\r\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(hostBytes(view)).toBe("a\r\nb\r\nc");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([1, 3]);
    expect(view.state.selection.ranges.length).toBe(2);
  });

  it("seeding guard resets to false even when dispatch throws inside applyDocument", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({ content: "initial", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    const spy = vi.spyOn(view, "dispatch").mockImplementationOnce(() => {
      throw new Error("dispatch test throw");
    });
    try {
      expect(() =>
        handle.applyDocument({
          content: "other",
          eol: "\n",
          canWrite: true,
          docVersion: 2,
          ...PAIR,
        })
      ).toThrow("dispatch test throw");
    } finally {
      spy.mockRestore();
    }
    // seeding must be false — a subsequent user dispatch must reach onLocalChange.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
    vi.advanceTimersByTime(300);
    expect(postMessage).toHaveBeenCalled();
  });
});

describe("editor — local-edit-attempt + discardBuffer on docChanged", () => {
  it("dispatches local-edit-attempt + calls discardBuffer when sendFailure is set", () => {
    const onDispatch = vi.fn();
    const stateWithError: WebviewState = {
      ...makeState(),
      sendFailure: "Could not send edit to host: transport failed",
    };
    const { view, handle } = mount({
      state: stateWithError,
      onDispatch,
    });
    handle.applyDocument({ content: "hello\n", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });

    // Programmatic transaction stands in for a keystroke.
    view.dispatch({
      changes: { from: view.state.doc.length, insert: "x" },
    });

    // local-edit-attempt fired (synchronous inside the updateListener).
    const localEditCalls = onDispatch.mock.calls.filter(
      ([action]) => (action as { type: string }).type === "local-edit-attempt"
    );
    expect(localEditCalls.length).toBe(1);
  });

  it("does NOT dispatch local-edit-attempt when sendFailure is null", () => {
    const onDispatch = vi.fn();
    const { view, handle } = mount({
      state: makeState(),
      onDispatch,
    });
    handle.applyDocument({ content: "hello\n", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });

    view.dispatch({
      changes: { from: view.state.doc.length, insert: "x" },
    });

    const localEditCalls = onDispatch.mock.calls.filter(
      ([action]) => (action as { type: string }).type === "local-edit-attempt"
    );
    expect(localEditCalls.length).toBe(0);
  });

  it("on retry-keystroke, the synchronous drain does NOT replay stale buffered bytes", () => {
    vi.useFakeTimers();
    let state = makeState();
    const m = mount({
      state,
      onDispatch: (action) => {
        state = reducer(state, action);
        m.setState(state);
        m.commit(state.editInFlight);
      },
    });
    m.handle.applyDocument({
      content: "safe\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    m.view.dispatch({ changes: { from: m.view.state.doc.length, insert: "X" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    m.view.dispatch({ changes: { from: m.view.state.doc.length, insert: "Y" } });
    vi.advanceTimersByTime(300);
    expect(editPosts()).toHaveLength(1);
    postMessage.mockImplementationOnce(() => {
      throw new Error("transport failed");
    });
    m.handle.flushPending();
    expect(state.sendFailure).toContain("transport failed");
    // Edit 1 is still unacked: the failed force-post must not release it.
    expect(state.editInFlight).toBe(true);
    expect(editPosts()).toHaveLength(2);
    m.view.dispatch({ changes: { from: m.view.state.doc.length, insert: "Z" } });
    // The retry clears the buffer before dispatch synchronously re-enters the drain.
    expect(state.sendFailure).toBeNull();
    expect(editPosts()).toHaveLength(2);
    vi.advanceTimersByTime(300);
    // Single-flight: the retry waits for Edit 1's ack.
    expect(editPosts()).toHaveLength(2);
    m.handle.applyDocument({
      content: "safe\nX",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      externalEpoch: 0,
      epochGeneration: 1,
      settledEditId: 1,
    });
    state = reducer(state, {
      type: "document",
      docVersion: 2,
      canWrite: true,
      themeKind: state.theme,
    });
    m.setState(state);
    m.commit(state.editInFlight);
    expect(editPosts()).toHaveLength(3);
    expect((editPosts().at(-1) as { content: string }).content).toBe("safe\nXYZ");
  });
});

describe("editor — list hang-indent wiring", () => {
  it("registers the list hang-indent plugin and decorates a seeded list line", () => {
    const m = mount();
    m.handle.applyDocument({
      content: `- ${"word ".repeat(40)}`,
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Wiring: the const ViewPlugin is registered AND exposes its decorations
    // accessor on the mounted view (proves the `{ decorations }` wiring, not
    // just registration). `.toBeDefined()` is viewport-independent (happy-dom
    // may report an empty viewport, so we don't assert `.size` on the live
    // plugin here).
    const plugin = m.view.plugin(listHangIndent);
    expect(plugin).not.toBeNull();
    expect(plugin?.decorations).toBeDefined();
    // Provider produces a line decoration for the seeded list line (computed
    // from the live view state on a forced parse — robust to happy-dom's
    // empty viewport / lazy syntax tree).
    const tree = fullTree(m.view.state);
    const set = buildListHangIndent({
      state: m.view.state,
      selection: m.view.state.selection,
      visibleRanges: [{ from: 0, to: m.view.state.doc.length }],
      tree,
    });
    expect(set.size).toBeGreaterThan(0);
    m.unmount();
  });
});

// (r) Block-on-open via the REAL applyDocument seed (not just create()).
describe("editor — frontmatter block-on-open via applyDocument seed (r)", () => {
  it("a frontmatter doc seeds COLLAPSED, span on the de-markdown facet", async () => {
    const { frontmatterBlockField } = await import("../../src/webview/cm/frontmatter/index.js");
    const { quollSyntaxExclusionZones } = await import(
      "../../src/webview/cm/decorations/orchestrator.js"
    );
    const { handle, view } = mount();
    handle.applyDocument({
      content: "---\ntitle: x\n---\n\n# Body\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    expect(view.state.field(frontmatterBlockField).kind).toBe("collapsed");
    expect(view.state.facet(quollSyntaxExclusionZones)).toEqual([{ from: 0, to: 16 }]);
  });

  it("round-trips byte-identically through applyDocument (no injection)", () => {
    const { handle, view } = mount();
    const fm = "---\ntitle: x\n---\n\nbody\n";
    handle.applyDocument({ content: fm, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    expect(view.state.sliceDoc()).toBe(fm);
  });
});

// (s) ArrowUp is actually REGISTERED in the editor keymap (not just callable).
describe("editor — frontmatter ArrowUp reveal is registered (s)", () => {
  it("runScopeHandlers ArrowUp from the line below reveals through the live keymap", async () => {
    const { runScopeHandlers } = await import("@codemirror/view");
    const { frontmatterBlockField } = await import("../../src/webview/cm/frontmatter/index.js");
    const { handle, view } = mount();
    handle.applyDocument({
      content: "---\ntitle: x\n---\n\n# Body\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: { anchor: 17 } }); // line directly below the block (TO+1)
    const handled = runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key: "ArrowUp" }),
      "editor"
    );
    expect(handled).toBe(true);
    expect(view.state.field(frontmatterBlockField).kind).toBe("revealed");
    // Caret leaving re-collapses through the live stack.
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.state.field(frontmatterBlockField).kind).toBe("collapsed");
  });
});

// (t) A host reseed mid-reveal preserves the reveal (eh#1) — through applyDocument.
describe("editor — host reseed preserves an active reveal (t)", () => {
  it("applyDocument while revealed (caret in span, still writable) keeps it revealed", async () => {
    const { frontmatterBlockField, revealFrontmatterAt } = await import(
      "../../src/webview/cm/frontmatter/index.js"
    );
    const { handle, view } = mount();
    handle.applyDocument({
      content: "---\ntitle: x\n---\n\n# Body\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    revealFrontmatterAt(view, 6);
    expect(view.state.field(frontmatterBlockField).kind).toBe("revealed");
    handle.applyDocument({
      content: "---\ntitle: x2\n---\n\n# Body\n",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(view.state.field(frontmatterBlockField).kind).toBe("revealed");
  });

  it("a canWrite-only reseed (same content, write revoked) collapses an active reveal", async () => {
    // The canWrite-only path: applyDocument with identical bytes makes no doc
    // change (tr.docChanged=false → skips reducer branch 0); the editable/readOnly
    // reconfigure flips writability so the post-branch normalization collapses.
    const { frontmatterBlockField, revealFrontmatterAt } = await import(
      "../../src/webview/cm/frontmatter/index.js"
    );
    const doc = "---\ntitle: x\n---\n\n# Body\n";
    const { handle, view } = mount();
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    revealFrontmatterAt(view, 6);
    expect(view.state.field(frontmatterBlockField).kind).toBe("revealed");
    handle.applyDocument({ content: doc, eol: "\n", canWrite: false, docVersion: 2, ...PAIR }); // same bytes, write revoked
    expect(view.state.field(frontmatterBlockField).kind).toBe("collapsed");
  });
});

describe("editor — block-style wiring", () => {
  it("registers BOTH the blockquote-rule and fenced-code-panel plugins and decorates a seeded blockquote", () => {
    const m = mount();
    m.handle.applyDocument({
      content: "> quoted line one\n> quoted line two",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Wiring: both const ViewPlugins are registered AND expose their decorations
    // accessor (proves `{ decorations }` wiring, not just registration).
    const bq = m.view.plugin(blockquoteRule);
    const fc = m.view.plugin(fencedCodePanel);
    expect(bq).not.toBeNull();
    expect(bq?.decorations).toBeDefined();
    expect(fc).not.toBeNull();
    expect(fc?.decorations).toBeDefined();
    // Provider produces line decorations for the seeded blockquote (computed
    // from a forced parse — robust to happy-dom's empty viewport).
    const tree = fullTree(m.view.state);
    const set = buildBlockquoteRule({
      state: m.view.state,
      selection: m.view.state.selection,
      visibleRanges: [{ from: 0, to: m.view.state.doc.length }],
      tree,
    });
    expect(set.size).toBeGreaterThan(0);
    m.unmount();
  });
});

// (u) Real task-checkbox provider is de-markdowned inside revealed frontmatter (Codex #6).
describe("editor — revealed frontmatter de-markdowns the real task-checkbox provider (u)", () => {
  it("a task-shaped body line renders NO checkbox widget when revealed", async () => {
    const { revealFrontmatterAt } = await import("../../src/webview/cm/frontmatter/index.js");
    const { handle, view } = mount();
    // Body line `- [ ] x` parses as a Task; the exclusion zone must drop the
    // checkbox widget the taskCheckboxReveal provider would emit.
    const doc = "---\n- [ ] x\n---\n\nbody\n";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // Anchor 0 is in-span, on the fence line (line 1 `---`), NOT the task line
    // [4,11]. The provider's caret-on-line reveal-trigger therefore does NOT
    // suppress the checkbox — only the quollSyntaxExclusionZones contribution
    // can. Anchor 4 (on the task line) would make this test vacuous: the
    // provider would early-return regardless of the exclusion zone.
    revealFrontmatterAt(view, 0);
    expect(
      view.state.field(
        (await import("../../src/webview/cm/frontmatter/index.js")).frontmatterBlockField
      ).kind
    ).toBe("revealed");
    // No CheckboxWidget anywhere in the rendered decoration sources within [0, span.to].
    const fmTo = "---\n- [ ] x\n---".length;
    let checkboxes = 0;
    for (const source of view.state.facet(EditorView.decorations)) {
      const set = typeof source === "function" ? source(view) : source;
      const iter = set.iter();
      while (iter.value !== null) {
        const w = (iter.value.spec as { widget?: { constructor?: { name?: string } } }).widget;
        if (iter.from < fmTo && w && w.constructor && w.constructor.name === "CheckboxWidget") {
          checkboxes += 1;
        }
        iter.next();
      }
    }
    expect(checkboxes).toBe(0);
  });
});

// Task 3: the Mod-Alt-k context-handoff keymap is actually registered in the
// editor extension array (guards against a silent removal — compile + manual
// smoke alone would not catch it).
describe("editor — context-handoff keymap is registered", () => {
  it("Mod-Alt-k reaches the host as a context-handoff message", async () => {
    const { runScopeHandlers } = await import("@codemirror/view");
    const { EditorSelection } = await import("@codemirror/state");
    const { view, handle } = mount();
    handle.applyDocument({
      content: "line1\nline2\nline3",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Select within lines 1–2 (offset 8 is inside line2).
    view.dispatch({ selection: EditorSelection.single(0, 8) });
    // happy-dom's CM platform detection is non-deterministic, so fire BOTH
    // Ctrl-Alt-k and Cmd-Alt-k; exactly one resolves to Mod-Alt-k and posts.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", {
          key: "k",
          altKey: true,
          ...mods,
          bubbles: true,
          cancelable: true,
        }),
        "editor"
      );
    }
    // The command posts once edit-sync reports the host holds the view's text
    // (here: at once), from a promise continuation.
    await new Promise<void>((r) => setTimeout(r, 0));
    const handoff = postMessage.mock.calls
      .map((c) => c[0])
      .find(
        (m): m is { type: string } => !!m && (m as { type?: unknown }).type === "context-handoff"
      );
    expect(handoff).toMatchObject({
      type: "context-handoff",
      hasSelection: true,
      startLine: 1,
      endLine: 2,
    });
  });
});

// Folding is wired into the live editor extension array (guards against silent
// removal). The NON-VACUOUS guard is the `.cm-foldGutter` DOM, mounted ONLY by
// quollFolding()'s foldGutter(): a foldCode/foldedRanges check would pass
// vacuously because lang-markdown's foldNodeProp + CM's maybeEnable self-enable
// folding even without quollFolding() wired (see docs/LEARNING.md). The foldCode
// and byte-identical-reseed cases below are kept as behaviour checks.
describe("editor — folding is registered", () => {
  it("mounts the fold gutter (proves quollFolding is wired)", () => {
    const { view, handle } = mount();
    handle.applyDocument({
      content: "- a\n  - b\n  - c\n- d\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // `.cm-foldGutter` is mounted ONLY by quollFolding()'s foldGutter() — absent
    // without the extension, present with it. The non-vacuous wiring proof.
    expect(view.dom.querySelector(".cm-foldGutter")).not.toBeNull();
  });

  it("a nested-list parent folds via the foldCode command", async () => {
    const { foldCode, foldedRanges } = await import("@codemirror/language");
    const { EditorSelection } = await import("@codemirror/state");
    const { view, handle } = mount();
    handle.applyDocument({
      content: "- a\n  - b\n  - c\n- d\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    view.dispatch({ selection: EditorSelection.cursor(0) }); // caret on "- a"
    expect(foldCode(view)).toBe(true);
    expect(foldedRanges(view.state).size).toBe(1);
  });

  it("a fold survives a byte-identical host reseed (ephemeral-per-open contract)", async () => {
    const { foldCode, foldedRanges } = await import("@codemirror/language");
    const { EditorSelection } = await import("@codemirror/state");
    const { view, handle } = mount();
    const doc = "- a\n  - b\n  - c\n- d\n";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(foldCode(view)).toBe(true);
    expect(foldedRanges(view.state).size).toBe(1);
    // Byte-identical reseed: applyDocument computes needsReseed=false, so it
    // dispatches NEITHER changes NOR a selection → foldState is untouched
    // (native clearTouchedFolds does not fire). The fold persists. Pins the
    // Resolution #1 "folds survive an external reseed" claim through the real
    // applyDocument path (error-handler review, Confidence 85).
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(foldedRanges(view.state).size).toBe(1);
  });
});

// Wiring guard: editor.ts must mount quollMarkdownLanguage(), so the fold-range
// subtraction reaches the LIVE editor (Codex Conf-95). Dropping the wiring (or
// reverting to inline markdown({ base })) turns this red.
describe("editor — blockquotes are not foldable through the live editor (wiring)", () => {
  it("blockquote line yields no foldable range; heading line does", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "# H\nbody1\nbody2\n\n> quote1\n> quote2\n",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    settledView(view, 5000);
    const headingLine = view.state.doc.lineAt(0);
    const quotePos = view.state.doc.toString().indexOf("> quote1");
    const quoteLine = view.state.doc.lineAt(quotePos);
    expect(foldable(view.state, quoteLine.from, quoteLine.to)).toBeNull();
    expect(foldable(view.state, headingLine.from, headingLine.to)).not.toBeNull();
  });
});

describe("caret handoff (applyRemoteCaret + caret-report)", () => {
  const caretReports = () =>
    postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => (m as { type?: string })?.type === "caret-report");

  it("applyRemoteCaret moves the selection to the applyCaret offset and posts NO caret-report", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld\n!",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset(); // drop seed-driven posts (e.g. lint-diagnostics)
    handle.applyRemoteCaret({ line: 1, character: 2 });
    // line 1 ("world") starts at offset 6; character 2 → offset 8.
    const expected = applyCaret(view.state.doc, { line: 1, character: 2 });
    expect(expected).toBe(8);
    expect(view.state.selection.main.head).toBe(expected);
    expect(view.state.selection.main.empty).toBe(true);
    // Echo suppression: the applied caret must not bounce back as a report.
    expect(caretReports()).toHaveLength(0);
  });

  it("a user selection change posts a caret-report (debounced) with 0-based line/character", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    // Stand in for a user caret move (selection-only dispatch; not seeding, not remote).
    view.dispatch({ selection: { anchor: 3 } });
    // Debounced: nothing posts synchronously (bounds the per-selectionSet flood).
    expect(caretReports()).toHaveLength(0);
    vi.advanceTimersByTime(100);
    const reports = caretReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ type: "caret-report", line: 0, character: 3 });
  });

  it("coalesces a burst of selection changes into ONE trailing caret-report", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    // A drag-selection / rapid caret walk fires selectionSet many times inside
    // the debounce window; only the LAST survives as a single post.
    view.dispatch({ selection: { anchor: 1 } });
    view.dispatch({ selection: { anchor: 2 } });
    view.dispatch({ selection: { anchor: 5 } });
    expect(caretReports()).toHaveLength(0); // all still debounced — bounded traffic
    vi.advanceTimersByTime(100);
    const reports = caretReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ type: "caret-report", line: 0, character: 5 });
  });

  it("coalesces a burst of range selections to ONE report carrying the LAST selectedChars", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    // A drag-select that grows: each dispatch changes the selection length; only
    // the final extent must survive (latest-wins through the debounce).
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    expect(caretReports()).toHaveLength(0); // still debounced
    vi.advanceTimersByTime(100);
    const reports = caretReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ type: "caret-report", character: 5, selectedChars: 5 });
  });

  it("reports the primary-selection char count; a collapsed caret reports 0", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    // A non-empty selection: anchor 1 → head 5 spans 4 code units.
    view.dispatch({ selection: { anchor: 1, head: 5 } });
    vi.advanceTimersByTime(100);
    expect(caretReports()[0]).toMatchObject({ type: "caret-report", selectedChars: 4 });
    // Collapsing back to a cursor reports 0 (drives the `(N selected)` suffix off).
    postMessage.mockReset();
    view.dispatch({ selection: { anchor: 3 } });
    vi.advanceTimersByTime(100);
    expect(caretReports()[0]).toMatchObject({ type: "caret-report", selectedChars: 0 });
  });

  // The "Done when" pin: the pre-switch flush. Moving the caret then switching
  // editors INSIDE the debounce window must still deliver the final caret —
  // and BEFORE switch-to-text (FIFO), so the host applies the just-moved caret
  // to the reopened text editor rather than a stale one.
  it("flushes the pending caret-report BEFORE switch-to-text on the editor switch", async () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    view.dispatch({ selection: { anchor: 4 } });
    expect(caretReports()).toHaveLength(0); // still debounced
    const button = container?.querySelector<HTMLButtonElement>(".quoll-switch-editor-toggle");
    expect(button).not.toBeNull();
    button?.click();
    // The switch gate awaits edit settlement before posting; let it resolve.
    await vi.advanceTimersByTimeAsync(0);
    // FIFO: the force-posted caret-report lands before switch-to-text.
    const order = postMessage.mock.calls
      .map((c) => (c[0] as { type?: string })?.type)
      .filter((t) => t === "caret-report" || t === "switch-to-text");
    expect(order).toEqual(["caret-report", "switch-to-text"]);
    expect(caretReports()[0]).toMatchObject({ type: "caret-report", line: 0, character: 4 });
    // The flush cancelled the trailing timer → no duplicate post follows.
    vi.advanceTimersByTime(100);
    expect(caretReports()).toHaveLength(1);
  });

  it("flushPending() force-posts the pending caret-report (teardown/hide)", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    view.dispatch({ selection: { anchor: 2 } });
    expect(caretReports()).toHaveLength(0); // debounced
    handle.flushPending();
    const reports = caretReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ type: "caret-report", line: 0, character: 2 });
    // Timer was cancelled — no duplicate trailing post.
    vi.advanceTimersByTime(100);
    expect(caretReports()).toHaveLength(1);
  });

  it("dispose() cancels a pending caret-report (no stray post through the destroyed view)", () => {
    vi.useFakeTimers();
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset();
    view.dispatch({ selection: { anchor: 2 } });
    handle.dispose();
    vi.advanceTimersByTime(100);
    expect(caretReports()).toHaveLength(0);
  });

  it("applyRemoteCaret posts no `edit` (selection-only, document untouched)", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "alpha\nbeta",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    const before = view.state.sliceDoc();
    postMessage.mockReset();
    handle.applyRemoteCaret({ line: 0, character: 4 });
    expect(view.state.sliceDoc()).toBe(before); // no document mutation
    expect(editPosts()).toHaveLength(0); // existing helper; no Edit posted
  });

  // Regression: the reverse text→Quoll switch. CodeMirror only PAINTS the cursor
  // while the view is focused (`.cm-focused` — @codemirror/view sets
  // `.cm-cursor { display: none }` and reveals it only under `&.cm-focused`).
  // On a text-editor→Quoll switch the host posts caret-apply while the webview
  // iframe owns focus but CM's contenteditable does not, so applyRemoteCaret MUST
  // focus the view or the carried caret is set-but-invisible ("caret not shown").
  it("applyRemoteCaret focuses the view so the carried caret is painted", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld\n!",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Precondition (non-vacuity): a freshly seeded view is unfocused — the
    // webview owns focus, CM's contenteditable does not.
    expect(view.hasFocus).toBe(false);
    handle.applyRemoteCaret({ line: 1, character: 2 });
    expect(view.hasFocus).toBe(true);
  });

  it("applyRemoteCaret focuses even when the caret is already at the target", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello\nworld",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // Park the caret at the exact target while unfocused (dispatch does not
    // focus) so the same-position no-op guard fires below.
    view.dispatch({ selection: { anchor: applyCaret(view.state.doc, { line: 0, character: 3 }) } });
    expect(view.hasFocus).toBe(false);
    postMessage.mockReset();
    handle.applyRemoteCaret({ line: 0, character: 3 });
    // The dispatch is skipped (position unchanged) but the caret must still be
    // painted, so the focus is not gated on the no-op guard (happy-dom's
    // document.hasFocus() is true, so the focus branch runs).
    expect(view.hasFocus).toBe(true);
    // Echo-suppression holds on this branch too: focusing must not bounce the
    // just-applied caret back as a report. Pins the "focus inside the
    // applyingRemoteCaret window" invariant against a future reorder.
    expect(caretReports()).toHaveLength(0);
  });

  it("applyRemoteCaret does NOT steal focus when the webview does not own focus", () => {
    // The active-edge caret-apply fires whenever the host panel flips active
    // (active-editor-of-active-group, NOT DOM focus) — e.g. the ⌘⌥K
    // reveal-for-mention cleanup re-activates this panel while the user's focus
    // is on the Claude composer. Focusing then would steal keystrokes into the
    // document, so the focus is gated on document.hasFocus().
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      const { handle, view } = mount();
      handle.applyDocument({
        content: "hello\nworld",
        eol: "\n",
        canWrite: true,
        docVersion: 1,
        ...PAIR,
      });
      // Sanity: the content DOM does not hold focus before the apply.
      expect(document.activeElement).not.toBe(view.contentDOM);
      postMessage.mockReset();
      handle.applyRemoteCaret({ line: 1, character: 2 });
      // Focus was NOT stolen — the content DOM never became activeElement.
      // Assert on activeElement, not view.hasFocus: the mocked document.hasFocus()
      // forces view.hasFocus false regardless, so it would be vacuous. This is
      // non-vacuous — without the gate, view.focus() would set activeElement to
      // contentDOM here (focus() ignores the hasFocus mock).
      expect(document.activeElement).not.toBe(view.contentDOM);
      // …but the caret position is still applied (visible once the user later
      // focuses the webview), and no echo report is posted.
      const expected = applyCaret(view.state.doc, { line: 1, character: 2 });
      expect(view.state.selection.main.head).toBe(expected);
      expect(caretReports()).toHaveLength(0);
    } finally {
      hasFocusSpy.mockRestore();
    }
  });
});

// Task 4: the Mod-j Codex context-handoff keymap is actually registered in the
// editor extension array (guards against a silent removal). Asserts EXACTLY one
// message so a double-registration would red the test too.
describe("editor — Codex context-handoff keymap is registered", () => {
  it("Mod-j reaches the host as exactly one codex-context-handoff message", async () => {
    const { runScopeHandlers } = await import("@codemirror/view");
    const { view, handle } = mount();
    handle.applyDocument({
      content: "line1\nline2\nline3",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    // happy-dom's CM platform detection is non-deterministic, so fire BOTH
    // Ctrl-j and Cmd-j; exactly one resolves to Mod-j and posts.
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "j", ...mods, bubbles: true, cancelable: true }),
        "editor"
      );
    }
    // Posted from a promise continuation, once edit-sync reports settled.
    await new Promise<void>((r) => setTimeout(r, 0));
    const codexHandoffs = postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => !!m && (m as { type?: unknown }).type === "codex-context-handoff");
    expect(codexHandoffs).toHaveLength(1);
    expect(codexHandoffs[0]).toMatchObject({ type: "codex-context-handoff" });
  });

  it("a throwing onHandoffSynced does not stop a synced handoff from being posted", async () => {
    const { runScopeHandlers } = await import("@codemirror/view");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("notice failed");
    const { view, handle } = mount({
      onHandoffSynced: () => {
        throw boom;
      },
    });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "j", ...mods, bubbles: true, cancelable: true }),
        "editor"
      );
    }
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(
      postMessage.mock.calls.filter(
        ([m]) => (m as { type?: string })?.type === "codex-context-handoff"
      )
    ).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith("[quoll] onHandoffSynced threw", boom);
  });
});

// Native-spellcheck toggle: the `spellcheck` attribute on the contenteditable
// `.cm-content` is driven by the host's editor-config push through
// setSpellcheck. Defaults ON (matching quoll.editor.spellcheck), flips to
// "false"/"true" via the compartment reconfigure, and a same-value push is a
// no-op (no reconfigure dispatch). Whether Electron actually paints the red
// underlines is host-side and covered by manual smoke, not this test.
describe("editor — native spellcheck toggle", () => {
  it("defaults the contenteditable spellcheck attribute to true", () => {
    const { view } = mount();
    expect(view.contentDOM.getAttribute("spellcheck")).toBe("true");
  });

  it("setSpellcheck(false) flips the attribute to false and back to true", () => {
    const { handle, view } = mount();
    handle.setSpellcheck(false);
    expect(view.contentDOM.getAttribute("spellcheck")).toBe("false");
    handle.setSpellcheck(true);
    expect(view.contentDOM.getAttribute("spellcheck")).toBe("true");
  });

  it("a same-value setSpellcheck push is a no-op (no reconfigure dispatch)", () => {
    const { handle, view } = mount();
    const dispatchSpy = vi.spyOn(view, "dispatch");
    // Already true (default) → must not reconfigure the compartment.
    handle.setSpellcheck(true);
    expect(dispatchSpy).not.toHaveBeenCalled();
    // A real change DOES dispatch exactly once…
    handle.setSpellcheck(false);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    // …and the redundant repeat is a no-op again.
    handle.setSpellcheck(false);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    dispatchSpy.mockRestore();
  });

  it("toggling spellcheck does not mutate the document", () => {
    const { handle, view } = mount();
    handle.applyDocument({
      content: "hello world",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    const before = view.state.sliceDoc();
    handle.setSpellcheck(false);
    expect(view.state.sliceDoc()).toBe(before);
    expect(editPosts()).toHaveLength(0);
  });
});

describe("editor — table link opener wiring", () => {
  it.each([
    ["other.md", "open-link"],
    ["https://example.com", "open-external"],
  ] as const)("routes %s to the host as %s", (href, type) => {
    const { view } = mount();
    postMessage.mockClear();
    expect(view.state.facet(quollTableLinkOpen)(view, href)).toBe(true);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      protocol: PROTOCOL_VERSION,
      type,
      href,
    });
  });
});

describe("editor — the settings popover's Reset reaches the host", () => {
  it("posts one reset-config with no payload", () => {
    mount();
    const root = container as HTMLElement;
    (root.querySelector(".quoll-outline-settings") as HTMLButtonElement).click();
    (root.querySelector(".quoll-settings-reset") as HTMLButtonElement).click();
    const posts = postMessage.mock.calls.map((c) => c[0] as { type: string });
    expect(posts.filter((m) => m.type.endsWith("-config"))).toEqual([
      { protocol: PROTOCOL_VERSION, type: "reset-config" },
    ]);
  });
});

// setEditorPrefs writes the CSS var on view.dom (.cm-editor) AND is NOT
// same-value-guarded: a same-value push must re-dispatch a fresh effect so the
// field identity changes and a downstream syncFromState (outline popover pending
// clear) fires. The opposite of the setLintGutter/setSpellcheck no-op guards.
describe("editor — setEditorPrefs applies vars and re-dispatches on same-value push", () => {
  it("writes the CSS var and re-dispatches on a same-value push (no no-op guard)", () => {
    const { handle, view } = mount();
    const dom = view.dom;
    const prefs = {
      fontFamily: "serif",
      fontSize: "default",
      lineHeight: "cozy",
      contentWidth: "medium",
    } as const;
    handle.setEditorPrefs(prefs);
    expect(dom.style.getPropertyValue("--quoll-editor-font-family")).toBe(
      "Georgia, 'Times New Roman', serif"
    );
    // A same-value push must STILL dispatch a fresh effect (field identity change)
    // so a downstream syncFromState fires — pin it by observing a new field object.
    const before = view.state.field(editorPrefsField);
    handle.setEditorPrefs({ ...prefs });
    expect(view.state.field(editorPrefsField)).not.toBe(before); // fresh object ⇒ identity changed
    expect(dom.style.getPropertyValue("--quoll-editor-font-family")).toBe(
      "Georgia, 'Times New Roman', serif"
    );
  });
});

// (r) External reseed preserves native fold ranges outside the changed span.
// A whole-doc {0, len} replace maps every foldState range away, springing the
// document open on any external touch; the minimal-span reseed keeps folds that
// lie outside the actual edit — and stays correct on CRLF docs (coordinate bug
// guard) and on EOL-only no-op reseeds. The reseed carries no `delete` user
// event, so foldState's isUserEvent-gated auto-clear does NOT fire: an
// overlapping fold is remapped (preserved), not sprung open — the intended
// behaviour for an external touch.
describe("editor — external reseed preserves unrelated folds (r)", () => {
  const foldedCount = (view: EditorView): number => foldedRanges(view.state).size;
  const foldRanges = (view: EditorView): Array<{ from: number; to: number }> => {
    const ranges: Array<{ from: number; to: number }> = [];
    foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
      ranges.push({ from, to });
    });
    return ranges;
  };

  it("(r1) a one-char edit below a folded heading keeps the heading folded", () => {
    const { handle, view } = mount();
    const doc = "# One\n\nalpha\nbravo\n\n# Two\n\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    const foldFrom = doc.indexOf("\n"); // end of "# One" heading line
    const foldTo = doc.indexOf("\n\n# Two") + 1; // through the blank line
    view.dispatch({ effects: foldEffect.of({ from: foldFrom, to: foldTo }) });
    expect(foldedCount(view)).toBe(1);

    const next = doc.replace("charlie", "Charlie"); // edit in the SECOND section
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });

    expect(view.state.sliceDoc()).toBe(next);
    expect(foldedCount(view)).toBe(1); // fold above the edit survives
  });

  it("(r2) a fold BELOW the edit survives, remapped to shifted coordinates", () => {
    const { handle, view } = mount();
    const doc = "# One\n\nalpha\n\n# Two\n\nbravo\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // Fold the SECOND heading's body.
    const foldFrom = doc.indexOf("# Two") + "# Two".length;
    const foldTo = doc.length;
    view.dispatch({ effects: foldEffect.of({ from: foldFrom, to: foldTo }) });
    expect(foldedCount(view)).toBe(1);

    // Edit the FIRST section (above the fold) — lengthens it by `delta`, so the
    // surviving fold must shift by exactly `delta` (NOT just "still count 1",
    // which a stale un-remapped range would also pass).
    const next = doc.replace("alpha", "alpha extended");
    const delta = next.length - doc.length;
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });

    expect(view.state.sliceDoc()).toBe(next);
    expect(foldRanges(view)).toEqual([{ from: foldFrom + delta, to: foldTo + delta }]);
  });

  it("(r3) a CRLF document reseed spanning interior lines does not throw and keeps folds", () => {
    const { handle, view } = mount();
    // CRLF doc: the interior is LF and doc.length is LF-internal, while the host
    // bytes carry \r\n (hostBytes below). This is
    // the integration guard that the helper was NOT wired against sliceDoc(): if
    // it were, a diff in CRLF-inflated coordinates could overshoot doc.length and
    // throw. (The coordinate GUARANTEE itself is Task 1's unit test; this test
    // pins fold-survival + no-throw end-to-end on a CRLF doc.)
    const doc = "# One\r\n\r\nalpha\r\nbravo\r\n\r\n# Two\r\n\r\ncharlie";
    handle.applyDocument({ content: doc, eol: "\r\n", canWrite: true, docVersion: 1, ...PAIR });
    // Fold the first heading region (positions in LF-internal coords).
    const internal = view.state.doc;
    const foldFrom = internal.line(1).to; // end of "# One"
    const foldTo = internal.toString().indexOf("\n\n# Two") + 1;
    view.dispatch({ effects: foldEffect.of({ from: foldFrom, to: foldTo }) });
    expect(foldedCount(view)).toBe(1);

    // External reseed changing an interior line (still CRLF).
    const next = doc.replace("charlie", "Charlie");
    expect(() =>
      handle.applyDocument({ content: next, eol: "\r\n", canWrite: true, docVersion: 2, ...PAIR })
    ).not.toThrow();
    expect(hostBytes(view)).toBe(next); // byte-identical, no corruption
    expect(foldedCount(view)).toBe(1);
  });

  it("(r4) an external reseed that changes content posts NO edit", () => {
    const { handle } = mount();
    handle.applyDocument({
      content: "# One\n\nalpha\nbravo",
      eol: "\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    postMessage.mockReset(); // ignore the seed's traffic
    handle.applyDocument({
      content: "# One\n\nalpha\nBRAVO",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
    });
    expect(editPosts()).toEqual([]); // reseed is display-only, never posts an edit
  });

  it("(r5) an EOL-only reseed (normalizes identical) is a no-op change, no throw, no edit, folds kept", () => {
    const { handle, view } = mount();
    // Seed as CRLF: the interior is "a\nb\nc" and only the OUTBOUND bytes carry
    // \r\n. Pin the pre-reseed side too, so the flip below is observed in both
    // directions rather than passing on a document that was LF all along.
    handle.applyDocument({
      content: "a\r\nb\r\nc",
      eol: "\r\n",
      canWrite: true,
      docVersion: 1,
      ...PAIR,
    });
    expect(hostBytes(view)).toBe("a\r\nb\r\nc");
    const foldFrom = view.state.doc.line(1).to;
    view.dispatch({ effects: foldEffect.of({ from: foldFrom, to: view.state.doc.length }) });
    expect(foldedCount(view)).toBe(1);
    postMessage.mockReset();
    // Reseed the SAME content as LF: raw differs (aheadOfHost true) but the
    // normalized Text is identical → computeReseedChange yields an empty change.
    expect(() =>
      handle.applyDocument({
        content: "a\nb\nc",
        eol: "\n",
        canWrite: true,
        docVersion: 2,
        ...PAIR,
      })
    ).not.toThrow();
    // Read the OUTBOUND bytes: sliceDoc() renders LF for every document, so it
    // would answer "a\nb\nc" whether or not the EOL facet followed the reseed.
    expect(hostBytes(view)).toBe("a\nb\nc"); // EOL flipped to LF, content same
    expect(editPosts()).toEqual([]);
    expect(foldedCount(view)).toBe(1); // empty change maps nothing away
  });

  it("(r6) a fold CONTAINING the edit is preserved (remapped), not sprung open", () => {
    const { handle, view } = mount();
    // Fold "# One"'s body [foldFrom, foldTo]; the caret rests at 0 (outside the
    // fold) so the selection-head clear does NOT fire.
    const doc = "# One\n\nalpha\nbravo\n\n# Two\n\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    const foldFrom = doc.indexOf("\n"); // end of "# One"
    const foldTo = doc.indexOf("\n\n# Two") + 1;
    view.dispatch({ effects: foldEffect.of({ from: foldFrom, to: foldTo }) });
    expect(foldedCount(view)).toBe(1);

    // External edit INSIDE the folded region: "bravo" -> "BR" (shrinks by 3).
    const next = doc.replace("bravo", "BR");
    const delta = next.length - doc.length; // -3
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });

    expect(view.state.sliceDoc()).toBe(next);
    // Fold persists, remapped: from unchanged (before the edit), to shrinks by
    // |delta| (the edit is inside, before the fold end).
    expect(foldRanges(view)).toEqual([{ from: foldFrom, to: foldTo + delta }]);
  });

  it("(r7) a reseed that inserts a sibling heading INTO a folded section clamps the stale fold so the new heading is not hidden", () => {
    const { handle, view } = mount();
    const doc = "# One\n\nalpha\nbravo\n\n# Two\n\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    // Fold "# One" at its CANONICAL range (what foldCode/the gutter would produce),
    // so the fold matches foldable() exactly BEFORE the reseed remaps it.
    settledView(view, 5000);
    const line1 = view.state.doc.line(1); // "# One"
    const canonical = foldable(view.state, line1.from, line1.to);
    if (!canonical) {
      throw new Error("heading line should be foldable");
    }
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedCount(view)).toBe(1);

    // External reseed drops a same-level sibling heading INTO "# One"'s body (a
    // formatter / git inserting a new section). The minimal-span diff maps the
    // overlapping fold THROUGH the insert, so without reconciliation it widens to
    // swallow "# New" — hiding the new section behind the stale fold.
    const next = doc.replace("alpha", "alpha\n\n# New\n\ngamma");
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.sliceDoc()).toBe(next);

    // The section is still collapsed (the fold is preserved, not sprung open)...
    expect(foldedCount(view)).toBe(1);
    // ...but clamped back to "# One"'s real section end, so "# New" is NOT concealed.
    const newHeadingPos = next.indexOf("# New");
    const [range] = foldRanges(view);
    expect(range.to).toBeLessThanOrEqual(newHeadingPos);
    // And the clamp lands exactly on the current foldable range for "# One".
    const freshLine1 = view.state.doc.line(1);
    expect(foldable(view.state, freshLine1.from, freshLine1.to)).toEqual(range);
  });

  it("(r8) a reseed that removes the heading marker on a folded line fully unfolds it (no clamp target)", () => {
    const { handle, view } = mount();
    const doc = "# One\n\nalpha\nbravo\n\n# Two\n\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    settledView(view, 5000);
    const line1 = view.state.doc.line(1);
    const canonical = foldable(view.state, line1.from, line1.to);
    if (!canonical) {
      throw new Error("heading line should be foldable");
    }
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedCount(view)).toBe(1);

    // External reseed strips the ATX marker: "# One" -> "One" (no longer a heading,
    // so line 1 is no longer foldable at all).
    const next = doc.replace("# One", "One");
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });

    expect(view.state.sliceDoc()).toBe(next);
    expect(foldedCount(view)).toBe(0); // fully released, not clamped to an empty range
  });

  it("(r9) clamping a fold that contains a nested child heading keeps the child but reveals an inserted sibling", () => {
    const { handle, view } = mount();
    const doc = "# One\n\n## Sub\n\nfoo\n\n# Two\n\nbar";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    settledView(view, 5000);
    const line1 = view.state.doc.line(1);
    const canonical = foldable(view.state, line1.from, line1.to); // includes "## Sub"
    if (!canonical) {
      throw new Error("heading line should be foldable");
    }
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedCount(view)).toBe(1);

    // External reseed inserts a same-level SIBLING "# New" after the child section,
    // INTO One's folded body. Reconciliation must clamp so "# New" is revealed,
    // while the child "## Sub" stays inside the fold.
    const next = doc.replace("foo", "foo\n\n# New\n\ngamma");
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.sliceDoc()).toBe(next);

    expect(foldedCount(view)).toBe(1);
    const newPos = next.indexOf("# New");
    const subPos = next.indexOf("## Sub");
    const [range] = foldRanges(view);
    expect(range.to).toBeLessThanOrEqual(newPos); // "# New" NOT concealed
    expect(range.from).toBeLessThanOrEqual(subPos);
    expect(range.to).toBeGreaterThan(subPos); // "## Sub" (child) STILL inside the fold
  });

  it("(r10) a reseed that deletes a folded section's BODY (heading kept) releases the orphaned fold", () => {
    const { handle, view } = mount();
    // "# One" is the LAST section; folding it then deleting its ENTIRE body leaves
    // the heading with no foldable content (foldable() → null), so the mapped fold
    // is ORPHANED. The reseed's common prefix swallows the heading line + its
    // trailing newline, so the edit span starts BELOW the heading line — exactly the
    // body-delete case the line-only orphan gate missed, which left a phantom fold
    // pill on a heading that no longer folds.
    const doc = "intro\n\n# One\n\nalpha\nbravo";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    settledView(view, 5000);
    const line = view.state.doc.line(3); // "# One"
    const canonical = foldable(view.state, line.from, line.to);
    if (!canonical) {
      throw new Error("heading line should be foldable");
    }
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedCount(view)).toBe(1);

    // External reseed deletes the whole body of "# One" (heading kept). The
    // minimal-span diff is a pure deletion whose edited span starts after the
    // heading line, so the line-only gate never sees the touch.
    const next = "intro\n\n# One\n";
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });

    expect(view.state.sliceDoc()).toBe(next);
    expect(foldedCount(view)).toBe(0); // orphaned fold released, no phantom pill
  });

  it("(r11) a reseed into a folded region on a LARGE doc still reveals an inserted sibling (parse forced at the call site)", () => {
    const { handle, view } = mount();
    // A large trailing body so the parse frontier stays incomplete. `repeat` count
    // is sized so the reseed's own bounded apply-parse does NOT reach EOF (see the
    // incomplete-before assert) but the 500 ms call-site forceParsing does.
    const bigTail = `\n\n${"filler paragraph body text.\n\n".repeat(6000)}`;
    const doc = `# One\n\nalpha\nbravo\n\n# Two\n\ncharlie${bigTail}`;
    // Force the initial seed's parse frontier to stay INCOMPLETE deterministically,
    // independent of machine speed: CM's apply() budget (Work.Apply = 20 ms wall
    // clock, whole-doc since we transition from an empty doc) is checked against
    // Date.now(), so advancing the mocked clock by >20 ms per call exhausts it on
    // the first check. Restored immediately so the reseed below uses the real 500 ms
    // forceParsing budget. (The sibling unit test gets determinism structurally via
    // EditorState.create's min(3000) init cap; (r11) can't — it must exercise
    // applyDocument's apply() path.)
    let virtualNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => (virtualNow += 30));
    try {
      handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    } finally {
      nowSpy.mockRestore();
    }

    // The live view's parse is genuinely INCOMPLETE — the whole point. We do NOT
    // force-parse the live state here (Codex review #2): ensureSyntaxTree on the live
    // view would complete its mutable parse context to EOF, so the reseed below would
    // resume from a done context and parse to completion, making the bug irreproducible
    // and this test vacuous.
    expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);

    // Canonical "# One" fold range comes from a SEPARATE, fully-parsed oracle state
    // (same doc → same offsets) — never the live view. This is how we fold "# One" at
    // its canonical range without touching the live view's parse context. (foldable
    // reads syntaxTree(state), which a bare ensureSyntaxTree leaves stale, so the oracle
    // goes through `settledState` — it republishes the snapshot and throws if it stays
    // short — the same reason the call site uses forceParsing on the live view.)
    const oracle = settledState(
      EditorState.create({
        doc,
        extensions: [quollMarkdownLanguage(), codeFolding()],
      })
    );
    const oLine1 = oracle.doc.line(1); // "# One"
    const canonical = foldable(oracle, oLine1.from, oLine1.to);
    if (!canonical) {
      throw new Error("oracle: heading line should be foldable");
    }
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedRanges(view.state).size).toBe(1);

    // External reseed drops a same-level sibling into "# One"'s body. On this large
    // doc the reseed's bounded apply parse leaves the frontier incomplete; without
    // the call-site forceParsing, reconcileReseedFolds bails and "# New" stays
    // concealed behind the stale (remapped, over-wide) fold.
    postMessage.mockReset(); // ignore the seed traffic; watch the reseed only
    const next = doc.replace("alpha", "alpha\n\n# New\n\ngamma");
    handle.applyDocument({ content: next, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    expect(view.state.sliceDoc()).toBe(next);

    // The forced parse ran (frontier complete) AND the fold was clamped so the new
    // sibling is revealed.
    expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(true);
    expect(foldedRanges(view.state).size).toBe(1);
    const newHeadingPos = next.indexOf("# New");
    let clampedTo = -1;
    foldedRanges(view.state).between(0, view.state.doc.length, (_from, to) => {
      clampedTo = to;
    });
    expect(clampedTo).toBeLessThanOrEqual(newHeadingPos); // "# New" NOT concealed

    // Side-effect guard (Codex review #5/#7): the forced parse + reconcile are
    // display-only — the forceParsing no-op dispatch and the addToHistory:false
    // reconcile dispatch carry no doc change, so no edit must be posted (mirrors
    // (r4)). flushPending() forces edit-sync to drain any pending/debounced edit NOW,
    // so this also catches a regression that made the reconcile dispatch carry a real
    // change (which would otherwise only surface after the 300 ms debounce, past a
    // synchronous assert).
    handle.flushPending();
    expect(editPosts()).toEqual([]);
  });

  it("(r12) logs a dev diagnostic when the reseed forced parse misses its budget", () => {
    const { handle, view } = mount();
    // Same large-doc shape as (r11): a big trailing body keeps the parse frontier
    // genuinely incomplete so the reseed's call-site forceParsing has real work to do.
    const bigTail = `\n\n${"filler paragraph body text.\n\n".repeat(6000)}`;
    const doc = `# One\n\nalpha\nbravo\n\n# Two\n\ncharlie${bigTail}`;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Keep a mocked clock that jumps 600 ms per read active for the WHOLE sequence
    // (seed → fold → reseed). Every parse budget check is Date.now-based, so each
    // expires on its first check: the seed's apply parse (20 ms budget) bails one
    // chunk in, leaving the frontier incomplete; the fold-only dispatch is
    // non-docChanged, so LanguageState.apply early-returns without parsing (it does
    // NOT advance or complete the tree); then the reseed's own docChanged apply
    // (20 ms) and the call-site forceParsing (500 ms) both fail under the mocked
    // clock, so forceParsing returns false and fires the budget-miss diagnostic.
    // Deterministic regardless of machine speed / doc size (contrast (r11), which
    // restores the clock so the same reseed forceParsing SUCCEEDS — this is that
    // path's false branch).
    let virtualNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => (virtualNow += 600));
    try {
      handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
      // Precondition: the seed left the frontier genuinely incomplete (else
      // forceParsing would return true instantly and this test would be vacuous).
      expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);

      // A fold must exist so the reseed reconcile block (and its forced parse) runs at
      // all — foldedRanges(view.state).size > 0 is the gate. A hand-folded range is
      // enough; this test pins the budget-miss log, not the clamp itself.
      const line1 = view.state.doc.line(1); // "# One"
      view.dispatch({ effects: foldEffect.of({ from: line1.to, to: doc.indexOf("# Two") }) });
      expect(foldedRanges(view.state).size).toBe(1);

      handle.applyDocument({
        content: doc.replace("alpha", "alpha\n\n# New\n\ngamma"),
        eol: "\n",
        canWrite: true,
        docVersion: 2,
        ...PAIR,
      });
    } finally {
      nowSpy.mockRestore();
    }

    // The forced parse hit its budget (returned false) → the diagnostic fired. The
    // frontier is STILL incomplete, corroborating that the forced parse did not finish
    // (contrast (r11), where it completes and syntaxTreeAvailable flips to true).
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("forced parse hit its budget; fold reconciliation skipped")
    );
    expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
    warnSpy.mockRestore();
  });

  it("(r13) held bytes that insert a sibling heading INTO a folded section do not leave it hidden after the view advance", () => {
    // The view advance (edit-sync's `showHeld`, on a write re-grant) goes
    // through the SAME reseed helper as a host Document, so the fold
    // reconciliation runs for it too — the (r7) shape, with the inserted
    // heading coming from the user's own held bytes instead of the host.
    // [revert: skip the fold reconcile for the showHeld caller (e.g. gate the
    // reconcile block on `afterDispatch !== undefined`) → the remapped fold
    // swallows "# New"]
    const { handle, view, commit } = mount();
    const doc = "# One\n\nalpha\nbravo\n\n# Two\n\ncharlie";
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    settledView(view, 5000);
    const line1 = view.state.doc.line(1); // "# One"
    const canonical = foldable(view.state, line1.from, line1.to);
    if (!canonical) {
      throw new Error("heading line should be foldable");
    }
    vi.useFakeTimers();
    // The user types a new section into "# One"'s body.
    const next = doc.replace("alpha", "alpha\n\n# New\n\ngamma");
    const insertAt = doc.indexOf("alpha") + "alpha".length;
    view.dispatch({ changes: { from: insertAt, insert: "\n\n# New\n\ngamma" } });
    vi.advanceTimersByTime(300); // posts `next` — in flight
    expect(editPosts()).toHaveLength(1);
    // Write is revoked: the readonly Document rewinds the view to the host's
    // bytes (the un-acked Edit is demoted into the buffer and held).
    handle.applyDocument({ content: doc, eol: "\n", canWrite: false, docVersion: 1, ...PAIR });
    commit(false);
    expect(view.state.sliceDoc()).toBe(doc);
    // While rewound, "# One" is folded at its canonical range — which, in this
    // text, spans the whole body up to "# Two".
    view.dispatch({ effects: foldEffect.of(canonical) });
    expect(foldedCount(view)).toBe(1);

    // Write re-granted: the drain brings the view forward to the held bytes,
    // inserting "# New" INTO the folded span.
    handle.applyDocument({ content: doc, eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    commit(false);
    expect(view.state.sliceDoc()).toBe(next);
    expect(editPosts()).toHaveLength(2);

    // Still collapsed, but clamped back to "# One"'s real section end.
    expect(foldedCount(view)).toBe(1);
    const newHeadingPos = next.indexOf("# New");
    const [range] = foldRanges(view);
    expect(range.to).toBeLessThanOrEqual(newHeadingPos); // "# New" NOT concealed
    const freshLine1 = view.state.doc.line(1);
    expect(foldable(view.state, freshLine1.from, freshLine1.to)).toEqual(range);
  });
});

describe("editor — failed-send carrier and synchronous re-entry", () => {
  it("retains the visible draft and reports a foreign reseed once through the drain", () => {
    vi.useFakeTimers();
    const discard = vi.fn();
    let state = makeState();
    const m = mount({
      state,
      onLocalEditDiscarded: discard,
      onDispatch: (action) => {
        state = reducer(state, action);
        m.setState(state);
        m.commit(state.editInFlight);
      },
    });
    m.handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    postMessage.mockImplementation((message: { type?: string }) => {
      if (message.type === "edit") {
        throw new Error("transport failed");
      }
    });
    m.view.dispatch({ changes: { from: 4, insert: "x" } });
    vi.advanceTimersByTime(300);
    expect(state.sendFailure).toContain("transport failed");
    expect(state.editInFlight).toBe(false);
    expect(hostBytes(m.view)).toBe("seedx");
    expect(discard).not.toHaveBeenCalled();
    m.handle.applyDocument({
      content: "theirs",
      eol: "\n",
      canWrite: true,
      docVersion: 2,
      ...PAIR,
      externalEpoch: 1,
    });
    state = reducer(state, { type: "document", docVersion: 2, canWrite: true, themeKind: "dark" });
    m.setState(state);
    m.commit(false);
    m.commit(false);
    expect(hostBytes(m.view)).toBe("theirs");
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith("seedx");
    expect(state.sendFailure).toBeNull();
    expect(editPosts()).toHaveLength(1);
  });
});

describe("editor — acknowledged unsafe Markdown", () => {
  it("acknowledges the bytes before an ordinary external edit without a discard notice", () => {
    vi.useFakeTimers();
    const discard = vi.fn();
    const { handle, view, commit } = mount({ onLocalEditDiscarded: discard });
    handle.applyDocument({ content: "seed", eol: "\n", canWrite: true, docVersion: 1, ...PAIR });
    const content = "[x](javascript:1)\n![x](data:image/png,x)";
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    vi.advanceTimersByTime(300);
    expect(editPosts().at(-1)?.content).toBe(content);
    handle.applyDocument({ content, eol: "\n", canWrite: true, docVersion: 2, ...PAIR });
    commit(false);
    expect(hostBytes(view)).toBe(content);
    handle.applyDocument({
      content: "external X",
      eol: "\n",
      canWrite: true,
      docVersion: 3,
      ...PAIR,
      externalEpoch: 1,
    });
    commit(false);
    expect(hostBytes(view)).toBe("external X");
    expect(discard).not.toHaveBeenCalled();
  });
});
