import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TabInputCustom,
  TabInputText,
  TabInputTextDiff,
  type TextEditor,
  window,
  workspace,
} from "vscode";

// toggle-editor.ts value-imports QuollEditorPanel (for `.viewType`); mock it so
// loading this test does NOT evaluate the full panel module (and its many vscode
// surfaces) under the stub — same pattern as extension.activate.test.ts. The
// mock also supplies the `viewType` the forward-command cases below match on
// (the `toggle-editor.ts` active-tab gate + the real `findSourceTab`): a
// mismatch would turn every such case into the early-return no-op.
vi.mock("../../../src/extension/session/quoll-editor-panel.js", () => ({
  QuollEditorPanel: { viewType: "quoll.editMarkdown" },
}));

import { commands } from "vscode";
import {
  clearActiveSwitchPoster,
  setActiveSwitchPoster,
} from "../../../src/extension/surface/switch-poster.js";
import {
  decideSwitchTarget,
  registerToggleEditor,
  reopenActiveQuollTabAsText,
  reopenTextEditorAsQuoll,
} from "../../../src/extension/surface/toggle-editor.js";

describe("decideSwitchTarget", () => {
  it("switches to the text editor when the active tab is Quoll (forward wins)", () => {
    expect(decideSwitchTarget({ onQuollTab: true, activeMarkdownUriKey: "file:///a.md" })).toBe(
      "to-text"
    );
  });

  it("switches to Quoll when a markdown text editor is active", () => {
    expect(decideSwitchTarget({ onQuollTab: false, activeMarkdownUriKey: "file:///a.md" })).toBe(
      "to-quoll"
    );
  });

  it("does nothing when neither a Quoll tab nor a markdown text editor is active", () => {
    expect(decideSwitchTarget({ onQuollTab: false, activeMarkdownUriKey: null })).toBe("none");
  });
});

describe("reopenActiveQuollTabAsText (forward command wiring)", () => {
  const key = "file:///a.md";
  const uri = { toString: () => key, path: "/a.md", scheme: "file" } as never;
  const activeTabGroup = window.tabGroups.activeTabGroup as { activeTab: unknown };
  let savedActiveTab: unknown;
  const poster = vi.fn((_uriKey: string) => true);

  beforeEach(() => {
    vi.clearAllMocks();
    savedActiveTab = activeTabGroup.activeTab;
    activeTabGroup.activeTab = { input: new TabInputCustom(uri, "quoll.editMarkdown") };
  });

  afterEach(() => {
    clearActiveSwitchPoster(poster);
    activeTabGroup.activeTab = savedActiveTab;
    vi.restoreAllMocks();
  });

  it("forwards to the active panel without opening text", async () => {
    setActiveSwitchPoster(poster);
    const execute = vi.spyOn(commands, "executeCommand");
    await reopenActiveQuollTabAsText();
    expect(execute).not.toHaveBeenCalled();
    expect(poster).toHaveBeenCalledExactlyOnceWith(key);
  });

  it.each(["no panel", "different panel"])("logs and opens nothing with %s", async (scenario) => {
    if (scenario === "different panel") {
      poster.mockReturnValueOnce(false);
      setActiveSwitchPoster(poster);
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const execute = vi.spyOn(commands, "executeCommand");
    await reopenActiveQuollTabAsText();
    expect(execute).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[quoll] forward: no Quoll panel for the active tab; switch not sent"
    );
    if (scenario === "different panel") {
      expect(poster).toHaveBeenCalledExactlyOnceWith(key);
    }
  });
});

