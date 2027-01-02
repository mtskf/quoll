import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCaretHandoffWiring } from "../../../src/extension/handoff/caret-handoff-wiring.js";
import {
  createRevealCaretSuppression,
  type RevealCaretSuppression,
} from "../../../src/extension/handoff/reveal-caret-suppression.js";
import type { StatusBarSlot, StatusBarSlots } from "../../../src/extension/status-bar.js";
import { openOwnText } from "../../../src/extension/surface/own-text-opens.js";
import {
  isReturningToQuoll,
  returnToQuollTab,
} from "../../../src/extension/surface/quoll-return.js";
// Relative import (NOT the "vscode" alias) so the symbol type-checks; vite
// resolves both to the same test/extension/vscode-stub.ts module instance, so
// the listener the wiring registers via its "vscode" import is the one
// fireActiveTextEditor drives.
import {
  fireActiveTextEditor,
  fireTextEditorSelection,
  resetStubEditorListeners,
  window,
} from "../vscode-stub.js";

// The caret-handoff wiring's activeEditorSub (Quoll→text handoff) applies the
// tracked caret to a matching text editor that becomes active — UNLESS the
// context-handoff reveal armed the one-shot suppression latch, in which case it
// skips the apply so the reveal's line-range selection survives. This pins both
// arms directly, without a live VS Code host or the reveal's tab-model churn.

function makeSlot(): StatusBarSlot {
  return {
    text: "",
    show: (): void => undefined,
    hide: (): void => undefined,
    dispose: (): void => undefined,
  };
}

function makeSlots(): StatusBarSlots {
  return { caret: makeSlot(), eol: makeSlot(), language: makeSlot(), count: makeSlot() };
}

const DOC_URI = "file:///doc.md";
const LINES = ["line0", "line1", "line2"];

// Minimal TextDocument surface the wiring reads (uri / eol / languageId /
// getText / lineCount / lineAt). eol=1 mirrors vscode.EndOfLine.LF.
function makeDocument(): never {
  return {
    uri: { toString: () => DOC_URI },
    eol: 1,
    languageId: "markdown",
    version: 1,
    getText: () => `${LINES.join("\n")}\n`,
    lineCount: LINES.length,
    lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
  } as never;
}

// Minimal WebviewPanel surface: `.active` + onDidChangeViewState.
function makeWebviewPanel(): never {
  return {
    active: false,
    onDidChangeViewState: () => ({ dispose: (): void => undefined }),
  } as never;
}

// A live text editor for the tracked doc; records whether its selection was set.
function makeEditor(): { editor: never; getSelection: () => unknown } {
  const state: { selection: unknown } = { selection: null };
  const editor = {
    document: {
      uri: { toString: () => DOC_URI },
      lineCount: LINES.length,
      lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
    },
    get selection(): unknown {
      return state.selection;
    },
    set selection(value: unknown) {
      state.selection = value;
    },
    revealRange: (): void => undefined,
  } as never;
  return { editor, getSelection: () => state.selection };
}

function makeWiring(consumeRevealCaretSuppression: () => boolean) {
  return createCaretHandoffWiring({
    document: makeDocument(),
    webviewPanel: makeWebviewPanel(),
    statusBarSlots: makeSlots(),
    switchCaret: null,
    isDisposed: () => false,
    postCaretApply: () => undefined,
    dispatchViewStateVisible: () => undefined,
    consumeRevealCaretSuppression,
    isReturningToQuoll: () => false,
    isReplacingDeadTab: () => false,
  });
}

