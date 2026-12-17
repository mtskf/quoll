import { describe, expect, it, vi } from "vitest";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { PROTOCOL_VERSION } from "../../../src/shared/protocol.js";

// Provider-level pin for the split-panel Problems lifecycle: two Quoll panels
// resolved on ONE document by the SAME provider (Split Editor). Closing the
// first must leave that uri's Problems entry alone; closing the last clears it.
// lint-mirror.test.ts pins the counting itself; this pins that the panel
// actually wires attach (on resolve) and detach (on dispose).

type SinkCall = { op: "set" | "delete" | "clear"; uri?: string };
const sinkCalls: SinkCall[] = [];

vi.mock("vscode", async (importOriginal) => {
  const stub = await importOriginal<typeof import("../vscode-stub.js")>();
  const event = () => ({ dispose() {} });
  return {
    ...stub,
    StatusBarAlignment: { Right: 2 },
    Disposable: {
      from: (...items: Array<{ dispose(): void }>) => ({
        dispose: () =>
          items.forEach((i) => {
            i.dispose();
          }),
      }),
    },
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri: { toString(): string }) => sinkCalls.push({ op: "set", uri: uri.toString() }),
        delete: (uri: { toString(): string }) =>
          sinkCalls.push({ op: "delete", uri: uri.toString() }),
        clear: () => sinkCalls.push({ op: "clear" }),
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

const lintPost = {
  protocol: PROTOCOL_VERSION,
  type: "lint-diagnostics",
  diagnostics: [
    {
      startLine: 0,
      startCharacter: 0,
      endLine: 0,
      endCharacter: 4,
      severity: "warning",
      code: "no-trailing-spaces",
      message: "Trailing spaces",
    },
  ],
};

describe("split Quoll panels on one document: Problems lifecycle", () => {
  it("keeps Problems when the first panel closes and clears them when the last closes", () => {
    sinkCalls.length = 0;
    const { first, second } = setup();
    first.inbound(lintPost);
    expect(sinkCalls).toEqual([{ op: "set", uri: OWN }]);

    // First close: no new lint post, and the uri's entry must survive.
    first.dispose();
    expect(sinkCalls).toEqual([{ op: "set", uri: OWN }]);

    // Last close clears exactly this uri.
    second.dispose();
    expect(sinkCalls).toEqual([
      { op: "set", uri: OWN },
      { op: "delete", uri: OWN },
    ]);
  });
});
