import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabInputCustom, TabInputText } from "vscode";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { createDeadTabs } from "../../../src/extension/surface/dead-tabs.js";
import { openOwnText } from "../../../src/extension/surface/own-text-opens.js";
import { registerSurfaceRestoreWatcher } from "../../../src/extension/surface/surface-restore-watcher.js";
import { buildCanStoreMessage } from "../../../src/shared/protocol.js";
import {
  commands,
  env,
  fireActiveTextEditor,
  fireTabChange,
  fireTextDocumentChange,
  resetStubEditorListeners,
  resetStubTabListeners,
  window,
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

function setup({
  takeFocus = false,
  htmlFails = false,
  viewColumn = 1,
  realDeadTabs = undefined as unknown,
} = {}) {
  let viewStateChanged: Array<(e: unknown) => void> = [];
  const posted: Array<{ type: string }> = [];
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
    postMessage: (message: { type: string }) => {
      posted.push(message);
      return Promise.resolve(true);
    },
    onDidReceiveMessage: (cb: typeof inbound) => {
      inbound = cb;
      return { dispose() {} };
    },
  };
  const panel = {
    active: true,
    visible: true,
    viewColumn,
    webview,
    onDidChangeViewState: (cb: (e: unknown) => void) => {
      viewStateChanged = [...viewStateChanged, cb];
      return { dispose() {} };
    },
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
  const page = { takeFocus, setCanStore: vi.fn(), failed: vi.fn(), closed: vi.fn() };
  const deadTabs = { pageOpened: vi.fn(() => page), hasNoEditor: () => false, watch: vi.fn() };
  const context = {
    extensionUri: { path: "/extension" },
    subscriptions: [],
    workspaceState: { get: () => undefined, update: () => Promise.resolve() },
  };
  new QuollEditorPanel(
    context as never,
    harness as never,
    "local",
    (realDeadTabs ?? deadTabs) as never
  ).resolveCustomTextEditor(document as never, panel as never, {} as never);
  const setActive = (active: boolean): void => {
    panel.active = active;
    for (const cb of viewStateChanged) {
      cb({ webviewPanel: panel });
    }
  };
  return { page, deadTabs, panel, webview, document, inbound, dispose, posted, setActive };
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

  it("reports the end of a page that cannot be built only when its tab goes", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { page, dispose } = setup({ htmlFails: true });
    expect(page.failed).toHaveBeenCalledOnce();
    expect(page.closed).not.toHaveBeenCalled();
    dispose();
    expect(page.closed).toHaveBeenCalledOnce();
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
      fireTabChange({
        opened: [],
        changed: [],
        closed: [{ input: new TabInputText(uri as never) }],
      });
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

describe("a dead tab that is replaced by a real panel", () => {
  const VIEW_TYPE = "quoll.editMarkdown";
  interface FakeTab {
    input: unknown;
    isActive: boolean;
    isPreview: boolean;
    group: { viewColumn: number; tabs: FakeTab[]; readonly activeTab: FakeTab | undefined };
  }
  const groups = window.tabGroups.all as unknown as Array<FakeTab["group"]>;
  const put = (viewColumn: number, input: unknown): FakeTab => {
    let group = groups.find((g) => g.viewColumn === viewColumn);
    if (group === undefined) {
      const tabs: FakeTab[] = [];
      group = {
        viewColumn,
        tabs,
        get activeTab() {
          return tabs.at(-1);
        },
      };
      groups.push(group);
    }
    const tab = { input, isActive: true, isPreview: false, group };
    group.tabs.push(tab);
    return tab;
  };
  const activate = (viewColumn: number) => {
    window.tabGroups.activeTabGroup = groups.find(
      (g) => g.viewColumn === viewColumn
    ) as unknown as typeof window.tabGroups.activeTabGroup;
  };
  const tabEvent = (e: object) => fireTabChange({ opened: [], closed: [], changed: [], ...e });
  const quollTab = () => new TabInputCustom(uri as never, VIEW_TYPE);

  let warnings: string[];
  let opens: string[];
  let watching: { dispose(): void };
  /** The panel that VS Code asks for in this group. */
  let openPanel: (viewColumn: number) => void;

  function start(pages: number) {
    const record = {
      session: env.sessionId,
      pages: Array.from({ length: pages }, () => ({ uri: uri.toString(), canStore: true })),
    };
    const state = { get: () => record, update: () => Promise.resolve() };
    const deadTabs = createDeadTabs(VIEW_TYPE, state as never, (m) => warnings.push(m));
    return deadTabs;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetStubTabListeners();
    resetStubEditorListeners();
    groups.length = 0;
    warnings = [];
    opens = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(workspace, "openTextDocument").mockImplementation(async () => ({ isDirty: false }));
    vi.spyOn(window.tabGroups, "close").mockImplementation(async (closing) => {
      const tab = closing as FakeTab;
      tab.group.tabs.splice(tab.group.tabs.indexOf(tab), 1);
      tabEvent({ closed: [tab] });
      return true;
    });
    vi.spyOn(commands, "executeCommand").mockImplementation(async (name, _uri, viewType, o) => {
      // Such as the first step of a return to a Quoll tab.
      if (name !== "vscode.openWith") {
        opens.push(name as string);
        return undefined;
      }
      if (opens.length > 20) {
        throw new Error("it opens tabs without end");
      }
      const { viewColumn } = o as { viewColumn: number };
      opens.push(`${viewType} @${viewColumn}`);
      const isText = viewType === "default";
      const tab = put(viewColumn, isText ? new TabInputText(uri as never) : quollTab());
      activate(viewColumn);
      tabEvent({ opened: [tab] });
      const top = { line: 0, character: 0 };
      fireActiveTextEditor(
        isText ? { document: { uri }, selection: { active: top }, revealRange() {} } : undefined
      );
      if (!isText) {
        openPanel(viewColumn);
      }
      return undefined;
    });
  });
  afterEach(() => {
    watching.dispose();
    groups.length = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("leaves the text open, after one try and one message, when no page can be built", async () => {
    put(1, quollTab());
    activate(1);
    const deadTabs = start(1);
    openPanel = (viewColumn) => {
      setup({ htmlFails: true, viewColumn, realDeadTabs: deadTabs });
    };
    watching = deadTabs.watch();
    const returning = registerSurfaceRestoreWatcher(VIEW_TYPE, deadTabs.hasNoEditor);
    const textTabs = () => groups[0].tabs.filter((tab) => tab.input instanceof TabInputText);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(textTabs()).toHaveLength(1);
    // The user closes the text and opens the file again.
    await window.tabGroups.close(textTabs()[0]);
    tabEvent({ opened: [put(1, new TabInputText(uri as never))] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(textTabs()).toHaveLength(1);
    expect(opens).toEqual(["default @1", `${VIEW_TYPE} @1`]);
    expect(warnings).toHaveLength(1);
    returning.dispose();
  });

  it("does not move the caret of a living copy in another group", async () => {
    put(1, quollTab());
    put(2, quollTab());
    activate(1);
    const deadTabs = start(1);
    openPanel = (viewColumn) => {
      setup({ viewColumn, realDeadTabs: deadTabs }).inbound(buildCanStoreMessage(true));
    };
    const left = setup({ viewColumn: 1, realDeadTabs: deadTabs });
    left.inbound(buildCanStoreMessage(true));
    left.setActive(false);
    watching = deadTabs.watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toContain(`${VIEW_TYPE} @2`);
    left.setActive(true);
    expect(left.posted.map(({ type }) => type)).not.toContain("caret-apply");
  });
});