describe("caret-handoff wiring: activeEditorSub reveal guard", () => {
  beforeEach(() => {
    resetStubEditorListeners();
  });

  it("applies the tracked caret on an ordinary activation (latch un-armed)", () => {
    const wiring = makeWiring(() => false);
    wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });

    const { editor, getSelection } = makeEditor();
    fireActiveTextEditor(editor);

    const selection = getSelection() as { active: { line: number; character: number } } | null;
    expect(selection).not.toBeNull();
    expect(selection?.active.line).toBe(2);
    expect(selection?.active.character).toBe(3);
  });

  it("skips the caret apply when the reveal armed the latch (keeps the reveal's selection)", () => {
    const wiring = makeWiring(() => true);
    wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });

    const { editor, getSelection } = makeEditor();
    fireActiveTextEditor(editor);

    // The tracker consumed the one-shot latch and did NOT set the editor's
    // selection — the reveal's line-range selection is left intact.
    expect(getSelection()).toBeNull();
  });

  it("does NOT consume the latch for a non-matching-uri editor (consume gated behind the uri match)", () => {
    // Pins the load-bearing ordering: consume() runs AFTER the uri match, so an
    // unrelated editor activating between arm() and the reveal's own activation
    // cannot eat the latch (which would let the reveal's activation collapse the
    // range — the exact regression this guards).
    let consumeCalls = 0;
    const wiring = makeWiring(() => {
      consumeCalls += 1;
      return true;
    });
    wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });

    // An editor for a DIFFERENT document activates first.
    const other = { document: { uri: { toString: () => "file:///other.md" } } } as never;
    fireActiveTextEditor(other);
    expect(consumeCalls).toBe(0); // latch not eaten by the unrelated editor

    // The reveal's own editor then activates and consumes → range preserved.
    const { editor, getSelection } = makeEditor();
    fireActiveTextEditor(editor);
    expect(consumeCalls).toBe(1);
    expect(getSelection()).toBeNull();
  });

  it("consumes the latch on the reveal activation even before any caret-report (consume before the null check)", () => {
    // Pins the other load-bearing ordering: consume() runs BEFORE the
    // lastKnownCaret null check, so the reveal's activation always drains the
    // latch even when no caret has been reported yet — otherwise it would strand
    // and wrongly skip the NEXT ordinary switch's restore.
    let consumeCalls = 0;
    // Construct the wiring for its subscription side-effect; no reportCaret →
    // lastKnownCaret stays null.
    makeWiring(() => {
      consumeCalls += 1;
      return true; // armed by the reveal
    });

    const { editor, getSelection } = makeEditor();
    fireActiveTextEditor(editor);
    expect(consumeCalls).toBe(1); // latch cleared despite the null caret
    expect(getSelection()).toBeNull();
  });

  it("is one-shot: an ordinary activation after a consumed reveal restores the caret", () => {
    let armed = true;
    const wiring = makeWiring(() => {
      // First call (the reveal) consumes → true; subsequent calls (ordinary
      // switches) → false, mirroring the real latch's read-and-clear.
      const was = armed;
      armed = false;
      return was;
    });
    wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });

    // Reveal activation → skipped.
    const first = makeEditor();
    fireActiveTextEditor(first.editor);
    expect(first.getSelection()).toBeNull();

    // Ordinary activation afterwards → caret applied.
    const second = makeEditor();
    fireActiveTextEditor(second.editor);
    const selection = second.getSelection() as {
      active: { line: number; character: number };
    } | null;
    expect(selection).not.toBeNull();
    expect(selection?.active.line).toBe(2);
    expect(selection?.active.character).toBe(3);
  });
});

// applyCaretToTextEditor is BEST-EFFORT and must never throw: the panel's
// switch-to-text path calls it right before finalizeForwardSwap, and a throw
// there skips the finalize (no outcome recorded in surface memory, the Quoll tab
// is never closed) and turns the switch into an abort. Pinned here, at the
// wiring, so every caller (that arm + the activeEditorSub tracker) inherits it.
describe("caret-handoff wiring: applyCaretToTextEditor never throws", () => {
  beforeEach(() => {
    resetStubEditorListeners();
  });

  function makeThrowingEditor(): never {
    return {
      document: {
        uri: { toString: () => DOC_URI },
        lineCount: LINES.length,
        lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
      },
      set selection(_value: unknown) {
        throw new Error("editor disposed");
      },
      revealRange: (): void => undefined,
    } as never;
  }

  it("swallows a throw from the editor so the caller's next step still runs", () => {
    const wiring = makeWiring(() => false);
    const editor = makeThrowingEditor();
    let finalized = false;
    const switchToTextArm = (): void => {
      wiring.applyCaretToTextEditor(editor, { line: 1, character: 2 });
      finalized = true;
    };

    expect(switchToTextArm).not.toThrow();
    expect(finalized).toBe(true);
  });

  it("swallows a throw on the activeEditorSub path too", () => {
    const wiring = makeWiring(() => false);
    wiring.reportCaret({ line: 1, character: 2, selectedChars: 0 });

    expect(() => fireActiveTextEditor(makeThrowingEditor())).not.toThrow();
  });
});

