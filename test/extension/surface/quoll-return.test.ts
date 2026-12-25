import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Tab, TextDocument, Uri } from "vscode";
import { TabInputCustom, TabInputText } from "vscode";
import { openOwnText } from "../../../src/extension/surface/own-text-opens.js";
import {
  isRequestedSelection,
  isReturningToQuoll,
  type ReturnDeps,
} from "../../../src/extension/surface/quoll-return.js";
import {
  __clearSurfaceMemoryForTest,
  __getRememberedSurfaceForTest,
  noteSurface,
} from "../../../src/extension/surface/surface-memory.js";
import {
  type RestoreDeps,
  registerSurfaceRestoreWatcher,
} from "../../../src/extension/surface/surface-restore-watcher.js";
import {
  fireTabChange,
  fireVisibleTextEditors,
  resetStubEditorListeners,
  resetStubTabListeners,
  window,
} from "../vscode-stub.js";

// Drives the real watcher with a small tab model: the file is open in Quoll and
// VS Code adds a text tab for it. The event order in each case is the one
// logged from VS Code 1.94.0 and 1.151.1.

const QUOLL = "quoll.editMarkdown";
const A = "file:///a.md";
const uri = { scheme: "file", path: "/a.md", toString: () => A } as unknown as Uri;

interface FakeTab {
  input: unknown;
  isDirty: boolean;
  isActive: boolean;
  isPreview: boolean;
  group: { viewColumn: number };
}
interface FakeGroup {
  viewColumn: number;
  tabs: FakeTab[];
}
interface OpenOptions {
  dirty?: boolean;
  pinned?: boolean;
}

const groups = window.tabGroups.all as unknown as FakeGroup[];
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const groupOf = (tab: FakeTab): FakeGroup | undefined =>
  groups.find((g) => g.viewColumn === tab.group.viewColumn);

/** Move the user to `column`, as clicking into another editor group does. */
function activateGroup(column: number): void {
  window.tabGroups.activeTabGroup = {
    viewColumn: column,
    get activeTab(): unknown {
      return groups.find((g) => g.viewColumn === column)?.tabs.find((t) => t.isActive);
    },
  } as typeof window.tabGroups.activeTabGroup;
}

function activate(tab: FakeTab): void {
  for (const t of groupOf(tab)?.tabs ?? []) {
    t.isActive = t === tab;
  }
}

/** Add a tab without activating it. */
function addTab(column: number, input: unknown, opts: OpenOptions = {}): FakeTab {
  let group = groups.find((g) => g.viewColumn === column);
  if (group === undefined) {
    group = { viewColumn: column, tabs: [] };
    groups.push(group);
  }
  const tab: FakeTab = {
    input,
    isDirty: opts.dirty ?? false,
    isActive: false,
    isPreview: !opts.pinned,
    group,
  };
  group.tabs.push(tab);
  return tab;
}

function showTab(column: number, input: unknown): FakeTab {
  const tab = addTab(column, input, { pinned: true });
  activate(tab);
  return tab;
}

function fireTabs(e: { opened?: unknown[]; closed?: unknown[] }): void {
  fireTabChange({ opened: [], closed: [], changed: [], ...e });
}

/** VS Code's step 1: the text tab appears, and becomes active in a second event. */
function openText(column = 1, opts: OpenOptions = {}): FakeTab {
  const tab = addTab(column, new TabInputText(uri), opts);
  fireTabs({ opened: [tab] });
  activate(tab);
  fireTabs({});
  return tab;
}

/** VS Code's one step for a file it opens in the background. */
function openTextInBackground(): FakeTab {
  const tab = addTab(1, new TabInputText(uri), { pinned: true });
  fireTabs({ opened: [tab] });
  return tab;
}

/** VS Code's step 2: the text editor shows. */
function showText(column = 1): void {
  window.visibleTextEditors = [{ viewColumn: column, document: { uri } }];
  fireVisibleTextEditors(window.visibleTextEditors);
}

/** Close `tab`; `next` is the tab VS Code goes to when it was active. */
function closeTab(tab: FakeTab, next?: FakeTab): void {
  const group = groupOf(tab);
  group?.tabs.splice(group.tabs.indexOf(tab), 1);
  if (tab.isActive && next !== undefined) {
    activate(next);
  }
  fireTabs({ closed: [tab] });
}

