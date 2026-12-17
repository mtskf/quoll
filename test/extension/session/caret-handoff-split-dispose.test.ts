import { afterEach, describe, expect, it, vi } from "vitest";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { PROTOCOL_VERSION } from "../../../src/shared/protocol.js";
import { fireActiveTextEditor, resetStubEditorListeners } from "../vscode-stub.js";

// Provider-level pin for the split-panel caret-handoff owner across a FAILING
// teardown: two Quoll panels on one document, the owner closes, and its
// disposables loop throws before reaching the caret wiring. The panel must
// still release its owner claim, so the surviving panel's caret reaches the
// text editor on the next activation. caret-handoff-wiring.test.ts pins the
// registry itself; this pins that onDidDispose releases the claim right after
// its disposed flag, ahead of every later step that can throw (the disposed
// dispatch, the disposables loop).

// Flip to make the next Disposable.from(...).dispose() throw before disposing
// any item — a stand-in for an earlier disposable that throws.
let throwOnTeardown = false;

vi.mock("vscode", async (importOriginal) => {
  const stub = await importOriginal<typeof import("../vscode-stub.js")>();
  const event = () => ({ dispose() {} });
  return {
    ...stub,
    StatusBarAlignment: { Right: 2 },
    Disposable: {
      from: (...items: Array<{ dispose(): void }>) => ({
        dispose: () => {
          if (throwOnTeardown) {
            throwOnTeardown = false;
            throw new Error("teardown failed");
          }
          items.forEach((i) => {
            i.dispose();
          });
        },
      }),
    },
    languages: {
      createDiagnosticCollection: () => ({
        set() {},
        delete() {},
        clear() {},
        dispose() {},
      }),
    },
    window: { ...stub.window, activeColorTheme: { kind: 1 }, onDidChangeActiveColorTheme: event },
    workspace: {
      ...stub.workspace,
      onDidChangeTextDocument: event,
      onWillSaveTextDocument: event,
    },
  };
});

// `untitled` keeps the panel off the file-system watcher path (not stubbed).
const OWN = "untitled:draft.md";

function makePanel() {
  let inbound!: (message: unknown) => void;
  let dispose!: () => void;
  const panel = {
    active: true,
    visible: true,
    webview: {
      postMessage: vi.fn(() => Promise.resolve(true)),
      onDidReceiveMessage: (cb: typeof inbound) => {
        inbound = cb;
        return { dispose() {} };
      },
    },
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: (cb: () => void) => {
      dispose = cb;
    },
  };
  return { panel, inbound: (m: unknown) => inbound(m), dispose: () => dispose() };
}

function setup() {
  const uri = { scheme: "untitled", fsPath: "/draft.md", toString: () => OWN };
  const document = {
    uri,
    version: 1,
    eol: 1,
    languageId: "markdown",
    isDirty: false,
    getText: () => "seed",
    save: vi.fn(),
  };
  const slot = () => ({ show() {}, hide() {}, dispose() {} });
  const harness = {
    buildWebviewHtmlOverride: () => "",
    newStatusBarItem: slot,
    recordEvent: vi.fn(),
    recordInbound: vi.fn(),
    setActivePanel: vi.fn(),
    recordError: vi.fn(),
  };
  const provider = new QuollEditorPanel(
    {
      extensionUri: { path: "/extension" },
      subscriptions: [],
      // The panel reads the view-state store on `ready`.
      workspaceState: { get: () => undefined, update: () => Promise.resolve() },
    } as never,
    harness as never
  );
  const first = makePanel();
  const second = makePanel();
  provider.resolveCustomTextEditor(document as never, first.panel as never, {} as never);
  provider.resolveCustomTextEditor(document as never, second.panel as never, {} as never);
  return { first, second };
}

const caretReport = (character: number) => ({
  protocol: PROTOCOL_VERSION,
  type: "caret-report",
  line: 0,
  character,
  selectedChars: 0,
});

// A text editor for the shared document that records every native selection write.
function makeTextEditor() {
  const writes: Array<{ line: number; character: number }> = [];
  const editor = {
    document: {
      uri: { toString: () => OWN },
      lineCount: 1,
      lineAt: () => ({ text: "seed" }),
    },
    get selection() {
      return { active: { line: 0, character: 0 } };
    },
    set selection(value: { active: { line: number; character: number } }) {
      writes.push({ line: value.active.line, character: value.active.character });
    },
    revealRange() {},
  };
  return { editor, writes };
}

describe("split Quoll panels on one document: caret-handoff owner on a failing teardown", () => {
  afterEach(() => {
    throwOnTeardown = false;
    resetStubEditorListeners();
  });

  it("a throwing disposables loop still releases the closing owner's claim", () => {
    resetStubEditorListeners();
    // Both panels construct active, so the second is the owner.
    const { first, second } = setup();
    first.inbound(caretReport(1));
    second.inbound(caretReport(3));

    throwOnTeardown = true;
    second.dispose();
    expect(throwOnTeardown).toBe(false); // the loop really threw

    const { editor, writes } = makeTextEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 0, character: 1 }]);

    first.dispose();
  });

  it("a throw right after the disposed flag still releases the closing owner's claim", () => {
    resetStubEditorListeners();
    const { first, second } = setup();
    first.inbound(caretReport(1));
    second.inbound(caretReport(3));

    // Fail the first step after `disposed = true` (clearing the startup timer):
    // a stand-in for any later teardown step that throws, the `disposed`
    // dispatch included. The release must already have run.
    const spy = vi.spyOn(globalThis, "clearTimeout").mockImplementationOnce(() => {
      throw new Error("teardown step failed");
    });
    expect(() => second.dispose()).toThrow("teardown step failed");
    spy.mockRestore();

    const { editor, writes } = makeTextEditor();
    fireActiveTextEditor(editor);
    expect(writes).toEqual([{ line: 0, character: 1 }]);

    first.dispose();
  });
});