// selectionSub tracks the caret that the panel's inactive→active edge
// (viewStateSub) posts back into Quoll. Only a selection change in the ACTIVE
// editor showing THIS document, while the panel is alive, may move it. The
// tests observe the tracked caret through getCaret().
describe("caret-handoff wiring: selectionSub filters", () => {
  let disposed = false;
  let activeEditor: unknown;

  beforeEach(() => {
    resetStubEditorListeners();
    disposed = false;
    activeEditor = undefined;
    vi.spyOn(window, "activeTextEditor", "get").mockImplementation(() => activeEditor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeTrackedWiring() {
    const wiring = createCaretHandoffWiring({
      document: makeDocument(),
      webviewPanel: makeWebviewPanel(),
      statusBarSlots: makeSlots(),
      switchCaret: null,
      isDisposed: () => disposed,
      postCaretApply: () => undefined,
      dispatchViewStateVisible: () => undefined,
      consumeRevealCaretSuppression: () => false,
      isReturningToQuoll: () => false,
      isReplacingDeadTab: () => false,
    });
    wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    return wiring;
  }

  function editorFor(uri: string): unknown {
    return {
      document: { uri: { toString: () => uri } },
      selection: { active: { line: 0, character: 0 } },
    };
  }

  function selectAt(textEditor: unknown, line: number, character: number): void {
    fireTextEditorSelection({ textEditor, selections: [{ active: { line, character } }] });
  }

  it("tracks a selection change in the active editor of this document (control)", () => {
    const wiring = makeTrackedWiring();
    const editor = editorFor(DOC_URI);
    activeEditor = editor;
    selectAt(editor, 2, 4);
    expect(wiring.getCaret()).toEqual({ line: 2, character: 4 });
  });

  it("ignores a selection change in an editor for a different uri", () => {
    const wiring = makeTrackedWiring();
    const other = editorFor("file:///other.md");
    activeEditor = other;
    selectAt(other, 2, 4);
    expect(wiring.getCaret()).toEqual({ line: 1, character: 1 });
  });

  it("ignores a selection change in a non-active editor of the same uri", () => {
    const wiring = makeTrackedWiring();
    activeEditor = editorFor(DOC_URI);
    selectAt(editorFor(DOC_URI), 2, 4);
    expect(wiring.getCaret()).toEqual({ line: 1, character: 1 });
  });

  it("ignores a selection change after the panel is disposed", () => {
    const wiring = makeTrackedWiring();
    const editor = editorFor(DOC_URI);
    activeEditor = editor;
    disposed = true;
    selectAt(editor, 2, 4);
    expect(wiring.getCaret()).toEqual({ line: 1, character: 1 });
  });

  it("stops tracking after wiring.dispose() and after a stub reset (listener lifecycle)", () => {
    // Pins the stub registry itself: dispose and reset must really drop the
    // selection listener, or a torn-down wiring could leak into later cases.
    const editor = editorFor(DOC_URI);
    activeEditor = editor;

    const disposedWiring = makeTrackedWiring();
    disposedWiring.dispose();
    selectAt(editor, 2, 4);
    expect(disposedWiring.getCaret()).toEqual({ line: 1, character: 1 });

    const resetWiring = makeTrackedWiring();
    resetStubEditorListeners();
    selectAt(editor, 2, 4);
    expect(resetWiring.getCaret()).toEqual({ line: 1, character: 1 });
  });
});

// The inactive→active edge posts caret-apply only for a real text → Quoll
// handoff: a caret the same-URI text editor supplied since the panel was last
// active. A plain reveal posts nothing and keeps the reported selection count;
// a late Quoll caret-report never counts as a handoff.
describe("caret-handoff wiring: active edge handoff vs plain reveal", () => {
  let activeEditor: unknown;
  let viewStateListener: ((e: unknown) => void) | null;

  beforeEach(() => {
    resetStubEditorListeners();
    activeEditor = undefined;
    viewStateListener = null;
    vi.spyOn(window, "activeTextEditor", "get").mockImplementation(() => activeEditor);
  });

  const created: { dispose(): void }[] = [];

  afterEach(() => {
    // Release each panel's claim in the module-level handoff-owner registry so
    // it cannot outlive the test and gate a later suite's apply.
    for (const w of created.splice(0)) {
      w.dispose();
    }
    vi.restoreAllMocks();
  });

  function setup() {
    const panel = {
      active: true,
      visible: true,
      onDidChangeViewState: (cb: (e: unknown) => void) => {
        viewStateListener = cb;
        return { dispose: (): void => undefined };
      },
    };
    const slots = makeSlots();
    const applied: unknown[] = [];
    const wiring = createCaretHandoffWiring({
      document: makeDocument(),
      webviewPanel: panel as never,
      statusBarSlots: slots,
      switchCaret: null,
      isDisposed: () => false,
      postCaretApply: (caret) => {
        applied.push(caret);
      },
      dispatchViewStateVisible: () => undefined,
      consumeRevealCaretSuppression: () => false,
      isReturningToQuoll: () => false,
      isReplacingDeadTab: () => false,
    });
    created.push(wiring);
    const setActive = (active: boolean): void => {
      panel.active = active;
      viewStateListener?.({ webviewPanel: panel });
    };
    const textEditor = {
      document: {
        uri: { toString: () => DOC_URI },
        lineCount: LINES.length,
        lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
      },
      selection: { active: { line: 0, character: 0 } } as unknown,
      revealRange: (): void => undefined,
    };
    return { wiring, slots, applied, setActive, textEditor };
  }

  it("a plain reveal posts no caret-apply and keeps (N selected)", () => {
    const { wiring, slots, applied, setActive } = setup();
    wiring.reportCaret({ line: 1, character: 2, selectedChars: 5 });
    setActive(false);
    setActive(true);
    expect(applied).toEqual([]);
    expect(slots.caret.text).toBe("Ln 2, Col 3 (5 selected)");
  });

  it("a text-editor selection makes the next active edge a handoff, once", () => {
    const { wiring, slots, applied, setActive, textEditor } = setup();
    wiring.reportCaret({ line: 1, character: 2, selectedChars: 5 });
    setActive(false);
    activeEditor = textEditor;
    fireTextEditorSelection({ textEditor, selections: [{ active: { line: 2, character: 1 } }] });
    setActive(true);
    expect(applied).toEqual([{ line: 2, character: 1 }]);
    expect(slots.caret.text).toBe("Ln 3, Col 2");
    setActive(false);
    setActive(true);
    expect(applied).toHaveLength(1);
  });

  it("visiting the text editor without moving still hands off, despite a late Quoll report", () => {
    const { wiring, slots, applied, setActive, textEditor } = setup();
    wiring.reportCaret({ line: 1, character: 2, selectedChars: 0 });
    setActive(false);
    activeEditor = textEditor;
    // Activation applies Quoll's caret; the stub fires no echo selection event.
    fireActiveTextEditor(textEditor);
    // A late report from the hidden webview must not cancel the handoff.
    wiring.reportCaret({ line: 0, character: 1, selectedChars: 4 });
    setActive(true);
    expect(applied).toEqual([{ line: 1, character: 2 }]);
    expect(slots.caret.text).toBe("Ln 2, Col 3");
  });
});

// Opening the file again from the Explorer shows a text editor that is about to
// give way to this Quoll tab (quoll-return.ts). Its caret is a leftover of the
// last text session, so it must not move Quoll's; a requested line must.
describe("caret-handoff wiring: a text editor that is giving way to Quoll", () => {
  const COMMAND = 3;
  let returning: boolean;
  let replacingDeadTab: boolean;
  let isReturning: () => boolean;
  let suppression: RevealCaretSuppression;
  let activeEditor: unknown;
  let viewStateListener: ((e: unknown) => void) | null;
  let wiring: ReturnType<typeof createCaretHandoffWiring>;
  let applied: unknown[];
  let writes: unknown[];
  const panel = { active: true, visible: true };

  const textEditor = {
    document: {
      uri: { toString: () => DOC_URI },
      lineCount: LINES.length,
      lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
    },
    get selection(): unknown {
      return { active: { line: 0, character: 0 } };
    },
    set selection(value: unknown) {
      writes.push(value);
    },
    revealRange: (): void => undefined,
  };

  beforeEach(() => {
    resetStubEditorListeners();
    returning = true;
    replacingDeadTab = false;
    isReturning = () => returning;
    suppression = createRevealCaretSuppression();
    activeEditor = textEditor;
    applied = [];
    writes = [];
    panel.active = true;
    vi.spyOn(window, "activeTextEditor", "get").mockImplementation(() => activeEditor);
    wiring = createCaretHandoffWiring({
      document: makeDocument(),
      webviewPanel: {
        ...panel,
        onDidChangeViewState: (cb: (e: unknown) => void) => {
          viewStateListener = cb;
          return { dispose: (): void => undefined };
        },
      } as never,
      statusBarSlots: makeSlots(),
      switchCaret: null,
      isDisposed: () => false,
      postCaretApply: (caret) => {
        applied.push(caret);
      },
      dispatchViewStateVisible: () => undefined,
      consumeRevealCaretSuppression: () => suppression.consume(),
      isReturningToQuoll: () => isReturning(),
      isReplacingDeadTab: () => replacingDeadTab,
    });
    wiring.reportCaret({ line: 1, character: 2, selectedChars: 3 });
  });

  afterEach(() => {
    wiring.dispose();
    vi.restoreAllMocks();
  });

  function setActive(active: boolean): void {
    viewStateListener?.({ webviewPanel: { active, visible: active } });
  }

  function select(line: number, kind?: number): void {
    fireTextEditorSelection({ textEditor, kind, selections: [{ active: { line, character: 0 } }] });
  }

  it("neither writes to it nor takes its restored caret over", () => {
    setActive(false);
    fireActiveTextEditor(textEditor);
    select(2); // VS Code restores the last text position: no kind
    setActive(true);
    expect(writes).toEqual([]);
    expect(applied).toEqual([]);
    expect(wiring.getCaret()).toEqual({ line: 1, character: 2 });
  });

  it("carries a requested line to Quoll, and does not overwrite it first", () => {
    setActive(false);
    fireActiveTextEditor(textEditor);
    select(2, COMMAND);
    setActive(true);
    expect(writes).toEqual([]);
    expect(applied).toEqual([{ line: 2, character: 0 }]);
  });

  // The mention reveal arms a one-shot latch and then activates the text editor.
  // A return that is still running must not swallow that activation: the latch
  // would stay armed and cost the next switch its caret.
  it("spends the reveal's caret suppression when the reveal ends a running return", async () => {
    const uri = { toString: () => DOC_URI } as never;
    const tab = { group: { viewColumn: 1 } } as never;
    let settle = (): void => {};
    const running = returnToQuollTab(uri, tab, "quoll.editMarkdown", {
      mainThreadRoundTrip: () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
      openDoc: async () => ({ isDirty: false }) as never,
      revealQuoll: async () => undefined,
      closeTextTab: async () => true,
      previewsEnabled: () => true,
    });
    isReturning = () => isReturningToQuoll(DOC_URI);
    expect(isReturning()).toBe(true);
    suppression.arm();
    await openOwnText(DOC_URI, async () => fireActiveTextEditor(textEditor));
    expect(writes).toEqual([]);
    expect(suppression.consume()).toBe(false);
    fireActiveTextEditor(textEditor);
    expect(writes).toHaveLength(1);
    settle();
    await running;
  });

  // Before VS Code 1.97 no event has a kind, so there every position counts as requested.
  it.each([undefined, COMMAND])("ignores a bridge altogether (selection kind %s)", (kind) => {
    returning = false;
    replacingDeadTab = true;
    setActive(false);
    fireActiveTextEditor(textEditor);
    select(2, kind);
    setActive(true);
    expect(writes).toEqual([]);
    expect(applied).toEqual([]);
    expect(wiring.getCaret()).toEqual({ line: 1, character: 2 });
  });

  it("hands off as usual when the editor stays (control)", () => {
    returning = false;
    setActive(false);
    fireActiveTextEditor(textEditor);
    select(2);
    setActive(true);
    expect(writes).toHaveLength(1);
    expect(applied).toEqual([{ line: 2, character: 0 }]);
  });
});

describe("caret-handoff wiring: two panels on the same uri", () => {
  const created: { dispose(): void }[] = [];

  beforeEach(() => {
    resetStubEditorListeners();
  });

  afterEach(() => {
    for (const w of created.splice(0)) {
      w.dispose();
    }
  });

  type Point = { line: number; character: number };

  function makePanel(active: boolean, statusBarSlots: StatusBarSlots = makeSlots()) {
    let listener: ((e: unknown) => void) | null = null;
    const panel = {
      active,
      visible: true,
      onDidChangeViewState: (cb: (e: unknown) => void) => {
        listener = cb;
        return { dispose: (): void => undefined };
      },
    };
    const applied: Point[] = [];
    const wiring = createCaretHandoffWiring({
      document: makeDocument(),
      webviewPanel: panel as never,
      statusBarSlots,
      switchCaret: null,
      isDisposed: () => false,
      postCaretApply: (caret) => {
        applied.push(caret);
      },
      dispatchViewStateVisible: () => undefined,
      consumeRevealCaretSuppression: () => false,
      isReturningToQuoll: () => false,
      isReplacingDeadTab: () => false,
    });
    created.push(wiring);
    const setActive = (value: boolean): void => {
      panel.active = value;
      listener?.({ webviewPanel: panel });
    };
    return { wiring, setActive, applied };
  }

  // A text editor that records every native selection write, so a test can
  // tell "only the owner wrote" from "a sibling wrote first, then the owner
  // overwrote it". `initial` is the native point before any write.
  function makeRecordingEditor(initial: Point = { line: 0, character: 0 }) {
    const writes: Point[] = [];
    let selection: { active: Point } = { active: initial };
    const editor = {
      document: {
        uri: { toString: () => DOC_URI },
        lineCount: LINES.length,
        lineAt: (line: number) => ({ text: LINES[line] ?? "" }),
      },
      get selection(): { active: Point } {
        return selection;
      },
      set selection(value: { active: Point }) {
        writes.push({ line: value.active.line, character: value.active.character });
        selection = value;
      },
      revealRange: (): void => undefined,
    } as never;
    return { editor, writes };
  }

  it("only the panel the user left writes its caret, whichever listener runs last", () => {
    // A registers its listener first, B last: unarbitrated, both would write
    // and B's would win.
    const a = makePanel(false);
    const b = makePanel(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });

    a.setActive(true);
    a.setActive(false);
    const first = makeRecordingEditor();
    fireActiveTextEditor(first.editor);
    expect(first.writes).toEqual([{ line: 1, character: 1 }]);

    // The symmetric case: leaving B writes only B's caret, not A's first.
    // Report AFTER B's active edge, which adopts the text editor's caret.
    b.setActive(true);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    b.setActive(false);
    const second = makeRecordingEditor();
    fireActiveTextEditor(second.editor);
    expect(second.writes).toEqual([{ line: 2, character: 3 }]);
  });

  it("a panel constructed active owns the handoff before any view-state event", () => {
    // A (active) registers first, so unarbitrated the later B would win.
    const a = makePanel(true);
    const b = makePanel(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    const { editor, writes } = makeRecordingEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 1, character: 1 }]);
  });

  it("a non-owner still captures the native point, so its next active edge hands it off", () => {
    // A owns (no caret yet, so it writes nothing); B is gated. Neither moves the
    // native caret and the stub fires no selection event, so B can only learn
    // the native point through its own activation capture.
    const a = makePanel(false);
    const b = makePanel(false);
    b.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    a.setActive(true);
    a.setActive(false);
    const { editor, writes } = makeRecordingEditor({ line: 2, character: 4 });
    fireActiveTextEditor(editor);
    expect(writes).toEqual([]);

    b.setActive(true);
    expect(b.applied).toEqual([{ line: 2, character: 4 }]);
  });

  it("disposing the owner lets the remaining panel apply again", () => {
    const a = makePanel(false);
    const b = makePanel(false);
    a.setActive(true);
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    a.wiring.dispose();
    const { editor, writes } = makeRecordingEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 2, character: 3 }]);
  });

  it("disposing the owner hands ownership to the most recently activated survivor", () => {
    // C, the owner, closes with two survivors. B, activated after A, must take
    // over: not both A and B (the empty-registry fallback), whose listener
    // order would let B win only by accident. The next case flips the order.
    const a = makePanel(false);
    const b = makePanel(false);
    const c = makePanel(false);
    a.setActive(true);
    a.setActive(false);
    b.setActive(true);
    b.setActive(false);
    c.setActive(true);
    c.setActive(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    c.wiring.dispose();
    const { editor, writes } = makeRecordingEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 2, character: 3 }]);
  });

  it("a direct dispose releases the claim even when a status-bar slot throws", () => {
    // The owner's status-bar slot throws on dispose. The release must already
    // have run, or the dead owner would block the survivor's apply.
    const throwingSlots = makeSlots();
    throwingSlots.caret.dispose = (): void => {
      throw new Error("slot dispose failed");
    };
    const a = makePanel(false);
    const b = makePanel(false, throwingSlots);
    a.setActive(true);
    a.setActive(false);
    b.setActive(true);
    b.setActive(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    // Keep afterEach from re-disposing B (its slot would throw again).
    created.splice(created.indexOf(b.wiring), 1);
    expect(() => b.wiring.dispose()).toThrow("slot dispose failed");
    const { editor, writes } = makeRecordingEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 1, character: 1 }]);
  });

  it("closing a non-owner keeps the owner, and the order of the rest survives", () => {
    // Activation order A, B, C: C owns. Closing B (not the owner) must leave C
    // the only writer; closing C then hands over to A, the one survivor.
    const a = makePanel(false);
    const b = makePanel(false);
    const c = makePanel(false);
    a.setActive(true);
    a.setActive(false);
    b.setActive(true);
    b.setActive(false);
    c.setActive(true);
    c.setActive(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    c.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    b.wiring.dispose();
    const first = makeRecordingEditor();
    fireActiveTextEditor(first.editor);
    expect(first.writes).toEqual([{ line: 2, character: 3 }]);

    c.wiring.dispose();
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    const second = makeRecordingEditor();
    fireActiveTextEditor(second.editor);
    expect(second.writes).toEqual([{ line: 1, character: 1 }]);
  });

  it("the survivor that takes over is the later-activated one even when it registered first", () => {
    const a = makePanel(false);
    const b = makePanel(false);
    const c = makePanel(false);
    b.setActive(true);
    b.setActive(false);
    a.setActive(true);
    a.setActive(false);
    c.setActive(true);
    c.setActive(false);
    a.wiring.reportCaret({ line: 1, character: 1, selectedChars: 0 });
    b.wiring.reportCaret({ line: 2, character: 3, selectedChars: 0 });
    c.wiring.dispose();
    const { editor, writes } = makeRecordingEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 1, character: 1 }]);
  });
});

