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
import { openInTextEditor } from "../../../src/extension/surface/reopen-text-editor.js";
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

vi.mock("../../../src/extension/surface/reopen-text-editor.js", () => ({
  openInTextEditor: vi.fn(async () => undefined),
}));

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
    expect(openInTextEditor).not.toHaveBeenCalled();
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
    expect(openInTextEditor).not.toHaveBeenCalled();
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
  const activeTabGroup = window.tabGroups.activeTabGroup as { activeTab: unknown };
  let savedActiveTab: unknown;

  function mdEditor(scheme = "file") {
    const key = `${scheme}:///a.md`;
    const uri = { toString: () => key, path: "/a.md", scheme };
    return {
      document: { uri, languageId: "markdown" },
      selection: { active: { line: 0, character: 0 } },
    } as never;
  }

  const openWithCalls = (execute: { mock: { calls: unknown[][] } }) =>
    execute.mock.calls.filter((c) => c[0] === "vscode.openWith");

  beforeEach(() => {
    savedActiveTab = activeTabGroup.activeTab;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    activeTabGroup.activeTab = savedActiveTab;
    vi.restoreAllMocks();
  });

  describe("reopenTextEditorAsQuoll", () => {
    it("opens Quoll for a writable file editor (control)", async () => {
      const execute = vi.spyOn(commands, "executeCommand");
      await reopenTextEditorAsQuoll(mdEditor());
      expect(openWithCalls(execute)).toHaveLength(1);
    });

    it.each([
      ["a read-only file system", "file", false],
      ["a non-file scheme", "untitled", true],
    ])("warns and does not open Quoll for %s", async (_label, scheme, writable) => {
      vi.spyOn(workspace.fs, "isWritableFileSystem").mockReturnValue(writable);
      const warn = vi.spyOn(window, "showWarningMessage");
      const execute = vi.spyOn(commands, "executeCommand");
      await reopenTextEditorAsQuoll(mdEditor(scheme));
      expect(warn).toHaveBeenCalledOnce();
      expect(openWithCalls(execute)).toHaveLength(0);
    });
  });

  describe("quoll.toggleEditor", () => {
    async function runToggle(activeInput: (uri: never) => unknown) {
      let handler: (() => Promise<void>) | undefined;
      vi.spyOn(commands, "registerCommand").mockImplementation((_id, cb) => {
        handler = cb as () => Promise<void>;
        return { dispose: () => undefined };
      });
      const editor = mdEditor();
      vi.spyOn(window, "activeTextEditor", "get").mockReturnValue(editor);
      activeTabGroup.activeTab = {
        input: activeInput((editor as TextEditor).document.uri as never),
      };
      const execute = vi.spyOn(commands, "executeCommand");
      registerToggleEditor();
      await handler?.();
      return execute;
    }

    it("swaps an active markdown text tab into Quoll (control)", async () => {
      const execute = await runToggle((uri: never) => new TabInputText(uri));
      expect(openWithCalls(execute)).toHaveLength(1);
    });

    it("does not swap when the active text tab is a different document", async () => {
      const other = { toString: () => "file:///b.md", path: "/b.md", scheme: "file" } as never;
      const execute = await runToggle(() => new TabInputText(other));
      expect(openWithCalls(execute)).toHaveLength(0);
    });

    it("does not swap when the active tab is a markdown diff", async () => {
      const info = vi.spyOn(window, "showInformationMessage");
      const execute = await runToggle((uri: never) => new TabInputTextDiff(uri, uri));
      expect(openWithCalls(execute)).toHaveLength(0);
      expect(info).toHaveBeenCalledOnce();
    });
  });
});