describe("opening a file that already has a Quoll tab", () => {
  let calls: string[];
  let doc: { isDirty: boolean };
  let roundTrip: () => void;
  let deps: ReturnDeps;
  let previewsEnabled: boolean;
  let closeGoesToLastTab: boolean;
  let closes: boolean;
  let err: MockInstance<typeof console.error>;
  let sub: { dispose(): void };
  let quoll: FakeTab;
  /** The tab VS Code goes to when the active text tab closes. */
  let next: FakeTab;

  beforeEach(() => {
    resetStubTabListeners();
    resetStubEditorListeners();
    __clearSurfaceMemoryForTest();
    groups.length = 0;
    window.visibleTextEditors = [];
    calls = [];
    previewsEnabled = true;
    closeGoesToLastTab = true;
    closes = true;
    err = vi.spyOn(console, "error").mockImplementation(() => {});
    doc = { isDirty: false };
    let settle = (): void => {};
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    roundTrip = () => settle();
    deps = {
      mainThreadRoundTrip: () => settled,
      openDoc: async () => doc as TextDocument,
      revealQuoll: async (u, viewType, column, preserveFocus) => {
        calls.push(
          `reveal ${u} ${viewType} @${column} ${preserveFocus ? "keep focus" : "take focus"}`
        );
        activate(quoll);
        next = quoll;
      },
      closeTextTab: async (tab: Tab) => {
        calls.push(tab.input instanceof TabInputText ? "close text" : "close other");
        if (closes) {
          closeTab(tab as unknown as FakeTab, next);
        }
        return closes;
      },
      previewsEnabled: () => previewsEnabled,
      closeGoesToLastTab: () => closeGoesToLastTab,
    };
    const restore: RestoreDeps = {
      openDoc: async () => doc as TextDocument,
      isWritableFileSystem: () => true,
      openInQuoll: async () => {
        calls.push("restore to Quoll");
      },
      openInText: async () => {
        calls.push("restore to text");
      },
      closeSourceTab: async () => {
        calls.push("restore close");
      },
    };
    noteSurface(A, "quoll");
    sub = registerSurfaceRestoreWatcher(QUOLL, restore, deps);
    quoll = showTab(1, new TabInputCustom(uri, QUOLL));
    next = quoll;
    activateGroup(1);
  });

  afterEach(async () => {
    // Let a return that a case left pending finish, so its mark cannot leak.
    roundTrip();
    groups.length = 0;
    fireTabs({});
    await flush();
    expect(isReturningToQuoll(A)).toBe(false);
    sub.dispose();
    resetStubTabListeners();
    resetStubEditorListeners();
    __clearSurfaceMemoryForTest();
    window.visibleTextEditors = [];
    window.tabGroups.activeTabGroup = { activeTab: undefined };
    err.mockRestore();
  });

  /** The end state every return must reach: no text tab, and Quoll shows. */
  function expectOnlyQuoll(): void {
    const texts = groups.flatMap((g) => g.tabs).filter((t) => t.input instanceof TabInputText);
    expect(texts).toEqual([]);
    expect(quoll.isActive).toBe(true);
  }

  it.each([
    // A single click opens a preview tab and leaves the focus in the Explorer.
    ["preview", false, "keep focus"],
    ["pinned", true, "take focus"],
  ])("goes back to the Quoll tab from a %s text tab", async (_label, pinned, focus) => {
    openText(1, { pinned });
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 ${focus}`, "close text"]);
    expectOnlyQuoll();
    expect(__getRememberedSurfaceForTest(A)).toBe("quoll");
  });

  it("takes the focus when a second click pins the text tab during the reveal", async () => {
    const text = openText();
    const reveal = deps.revealQuoll;
    deps.revealQuoll = async (...args) => {
      text.isPreview = false;
      await reveal(...args);
    };
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([
      `reveal ${A} ${QUOLL} @1 keep focus`,
      "close text",
      `reveal ${A} ${QUOLL} @1 take focus`,
    ]);
    expectOnlyQuoll();
  });

  it("goes back whatever was remembered", async () => {
    noteSurface(A, "text");
    openText();
    showText();
    roundTrip();
    await flush();
    expectOnlyQuoll();
  });

  it("goes back to a Quoll tab that was behind another tab", async () => {
    next = showTab(1, {});
    openText();
    showText();
    roundTrip();
    await flush();
    expectOnlyQuoll();
  });

  it("waits for the text editor to show, so a requested line is not cut off", async () => {
    openText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(isReturningToQuoll(A)).toBe(true);
    showText();
    await flush();
    expectOnlyQuoll();
    expect(isReturningToQuoll(A)).toBe(false);
  });

  it("leaves Reopen Editor With → Text Editor alone (the Quoll tab closes)", async () => {
    const text = openText(1, { pinned: true });
    closeTab(quoll);
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(groups[0]?.tabs).toEqual([text]);
    expect(__getRememberedSurfaceForTest(A)).toBe("text");
  });

  it("does not decide before the round trip: the close may still be on its way", async () => {
    const text = openText(1, { pinned: true });
    showText();
    await flush();
    expect(calls).toEqual([]);
    closeTab(quoll);
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(groups[0]?.tabs).toEqual([text]);
  });

  it("leaves a text tab that Quoll opened itself", async () => {
    await openOwnText(A, async () => {
      openText();
    });
    expect(isReturningToQuoll(A)).toBe(false);
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(__getRememberedSurfaceForTest(A)).toBe("quoll");
  });

  it("leaves a text tab in another group", async () => {
    openText(2);
    expect(isReturningToQuoll(A)).toBe(false);
    showText(2);
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
  });

  it("leaves both tabs when the file has unsaved changes", async () => {
    openText(1, { dirty: true });
    expect(isReturningToQuoll(A)).toBe(false);
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
  });

  it("leaves both tabs when the file becomes dirty meanwhile", async () => {
    openText();
    doc.isDirty = true;
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
  });

  it("does not close the text tab when the file becomes dirty during the reveal", async () => {
    next = showTab(1, {});
    const reveal = deps.revealQuoll;
    deps.revealQuoll = async (...args) => {
      await reveal(...args);
      doc.isDirty = true;
    };
    openText();
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 keep focus`]);
  });

  it("ignores a Quoll tab of another file", () => {
    __clearSurfaceMemoryForTest();
    groups.length = 0;
    const other = { path: "/b.md", toString: () => "file:///b.md" } as unknown as Uri;
    showTab(1, new TabInputCustom(other, QUOLL));
    openText();
    expect(isReturningToQuoll(A)).toBe(false);
    expect(__getRememberedSurfaceForTest(A)).toBe("text");
  });

  it("only closes the text tab when the user has already moved to another tab", async () => {
    openText();
    showText();
    const other = showTab(1, {});
    roundTrip();
    await flush();
    expect(calls).toEqual(["close text"]);
    expect(other.isActive).toBe(true);
  });

  it("stops when the text tab is gone before its editor showed", async () => {
    closeTab(openText(), quoll);
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(isReturningToQuoll(A)).toBe(false);
  });

  it("keeps the text tab when bringing Quoll forward fails, and works the next time", async () => {
    const reveal = deps.revealQuoll;
    deps.revealQuoll = async () => {
      throw new Error("no");
    };
    const other = showTab(1, {});
    next = other;
    const text = openText();
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([]);
    expect(groups[0]?.tabs).toContain(text);
    expect(err).toHaveBeenCalledTimes(1);
    closeTab(text, other);
    deps.revealQuoll = reveal;
    openText();
    await flush();
    expectOnlyQuoll();
  });

  it("logs a cancelled close and stops there", async () => {
    closes = false;
    const text = openText();
    const reveal = deps.revealQuoll;
    deps.revealQuoll = async (...args) => {
      text.isPreview = false;
      await reveal(...args);
    };
    showText();
    roundTrip();
    await flush();
    expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 keep focus`, "close text"]);
    expect(groups[0]?.tabs).toContain(text);
    expect(err).toHaveBeenCalledTimes(1);
  });

  describe("the return always ends", () => {
    it("closes a text tab opened in the background and leaves the view alone", async () => {
      // Several files dropped or opened together: all but one open like this.
      const other = showTab(1, {});
      openTextInBackground();
      roundTrip();
      await flush();
      expect(calls).toEqual(["close text"]);
      expect(other.isActive).toBe(true);
      expect(isReturningToQuoll(A)).toBe(false);
    });

    it.each([
      ["before the round trip", false],
      ["while it waits for the text editor", true],
    ])("closes a text tab the user left %s, though it never showed", async (_label, waiting) => {
      openText(1, { pinned: true });
      if (waiting) {
        roundTrip();
        await flush();
        expect(calls).toEqual([]);
      }
      const other = showTab(1, {});
      fireTabs({ opened: [other] });
      roundTrip();
      await flush();
      expect(calls).toEqual(["close text"]);
      expect(other.isActive).toBe(true);
      expect(isReturningToQuoll(A)).toBe(false);
    });
  });

  describe("a text open by Quoll itself (the switch, the mention reveal) ends the return", () => {
    it("before it opens anything, so the caret handoff treats it as any other", async () => {
      const text = openText();
      roundTrip();
      await flush();
      expect(isReturningToQuoll(A)).toBe(true);
      let marked: boolean | undefined;
      await openOwnText(A, async () => {
        marked = isReturningToQuoll(A);
        showText();
        await flush();
      });
      await flush();
      expect(marked).toBe(false);
      expect(calls).toEqual([]);
      expect(groups[0]?.tabs).toEqual([quoll, text]);
    });

    it("on a tab that is still in the background", async () => {
      const text = openTextInBackground();
      await openOwnText(A, async () => {
        activate(text);
        fireTabs({});
        showText();
      });
      roundTrip();
      await flush();
      expect(calls).toEqual([]);
      expect(text.isActive).toBe(true);
    });

    it("during the reveal: the text tab is not closed", async () => {
      const text = openText();
      const reveal = deps.revealQuoll;
      deps.revealQuoll = async (...args) => {
        await reveal(...args);
        await openOwnText(A, async () => activate(text));
      };
      showText();
      roundTrip();
      await flush();
      expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 keep focus`]);
      expect(groups[0]?.tabs).toEqual([quoll, text]);
    });

    it("only for that file, and only the return that was running", async () => {
      openText();
      await openOwnText("file:///b.md", async () => {});
      expect(isReturningToQuoll(A)).toBe(true);
      await openOwnText(A, async () => {});
      roundTrip();
      await flush();
      expect(calls).toEqual([]);
      const text = groups[0]?.tabs.find((t) => t.input instanceof TabInputText);
      closeTab(text as FakeTab, quoll);
      openText();
      showText();
      await flush();
      expectOnlyQuoll();
    });
  });

  describe("focus", () => {
    // `vscode.openWith` activates its group even with `preserveFocus`, so there is
    // no reveal. Quoll was in front before the open, so the close leads back to it.
    it("stays in another editor group the user has moved to", async () => {
      showTab(2, {});
      openText(1, { pinned: true });
      showText();
      activateGroup(2);
      roundTrip();
      await flush();
      expect(calls).toEqual(["close text"]);
      expectOnlyQuoll();
    });

    // The close would show another file, or might: the requested one stays visible.
    it.each([
      [
        "another tab was in front of Quoll",
        () => {
          next = showTab(1, {});
        },
      ],
      [
        "a preview tab in front of Quoll was replaced",
        () => {
          // VS Code reports the replaced tab as closed first, with no tab active.
          const preview = addTab(1, {});
          activate(preview);
          closeTab(preview);
        },
      ],
      [
        "VS Code goes to the neighbour tab after a close",
        () => {
          closeGoesToLastTab = false;
        },
      ],
    ])("leaves the text tab in an inactive group when %s", async (_label, arrange) => {
      arrange();
      showTab(2, {});
      activateGroup(2);
      const text = openText(1, { pinned: true });
      showText();
      roundTrip();
      await flush();
      expect(calls).toEqual([]);
      expect(groups[0]?.tabs).toContain(text);
      expect(text.isActive).toBe(true);
      expect(isReturningToQuoll(A)).toBe(false);
    });

    it.each([
      ["another group", () => activateGroup(2)],
      [
        "another group that shows the same file in Quoll",
        () => {
          showTab(2, new TabInputCustom(uri, QUOLL));
          activateGroup(2);
        },
      ],
      ["another tab", () => void showTab(1, {})],
      // Cancelled while the Quoll tab is still in front: the text opens later.
      ["the text editor with the switch", () => openOwnText(A, async () => {})],
    ])(
      "is not taken after a double click when the user moved to %s meanwhile",
      async (_l, move) => {
        showTab(2, {});
        const text = openText();
        const reveal = deps.revealQuoll;
        deps.revealQuoll = async (...args) => {
          text.isPreview = false;
          await reveal(...args);
        };
        const close = deps.closeTextTab;
        deps.closeTextTab = async (tab) => {
          const closed = await close(tab);
          await move();
          return closed;
        };
        showText();
        roundTrip();
        await flush();
        expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 keep focus`, "close text"]);
      }
    );

    it("stays where it is when previews are off: a single click opens a pinned tab too", async () => {
      previewsEnabled = false;
      openText(1, { pinned: true });
      showText();
      roundTrip();
      await flush();
      expect(calls).toEqual([`reveal ${A} ${QUOLL} @1 keep focus`, "close text"]);
      expectOnlyQuoll();
    });
  });
});

describe("isRequestedSelection", () => {
  const COMMAND = 3 as never;
  it.each([
    // VS Code restores the last position without a kind and applies a requested
    // one as a command.
    ["1.151.1", undefined, false],
    ["1.97.0", undefined, false],
    ["1.151.1", COMMAND, true],
    // Older hosts give neither a kind, so a position is never dropped there.
    ["1.96.4", undefined, true],
    ["1.94.0", undefined, true],
    ["1.94.0", COMMAND, true],
    ["2.0.0", undefined, false],
  ])("on %s, kind %s → %s", (host, kind, expected) => {
    expect(isRequestedSelection(kind, host)).toBe(expected);
  });
});