// PERF-02: refreshCount() rides every accepted edit-sync flush (the panel's
// documentChanged dispatch, under the write lock). The full-document word count
// is O(n) on the extension host, so it is trailing-debounced off that path:
// a burst of flushes scans nothing until the edits pause, then scans once. The
// active edge still scans the live text immediately (and supersedes a pending
// timer); dispose drops a pending timer.
describe("caret-handoff wiring: debounced count refresh", () => {
  let viewStateListener: ((e: unknown) => void) | null;

  beforeEach(() => {
    vi.useFakeTimers();
    resetStubEditorListeners();
    viewStateListener = null;
  });

  const created: { dispose(): void }[] = [];

  afterEach(() => {
    for (const w of created.splice(0)) {
      w.dispose();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(opts: { active: boolean }) {
    const doc = { version: 1, text: "one\n", getTextCalls: 0, getTextThrows: false };
    const document = {
      uri: { toString: () => DOC_URI },
      eol: 1,
      languageId: "markdown",
      get version(): number {
        return doc.version;
      },
      getText: (): string => {
        doc.getTextCalls++;
        if (doc.getTextThrows) {
          throw new Error("getText failed");
        }
        return doc.text;
      },
      lineCount: 1,
      lineAt: () => ({ text: "" }),
    };
    const panel = {
      active: opts.active,
      visible: opts.active,
      onDidChangeViewState: (cb: (e: unknown) => void) => {
        viewStateListener = cb;
        return { dispose: (): void => undefined };
      },
    };
    let disposed = false;
    const slots = makeSlots();
    const wiring = createCaretHandoffWiring({
      document: document as never,
      webviewPanel: panel as never,
      statusBarSlots: slots,
      switchCaret: null,
      isDisposed: () => disposed,
      postCaretApply: () => undefined,
      dispatchViewStateVisible: () => undefined,
      consumeRevealCaretSuppression: () => false,
      isReturningToQuoll: () => false,
      isReplacingDeadTab: () => false,
    });
    created.push(wiring);
    // One accepted flush: the buffer advances, then the panel's documentChanged
    // dispatch calls refreshCount().
    const flush = (text: string): void => {
      doc.version++;
      doc.text = text;
      wiring.refreshCount();
    };
    const setActive = (active: boolean): void => {
      panel.active = active;
      panel.visible = active;
      viewStateListener?.({ webviewPanel: panel });
    };
    const markDisposed = (): void => {
      disposed = true;
    };
    return { wiring, slots, doc, flush, setActive, markDisposed };
  }

  it("does not scan during a burst of flushes, then scans once after the pause", () => {
    const { slots, doc, flush } = setup({ active: true });
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
    const callsAfterSeed = doc.getTextCalls;
    for (let i = 0; i < 10; i++) {
      flush(`${"w ".repeat(i + 2)}\n`);
      vi.advanceTimersByTime(100);
    }
    expect(doc.getTextCalls).toBe(callsAfterSeed);
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
    // 100 ms of the 500 ms quiet period already elapsed after the last flush.
    vi.advanceTimersByTime(399);
    expect(doc.getTextCalls).toBe(callsAfterSeed);
    vi.advanceTimersByTime(1);
    expect(doc.getTextCalls).toBe(callsAfterSeed + 1);
    expect(slots.count.text).toBe("11 words · 23 chars · 1 min read");
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsAfterSeed + 1);
  });

  it("skips scheduling for a same-version documentChanged", () => {
    const { wiring, doc } = setup({ active: true });
    const callsAfterSeed = doc.getTextCalls;
    wiring.refreshCount();
    // No timer is armed at all (the fire-time version check alone would also
    // keep getText from running, so this is the assertion that pins the skip).
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsAfterSeed);
  });

  it("the active edge shows the latest count at once and cancels the pending scan", () => {
    const { slots, doc, flush, setActive } = setup({ active: false });
    flush("a b c\n");
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
    setActive(true);
    expect(slots.count.text).toBe("3 words · 6 chars · 1 min read");
    const callsAfterEdge = doc.getTextCalls;
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsAfterEdge);
  });

  it("the active edge does not count an unchanged document again", () => {
    const { slots, doc, setActive } = setup({ active: true });
    const callsAfterSeed = doc.getTextCalls;
    setActive(false);
    setActive(true);
    expect(doc.getTextCalls).toBe(callsAfterSeed);
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
  });

  it("the active edge counts again after a scan that failed", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { slots, doc, flush, setActive } = setup({ active: false });
    flush("a b c\n");
    doc.getTextThrows = true;
    vi.advanceTimersByTime(500);
    doc.getTextThrows = false;
    setActive(true);
    expect(slots.count.text).toBe("3 words · 6 chars · 1 min read");
  });

  it("a hidden panel's count still catches up once the edits pause", () => {
    const { slots, flush } = setup({ active: false });
    flush("a b c d e\n");
    vi.advanceTimersByTime(500);
    expect(slots.count.text).toBe("5 words · 10 chars · 1 min read");
  });

  it("a pending scan does not fire after dispose", () => {
    const { wiring, slots, doc, flush, markDisposed } = setup({ active: true });
    flush("a b c\n");
    const callsBeforeDispose = doc.getTextCalls;
    markDisposed();
    wiring.dispose();
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsBeforeDispose);
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
  });

  it("a direct dispose (disposed flag not set) still drops the pending scan", () => {
    const { wiring, doc, flush } = setup({ active: true });
    flush("a b c\n");
    const callsBeforeDispose = doc.getTextCalls;
    wiring.dispose();
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsBeforeDispose);
  });

  it("the active edge clears the pending timer itself, not only via the fire-time version check", () => {
    const { flush, setActive } = setup({ active: false });
    flush("a b c\n");
    expect(vi.getTimerCount()).toBe(1);
    setActive(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a pending scan does not fire once the panel is disposed, even if wiring.dispose() never ran", () => {
    // The panel sets its disposed flag before its disposables loop, and a
    // throwing earlier disposable can skip caretWiring.dispose(): the fire-time
    // isDisposed() check is then the only stop.
    const { slots, doc, flush, markDisposed } = setup({ active: true });
    flush("a b c\n");
    const callsBeforeDispose = doc.getTextCalls;
    markDisposed();
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsBeforeDispose);
    expect(slots.count.text).toBe("1 word · 4 chars · 1 min read");
  });

  it("a throw from the deferred scan is contained and logged, not thrown from the timer", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { doc, flush } = setup({ active: true });
    flush("a b c\n");
    doc.getTextThrows = true;
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(errors).toHaveBeenCalledWith(
      "[quoll] status bar: the debounced count refresh failed",
      expect.any(Error)
    );
  });

  it("dispose cancels the pending scan even when a status-bar slot throws on dispose", () => {
    const { wiring, slots, doc, flush } = setup({ active: true });
    // This wiring's dispose throws, so keep afterEach from calling it again.
    created.splice(created.indexOf(wiring), 1);
    slots.caret.dispose = (): void => {
      throw new Error("slot dispose failed");
    };
    flush("a b c\n");
    const callsBeforeDispose = doc.getTextCalls;
    expect(() => wiring.dispose()).toThrow("slot dispose failed");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(doc.getTextCalls).toBe(callsBeforeDispose);
  });
});