// Reverse-swap gates: canEditWith is the ONLY readonly / scheme gate for the
// title-bar cat button, and the TabInputText check is the ONLY gate keeping the
// Command-Palette toggle off a markdown diff side.
describe("reverse swap gates", () => {
  const tabGroups = window.tabGroups as unknown as {
    activeTabGroup: { activeTab: unknown };
    all: unknown[];
  };
  let saved: { activeTab: unknown; all: unknown[] };

  /** Make `input` the active tab of the only group (viewColumn 1) and return it. */
  function placeActiveTab(input: unknown): unknown {
    const group: { viewColumn: number; tabs: unknown[] } = { viewColumn: 1, tabs: [] };
    const tab = { input, group };
    group.tabs.push(tab);
    tabGroups.activeTabGroup.activeTab = tab;
    tabGroups.all = [group];
    return tab;
  }

  function mdEditor(scheme = "file", path = "/a.md", languageId = "markdown") {
    const key = `${scheme}://${path}`;
    const uri = { toString: () => key, path, scheme };
    return {
      document: { uri, languageId },
      selection: { active: { line: 0, character: 0 } },
    } as never;
  }

  const openWithCalls = (execute: { mock: { calls: unknown[][] } }) =>
    execute.mock.calls.filter((c) => c[0] === "vscode.openWith");

  beforeEach(() => {
    saved = { activeTab: tabGroups.activeTabGroup.activeTab, all: tabGroups.all };
  });

  afterEach(() => {
    tabGroups.activeTabGroup.activeTab = saved.activeTab;
    tabGroups.all = saved.all;
    vi.restoreAllMocks();
  });

  /** Drive `run` to a completed reverse swap and pin its order: Quoll opens for
   *  the editor's uri, and the captured source tab closes only AFTER that open
   *  succeeds (a failed open must never cost the user their source tab). */
  async function expectInPlaceSwap(
    run: () => Promise<void>,
    editor: unknown,
    source: unknown
  ): Promise<void> {
    let settleOpen!: () => void;
    const opened = new Promise<void>((resolve) => {
      settleOpen = resolve;
    });
    const execute = vi.spyOn(commands, "executeCommand").mockReturnValue(opened);
    const close = vi.spyOn(window.tabGroups, "close");
    const swap = run();
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(close).not.toHaveBeenCalled();
    // What the open does to the tab model: Quoll becomes the active tab in the
    // source group, and another split holds the same file as text. Only a source
    // captured BEFORE the open still identifies the source group's text tab.
    const uri = (editor as TextEditor).document.uri;
    const sourceGroup = (source as { group: { viewColumn: number; tabs: unknown[] } }).group;
    const quollTab = { input: new TabInputCustom(uri, "quoll.editMarkdown"), group: sourceGroup };
    sourceGroup.tabs.push(quollTab);
    const otherSplit: { viewColumn: number; tabs: unknown[] } = { viewColumn: 2, tabs: [] };
    otherSplit.tabs.push({ input: new TabInputText(uri), group: otherSplit });
    tabGroups.all = [otherSplit, sourceGroup];
    tabGroups.activeTabGroup.activeTab = quollTab;
    settleOpen();
    await swap;
    expect(openWithCalls(execute)).toEqual([["vscode.openWith", uri, "quoll.editMarkdown"]]);
    expect(close).toHaveBeenCalledExactlyOnceWith(source, true);
  }

  describe("reopenTextEditorAsQuoll", () => {
    it("opens Quoll, then closes the source text tab, for a writable file editor (control)", async () => {
      const editor = mdEditor();
      const source = placeActiveTab(new TabInputText((editor as TextEditor).document.uri));
      await expectInPlaceSwap(() => reopenTextEditorAsQuoll(editor), editor, source);
    });

    it("keeps the source text tab open and reports the error when the open fails", async () => {
      const editor = mdEditor();
      placeActiveTab(new TabInputText((editor as TextEditor).document.uri));
      vi.spyOn(commands, "executeCommand").mockRejectedValue(new Error("open failed"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const error = vi.spyOn(window, "showErrorMessage");
      const close = vi.spyOn(window.tabGroups, "close");
      await reopenTextEditorAsQuoll(editor);
      expect(error).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
    });

    it("shows no link from the error text of a failed open", async () => {
      const editor = mdEditor();
      placeActiveTab(new TabInputText((editor as TextEditor).document.uri));
      vi.spyOn(commands, "executeCommand").mockRejectedValue(new Error("[x](command:y)"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const error = vi.spyOn(window, "showErrorMessage");
      await reopenTextEditorAsQuoll(editor);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        "Quoll: could not open the rich editor:  x (command:y)"
      );
    });

    it.each([
      ["a read-only file system", mdEditor(), "Quoll cannot open a read-only document."],
      [
        "a non-file scheme",
        mdEditor("untitled"),
        'Quoll can only open files on disk (scheme "untitled" is not supported).',
      ],
      ["an MDX file", mdEditor("file", "/a.mdx"), "Quoll does not support MDX (.mdx) files."],
      [
        "another language",
        mdEditor("file", "/a.txt", "plaintext"),
        "Quoll only opens Markdown files (.md / markdown language).",
      ],
    ])("warns and does not open Quoll for %s", async (_label, editor, message) => {
      vi.spyOn(workspace.fs, "isWritableFileSystem").mockReturnValue(false);
      const warn = vi.spyOn(window, "showWarningMessage");
      const execute = vi.spyOn(commands, "executeCommand");
      await reopenTextEditorAsQuoll(editor);
      expect(warn).toHaveBeenCalledExactlyOnceWith(message);
      expect(openWithCalls(execute)).toHaveLength(0);
    });
  });

  describe("quoll.toggleEditor", () => {
    /** Register the command over a markdown editor whose active tab is
     *  `activeInput(uri)`; `invoke` runs the registered handler. */
    function setupToggle(activeInput: (uri: never) => unknown) {
      let handler: (() => Promise<void>) | undefined;
      vi.spyOn(commands, "registerCommand").mockImplementation((_id, cb) => {
        handler = cb as () => Promise<void>;
        return { dispose: () => undefined };
      });
      const editor = mdEditor();
      vi.spyOn(window, "activeTextEditor", "get").mockReturnValue(editor);
      const source = placeActiveTab(activeInput((editor as TextEditor).document.uri as never));
      registerToggleEditor();
      return { editor, source, invoke: async () => handler?.() };
    }

    it("swaps an active markdown text tab into Quoll in place (control)", async () => {
      const { editor, source, invoke } = setupToggle((uri: never) => new TabInputText(uri));
      await expectInPlaceSwap(invoke, editor, source);
    });

    it("does not swap when the active text tab is a different document", async () => {
      const other = { toString: () => "file:///b.md", path: "/b.md", scheme: "file" } as never;
      const { invoke } = setupToggle(() => new TabInputText(other));
      const execute = vi.spyOn(commands, "executeCommand");
      await invoke();
      expect(openWithCalls(execute)).toHaveLength(0);
    });

    it("does not swap when the active tab is a markdown diff", async () => {
      const info = vi.spyOn(window, "showInformationMessage");
      const { invoke } = setupToggle((uri: never) => new TabInputTextDiff(uri, uri));
      const execute = vi.spyOn(commands, "executeCommand");
      await invoke();
      expect(openWithCalls(execute)).toHaveLength(0);
      expect(info).toHaveBeenCalledOnce();
    });
  });
});
