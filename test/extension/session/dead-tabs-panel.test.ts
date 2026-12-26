import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { openOwnText } from "../../../src/extension/surface/own-text-opens.js";
import { buildCanStoreMessage } from "../../../src/shared/protocol.js";
import {
  fireTabChange,
  fireTextDocumentChange,
  resetStubTabListeners,
  TabInputText,
  workspace,
} from "../vscode-stub.js";

// What a panel tells dead-tabs.ts, and what it leaves alone while a tab is replaced.

vi.mock("vscode", async (importOriginal) => {
  const stub = await importOriginal<typeof import("../vscode-stub.js")>();
  const event = () => ({ dispose() {} });
  return {
    ...stub,
    StatusBarAlignment: { Right: 2 },
    Disposable: {
      from: (...items: Array<{ dispose(): void }>) => ({
        dispose: () => {
          for (const item of items) {
            item.dispose();
          }
        },
      }),
    },
    window: { ...stub.window, activeColorTheme: { kind: 1 }, onDidChangeActiveColorTheme: event },
    workspace: { ...stub.workspace, onWillSaveTextDocument: event },
  };
});

const DISK = "text on disk";
const uri = {
  scheme: "file",
  path: "/a.md",
  fsPath: "/a.md",
  toString: () => "file:///a.md",
};

function setup({ takeFocus = false, htmlFails = false } = {}) {
  let inbound!: (message: unknown) => void;
  let dispose!: () => void;
  const document = {
    uri,
    version: 1,
    eol: 1,
    languageId: "markdown",
    isDirty: false,
    text: DISK,
    getText: () => document.text,
    positionAt: (offset: number) => ({ line: 0, character: offset }),
  };
  const webview = {
    html: "",
    cspSource: "https://csp.example",
    asWebviewUri: (u: { path: string }) => `https://csp.example${u.path}`,
    postMessage: () => Promise.resolve(true),
    onDidReceiveMessage: (cb: typeof inbound) => {
      inbound = cb;
      return { dispose() {} };
    },
  };
  const panel = {
    active: true,
    visible: true,
    webview,
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: (cb: () => void) => {
      dispose = cb;
    },
  };
  const slot = () => ({ show() {}, hide() {}, dispose() {} });
  const harness = {
    newStatusBarItem: slot,
    recordEvent() {},
    recordInbound() {},
    recordError() {},
    setActivePanel() {},
    ...(htmlFails && {
      buildWebviewHtmlOverride: () => {
        throw new Error("refused");
      },
    }),
  };
  const page = { takeFocus, setCanStore: vi.fn(), closed: vi.fn() };
  const deadTabs = { pageOpened: vi.fn(() => page), isDead: () => false, watch: vi.fn() };
  const context = {
    extensionUri: { path: "/extension" },
    subscriptions: [],
    workspaceState: { get: () => undefined, update: () => Promise.resolve() },
  };
  new QuollEditorPanel(
    context as never,
    harness as never,
    "local",
    deadTabs as never
  ).resolveCustomTextEditor(document as never, panel as never, {} as never);
  return { page, deadTabs, panel, webview, document, inbound, dispose };
}

describe("a panel and the record of open pages", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStubTabListeners();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reports its page, whether that can store, and its end", () => {
    const s = setup();
    expect(s.deadTabs.pageOpened).toHaveBeenCalledExactlyOnceWith(uri, s.panel);
    s.inbound(buildCanStoreMessage(true));
    s.inbound(buildCanStoreMessage(false));
    expect(s.page.setCanStore.mock.calls).toEqual([[true], [false]]);
    expect(s.page.closed).not.toHaveBeenCalled();
    s.dispose();
    expect(s.page.closed).toHaveBeenCalledOnce();
  });

  it("takes the page back when it cannot be built", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(setup({ htmlFails: true }).page.closed).toHaveBeenCalledOnce();
  });

  it.each([true, false])("tells the page whether it may take the focus (%s)", (takeFocus) => {
    const s = setup({ takeFocus });
    expect(s.webview.html.includes("data-take-focus")).toBe(takeFocus);
    s.dispose();
  });

  // Closing a text tab with "Don't Save" reverts the document for Quoll too, which
  // the panel repairs. The bridge that replaces a dead tab closes in the same way.
  it("does not undo a File: Revert when Quoll closes its own text tab", async () => {
    const s = setup();
    const applied = vi.spyOn(workspace, "applyEdit");
    const change = (text: string, isDirty: boolean) => {
      Object.assign(s.document, { text, isDirty, version: s.document.version + 1 });
      fireTextDocumentChange(s.document);
    };
    const closeTextTab = async () => {
      fireTabChange({ opened: [], changed: [], closed: [{ input: new TabInputText(uri) }] });
      await vi.advanceTimersByTimeAsync(0);
    };
    change("typed", true);
    change(DISK, false);
    await openOwnText(uri.toString(), closeTextTab);
    expect(applied).not.toHaveBeenCalled();
    // The same close by the user is repaired: the case above is not empty.
    await closeTextTab();
    expect(applied).toHaveBeenCalledOnce();
    s.dispose();
  });
});
