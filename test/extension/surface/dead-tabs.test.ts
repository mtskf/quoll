import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Tab, Uri } from "vscode";
import { TabInputCustom, TabInputText } from "vscode";
import {
  createDeadTabs,
  type DeadTabs,
  type OpenedPage,
} from "../../../src/extension/surface/dead-tabs.js";
import { isOwnTextOpen } from "../../../src/extension/surface/own-text-opens.js";
import {
  commands,
  env,
  fireRename,
  fireTabChange,
  fireTextDocumentChange,
  l10n,
  resetStubTabListeners,
  window,
  workspace,
} from "../vscode-stub.js";

// Drives the real module with a small model of VS Code's groups and tabs. The order
// of the events is the one logged from VS Code 1.94.0 and 1.151.1: a tab event, then
// the page is asked for, then the command settles.

const QUOLL = "quoll.editMarkdown";
const uriOf = (file: string) =>
  ({ scheme: "file", path: `/${file}`, toString: () => `file:///${file}` }) as unknown as Uri;

interface FakeTab {
  input: unknown;
  isActive: boolean;
  isPreview: boolean;
  group: FakeGroup;
}
interface FakeGroup {
  viewColumn: number;
  tabs: FakeTab[];
  readonly activeTab: FakeTab | undefined;
}
interface FakePage extends OpenedPage {
  file: string;
  panel: { active: boolean; viewColumn: number | undefined };
  /** VS Code reports a change of the panel's group or state. */
  viewStateChanged: () => void;
}

const groups = window.tabGroups.all as unknown as FakeGroup[];
const quoll = (file: string) => new TabInputCustom(uriOf(file), QUOLL);
const text = (file: string) => new TabInputText(uriOf(file));

const activeColumn = () => (window.tabGroups.activeTabGroup as unknown as FakeGroup).viewColumn;

/** "1![*a.md:Q b.md:T]": group 1 is active, a.md in Quoll is its front tab. */
const layout = (): string =>
  groups
    .map(({ viewColumn, tabs }) => {
      const active = activeColumn() === viewColumn ? "!" : "";
      const names = tabs.map(({ input, isActive, isPreview }) => {
        const kind =
          input instanceof TabInputCustom ? "Q" : input instanceof TabInputText ? "T" : "?";
        const file = (input as { uri?: Uri }).uri?.path.slice(1) ?? "";
        return `${isActive ? "*" : ""}${file}:${kind}${isPreview ? "~" : ""}`;
      });
      return `${viewColumn}${active}[${names.join(" ")}]`;
    })
    .join(" ");

function focusGroup(viewColumn: number): void {
  window.tabGroups.activeTabGroup = {
    viewColumn,
    get activeTab() {
      return groupAt(viewColumn).activeTab;
    },
  } as unknown as typeof window.tabGroups.activeTabGroup;
}

function groupAt(viewColumn: number): FakeGroup {
  let group = groups.find((g) => g.viewColumn === viewColumn);
  if (group === undefined) {
    group = {
      viewColumn,
      tabs: [],
      get activeTab() {
        return this.tabs.find((t) => t.isActive);
      },
    };
    groups.push(group);
  }
  return group;
}

function show(tab: FakeTab): void {
  for (const other of tab.group.tabs) {
    other.isActive = other === tab;
  }
}

/** A tab that is simply there, without an event. */
function put(viewColumn: number, input: unknown, { front = true, preview = false } = {}): FakeTab {
  const group = groupAt(viewColumn);
  const tab = { input, isActive: false, isPreview: preview, group };
  group.tabs.push(tab);
  if (front || group.tabs.length === 1) {
    show(tab);
  }
  return tab;
}

const fireTabs = (e: { opened?: FakeTab[]; closed?: FakeTab[] }) =>
  fireTabChange({ opened: [], closed: [], changed: [], ...e });

function removeTab(tab: FakeTab): void {
  const { tabs } = tab.group;
  const at = tabs.indexOf(tab);
  tabs.splice(at, 1);
  const next = tabs[Math.max(0, at - 1)];
  if (tab.isActive && next !== undefined) {
    show(next);
  }
  fireTabs({ closed: [tab] });
}

describe("dead tabs", () => {
  let record: unknown;
  let updateFails: boolean;
  let dirty: Set<string>;
  let warnings: string[];
  let errors: MockInstance<typeof console.error>;
  let pages: FakePage[];
  let commandLog: string[];
  /** What a page says once it has started; null: it never starts. */
  let startsWith: boolean | null;
  /** Runs when a command starts: may throw, or act as the user. */
  let onCommand: (command: string) => void;
  /** False when the command settles without doing anything. */
  let works: (command: string) => boolean;
  let deadTabs: DeadTabs;
  let watching: { dispose(): void } | undefined;

  const state = {
    get: () => record,
    update: (_key: string, value: unknown) => {
      if (updateFails) {
        return Promise.reject(new Error("refused"));
      }
      record = structuredClone(value);
      return Promise.resolve();
    },
  };
  const recordOf = (
    files: Array<string | [file: string, canStore: boolean]>,
    session: unknown = env.sessionId
  ) => ({
    session,
    pages: files.map((entry) => {
      const [file, canStore] = typeof entry === "string" ? [entry, true] : entry;
      return { uri: `file:///${file}`, canStore };
    }),
  });
  const recorded = () =>
    (record as { pages: Array<{ uri: string; canStore: boolean }> }).pages.map(
      ({ uri, canStore }) => `${uri.slice(8)} ${canStore}`
    );

  function openPage(file: string, viewColumn: number, starts = startsWith): FakePage {
    let viewStateChanged = (): void => {};
    const panel = {
      active: activeColumn() === viewColumn,
      viewColumn: viewColumn as number | undefined,
      onDidChangeViewState: (cb: () => void) => {
        viewStateChanged = cb;
        return { dispose() {} };
      },
    };
    const opened = deadTabs.pageOpened(uriOf(file), panel as never);
    const page = { file, panel, viewStateChanged: () => viewStateChanged(), ...opened };
    pages.push(page);
    if (starts !== null) {
      queueMicrotask(() => page.setCanStore(starts));
    }
    return page;
  }

  /** The next host comes up and finds `found` in the record. */
  function startHost(found: unknown = record): void {
    record = found;
    deadTabs = createDeadTabs(QUOLL, state as never, (message) => warnings.push(message));
    watching = deadTabs.watch();
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    resetStubTabListeners();
    groups.length = 0;
    focusGroup(1);
    record = undefined;
    updateFails = false;
    dirty = new Set();
    warnings = [];
    pages = [];
    commandLog = [];
    startsWith = true;
    onCommand = () => {};
    works = () => true;
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(workspace, "asRelativePath").mockImplementation((uri) =>
      (uri as { path: string }).path.replace(/^\//, "")
    );
    vi.spyOn(workspace, "openTextDocument").mockImplementation(async (uri) => ({
      get isDirty() {
        return dirty.has((uri as Uri).path.slice(1));
      },
    }));
    vi.spyOn(commands, "executeCommand").mockImplementation(async (name, uri, viewType, o) => {
      const file = (uri as Uri).path.slice(1);
      const { viewColumn, preserveFocus, preview } = o as {
        viewColumn: number;
        preserveFocus: boolean;
        preview: boolean;
      };
      const input =
        viewType === "default" ? text(file) : new TabInputCustom(uriOf(file), viewType as string);
      const kind = viewType === "default" ? "text" : "Quoll";
      const command = `open ${file} as ${kind} @${viewColumn}${preview ? " preview" : ""}`;
      expect([name, preserveFocus]).toEqual(["vscode.openWith", true]);
      commandLog.push(command);
      onCommand(command);
      await Promise.resolve();
      if (!works(command)) {
        return undefined;
      }
      const group = groupAt(viewColumn);
      const there = group.tabs.find(
        (t) =>
          t.input?.constructor === input.constructor &&
          (t.input as { uri: Uri }).uri.toString() === uri?.toString()
      );
      focusGroup(viewColumn);
      if (there) {
        show(there);
        return undefined;
      }
      const tab = put(viewColumn, input, { preview });
      fireTabs({ opened: [tab] });
      if (viewType === QUOLL) {
        openPage(file, viewColumn);
      }
      return undefined;
    });
    vi.spyOn(window.tabGroups, "close").mockImplementation(async (closing) => {
      const tab = closing as FakeTab;
      const { uri } = tab.input as { uri: Uri };
      const kind = tab.input instanceof TabInputCustom ? "Quoll" : "text";
      const command = `close ${uri.path.slice(1)} as ${kind} @${tab.group.viewColumn}`;
      commandLog.push(command);
      onCommand(command);
      await Promise.resolve();
      if (!works(command)) {
        return false;
      }
      removeTab(tab);
      return true;
    });
  });

  afterEach(() => {
    watching?.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const REPLACED = [
    "open a.md as text @1",
    "close a.md as Quoll @1",
    "open a.md as Quoll @1",
    "close a.md as text @1",
  ];

  describe("which tabs are dead", () => {
    it("replaces the tab of a recorded page through a text tab in its place", async () => {
      put(1, text("z.txt"));
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      await settle();
      expect(commandLog).toEqual(REPLACED);
      expect(layout()).toBe("1![z.txt:T *a.md:Q]");
      expect(recorded()).toEqual(["a.md true"]);
      expect(warnings).toEqual([]);
      expect(errors).not.toHaveBeenCalled();
    });

    it.each([
      ["no record", undefined],
      ["a record of another session", recordOf(["a.md"], "before")],
      ["a record without pages", { session: env.sessionId }],
      ["a record that is no object", "junk"],
      ["entries of the wrong shape", { session: env.sessionId, pages: [null, 1, {}, { uri: 2 }] }],
      ["a record of another file", recordOf(["b.md"])],
    ])("leaves tabs alone with %s", async (_label, found) => {
      const tab = put(1, quoll("a.md"));
      startHost(found);
      await settle();
      expect(deadTabs.hasNoEditor(tab as unknown as Tab)).toBe(false);
      expect(commandLog).toEqual([]);
    });

    it("takes an entry that does not say it can store for one that cannot", async () => {
      put(1, quoll("a.md"));
      startHost({ session: env.sessionId, pages: [{ uri: "file:///a.md", canStore: "yes" }] });
      await settle();
      expect(commandLog).toEqual([]);
    });

    it("leaves a tab alone that got a page of this host", async () => {
      const tab = put(1, quoll("a.md"), { front: false });
      startHost(recordOf(["a.md"]));
      dirty.add("a.md");
      openPage("a.md", 1);
      expect(deadTabs.hasNoEditor(tab as unknown as Tab)).toBe(false);
    });

    it("tells split copies apart by their group, and by none if a page's group is unknown", async () => {
      const left = put(1, quoll("a.md"));
      const right = put(2, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md", "a.md"]));
      await settle();
      const dead = () => [left, right].map((tab) => deadTabs.hasNoEditor(tab as unknown as Tab));
      expect(dead()).toEqual([true, true]);
      const { panel } = openPage("a.md", 1);
      expect(dead()).toEqual([false, true]);
      panel.viewColumn = undefined;
      expect(dead()).toEqual([false, false]);
    });

    it("keeps a dead copy on record while a page's group is unknown, and replaces it after", async () => {
      put(1, quoll("a.md"));
      put(2, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md", "a.md"]));
      const page = openPage("a.md", 1);
      await settle();
      page.panel.viewColumn = undefined;
      fireTabs({});
      await settle();
      dirty.clear();
      page.panel.viewColumn = 1;
      page.viewStateChanged();
      await settle();
      expect(commandLog).toContain("open a.md as Quoll @2");
      expect(recorded()).toEqual(["a.md true", "a.md true"]);
      expect(warnings).toEqual([]);
    });

    it("replaces a dead copy after the end of a page whose group was unknown", async () => {
      const shown = put(1, quoll("a.md"));
      put(2, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md", "a.md"]));
      const page = openPage("a.md", 1);
      await settle();
      dirty.clear();
      page.panel.viewColumn = undefined;
      // VS Code reports the closed tab first, then the end of its panel.
      removeTab(shown);
      await settle();
      expect(commandLog).toEqual([]);
      page.closed();
      await settle();
      expect(commandLog).toContain("open a.md as Quoll @2");
    });

    it("does not take a tab for dead that VS Code is still opening", async () => {
      put(1, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md"]));
      const copy = put(2, quoll("a.md"));
      fireTabs({ opened: [copy] });
      expect(deadTabs.hasNoEditor(copy as unknown as Tab)).toBe(false);
      removeTab(copy);
      expect(deadTabs.hasNoEditor(groupAt(1).tabs[0] as unknown as Tab)).toBe(true);
    });

    it("replaces a hidden dead tab once it is shown", async () => {
      const a = put(1, quoll("a.md"));
      put(1, text("z.txt"));
      startHost(recordOf(["a.md"]));
      await settle();
      expect(commandLog).toEqual([]);
      show(a);
      fireTabs({});
      await settle();
      expect(commandLog).toEqual(REPLACED);
    });

    it("replaces every copy, each in its group", async () => {
      put(1, quoll("a.md"));
      put(2, quoll("a.md"), { preview: true });
      startHost(recordOf(["a.md", "a.md"]));
      await settle();
      expect(layout()).toBe("1![*a.md:Q] 2[*a.md:Q~]");
      expect(pages).toHaveLength(2);
      expect(recorded()).toEqual(["a.md true", "a.md true"]);
      expect(warnings).toEqual([]);
    });
  });

  describe("the record", () => {
    it("holds dead and living pages, so that a second restart works", async () => {
      put(1, quoll("a.md"));
      put(1, quoll("b.md"));
      startHost(recordOf(["a.md", "b.md"]));
      await settle();
      expect(recorded()).toEqual(["a.md true", "b.md true"]);
      watching?.dispose();
      commandLog = [];
      startHost();
      await settle();
      expect(commandLog).toContain("open b.md as Quoll @1");
      expect(layout()).toBe("1![a.md:Q *b.md:Q]");
    });

    it("adds a page as one that cannot store, follows it, and drops it at the end", () => {
      startHost();
      const page = openPage("a.md", 1, null);
      expect(recorded()).toEqual(["a.md false"]);
      page.setCanStore(true);
      expect(recorded()).toEqual(["a.md true"]);
      page.setCanStore(false);
      expect(recorded()).toEqual(["a.md false"]);
      page.closed();
      expect(recorded()).toEqual([]);
    });

    it("a failed write is logged, and nothing else fails", async () => {
      put(1, quoll("a.md"));
      updateFails = true;
      startHost(recordOf(["a.md"]));
      await settle();
      expect(layout()).toBe("1![*a.md:Q]");
      expect(errors).toHaveBeenCalled();
    });
  });

  describe("a tab that must stay", () => {
    it("waits while the document has changes, and goes on when it has none", async () => {
      put(1, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md"]));
      // The tab event of a save can come while the document still reads as changed.
      fireTabs({});
      await settle();
      fireTextDocumentChange({ isDirty: true });
      await settle();
      expect(commandLog).toEqual([]);
      dirty.clear();
      fireTextDocumentChange({ isDirty: false });
      await settle();
      expect(commandLog).toEqual(REPLACED);
    });

    // VS Code reverts the old document first: for a moment it reads as unchanged.
    it.each([
      ["file", "a.md", "a.md"],
      ["folder", "notes", "notes/a.md"],
    ])("is left alone while VS Code renames its %s", async (_label, renamed, file) => {
      put(1, quoll(file));
      put(2, text("z.txt"));
      dirty.add(file);
      startHost(recordOf([file]));
      await settle();
      fireRename("will", uriOf(renamed));
      dirty.clear();
      fireTextDocumentChange({ isDirty: false });
      await settle();
      expect(commandLog).toEqual([]);
      fireRename("did", uriOf(renamed));
      await settle();
      expect(commandLog).toContain(`open ${file} as Quoll @1`);
    });

    it("does not wait for the renaming of another file", async () => {
      put(1, quoll("a.md"));
      dirty.add("a.md");
      startHost(recordOf(["a.md"]));
      await settle();
      fireRename("will", uriOf("a.md.txt"), uriOf("a"));
      dirty.clear();
      fireTextDocumentChange({ isDirty: false });
      await settle();
      expect(commandLog).toEqual(REPLACED);
    });

    it("is not closed when a renaming starts while the bridge opens", async () => {
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      onCommand = (command) => {
        if (command === "open a.md as text @1") {
          fireRename("will", uriOf("a.md"));
        }
      };
      await settle();
      expect(commandLog).not.toContain("close a.md as Quoll @1");
    });

    it("stays when its page, or a copy of it, cannot store", async () => {
      put(1, quoll("a.md"));
      put(2, quoll("a.md"));
      startHost(
        recordOf([
          ["a.md", true],
          ["a.md", false],
        ])
      );
      await settle();
      expect(commandLog).toEqual([]);
      expect(warnings).toEqual([]);
    });

    it.each([
      [
        "has changes by the time the bridge is there",
        () => dirty.add("a.md"),
        "1![a.md:Q *a.md:T]",
      ],
      ["was closed meanwhile", () => removeTab(groupAt(1).tabs[0] as FakeTab), "1![]"],
    ])("nothing is closed but the bridge when the tab %s", async (_label, happen, end) => {
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      onCommand = (command) => {
        if (command === "open a.md as text @1") {
          happen();
        }
      };
      await settle();
      expect(commandLog).not.toContain("close a.md as Quoll @1");
      expect(commandLog).not.toContain("open a.md as Quoll @1");
      // A changed document would ask to save, so its bridge stays too.
      expect(layout()).toBe(end);
    });
  });

  it("does not close a tab that got a page of this host meanwhile", async () => {
    put(1, quoll("a.md"));
    startHost(recordOf(["a.md"]));
    onCommand = (command) => {
      if (command === "open a.md as text @1") {
        openPage("a.md", 1);
      }
    };
    await settle();
    expect(commandLog).toEqual(["open a.md as text @1", "close a.md as text @1"]);
    expect(layout()).toBe("1![*a.md:Q]");
  });

  describe("a step that fails leaves a tab", () => {
    const failAt = (step: string) => {
      put(1, quoll("a.md"));
      onCommand = (command) => {
        if (command === step) {
          throw new Error("refused");
        }
      };
      startHost(recordOf(["a.md"]));
      return settle();
    };

    it("the bridge does not open: the dead tab stays, and the next trigger tries again", async () => {
      await failAt("open a.md as text @1");
      expect(layout()).toBe("1![*a.md:Q]");
      expect(commandLog).toHaveLength(1);
      onCommand = () => {};
      fireTabs({});
      await settle();
      expect(commandLog.slice(1)).toEqual(REPLACED);
    });

    it("the bridge opens without a tab: the dead tab stays", async () => {
      put(1, quoll("a.md"));
      works = (command) => command !== "open a.md as text @1";
      startHost(recordOf(["a.md"]));
      await settle();
      expect(layout()).toBe("1![*a.md:Q]");
      expect(commandLog).toEqual(["open a.md as text @1"]);
    });

    it.each(["throws", "is cancelled"])("the close %s: both tabs stay, tried once", async (how) => {
      if (how === "throws") {
        await failAt("close a.md as Quoll @1");
      } else {
        put(1, quoll("a.md"));
        works = (command) => command !== "close a.md as Quoll @1";
        startHost(recordOf(["a.md"]));
        await settle();
      }
      expect(layout()).toBe("1![a.md:Q *a.md:T]");
      expect(commandLog).toEqual(REPLACED.slice(0, 2));
      expect(isOwnTextOpen("file:///a.md")).toBe(false);
    });

    it.each(["throws", "opens no tab"])(
      "Quoll %s: the text stays, and the message comes",
      async (how) => {
        if (how === "throws") {
          await failAt("open a.md as Quoll @1");
        } else {
          put(1, quoll("a.md"));
          works = (command) => command !== "open a.md as Quoll @1";
          startHost(recordOf(["a.md"]));
          await settle();
        }
        expect(layout()).toBe("1![*a.md:T]");
        expect(warnings).toHaveLength(1);
        expect(recorded()).toEqual([]);
      }
    );
  });

  describe("the bridge", () => {
    it("is not needed, nor closed, when the user has the file open as text there", async () => {
      put(1, text("a.md"), { front: false });
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      await settle();
      expect(commandLog).toEqual(["close a.md as Quoll @1", "open a.md as Quoll @1"]);
      expect(layout()).toBe("1![a.md:T *a.md:Q]");
    });

    it("stays open when the document got changes meanwhile", async () => {
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      onCommand = (command) => {
        if (command === "open a.md as Quoll @1") {
          dirty.add("a.md");
        }
      };
      await settle();
      expect(layout()).toBe("1![a.md:T *a.md:Q]");
    });

    it("is marked as Quoll's own from its opening until it is closed", async () => {
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      const marks: boolean[] = [];
      onCommand = () => marks.push(isOwnTextOpen("file:///a.md"));
      await settle();
      expect(marks).toEqual([true, true, true, true]);
      expect(isOwnTextOpen("file:///a.md")).toBe(false);
    });
  });

  it("one trigger after another during a pass causes one more pass, not two at a time", async () => {
    put(1, quoll("a.md"));
    startHost(recordOf(["a.md"]));
    onCommand = () => {
      fireTabs({});
      fireTextDocumentChange({ isDirty: false });
    };
    await settle();
    expect(commandLog).toEqual(REPLACED);
  });

  it("waits for the new page, but not for ever, before it replaces the next one", async () => {
    startsWith = null;
    put(1, quoll("a.md"));
    put(2, quoll("b.md"));
    startHost(recordOf(["a.md", "b.md"]));
    await vi.advanceTimersByTimeAsync(4999);
    expect(commandLog).toEqual(REPLACED);
    await vi.advanceTimersByTimeAsync(1);
    expect(commandLog).toContain("open b.md as Quoll @2");
    expect(warnings).toEqual([]);
  });

  describe("the active group and the focus", () => {
    const start = async () => {
      startHost(recordOf(["a.md"]));
      await settle();
    };

    it("the new page may take the focus when no other group was active", async () => {
      put(1, quoll("a.md"));
      await start();
      expect(pages.map((page) => page.takeFocus)).toEqual([true]);
    });

    it("a page that replaces nothing may not", () => {
      startHost(recordOf(["a.md"]));
      expect(openPage("b.md", 1).takeFocus).toBe(false);
    });

    it.each([
      ["a text tab", text("z.txt"), "open z.txt as text @1"],
      ["a Quoll tab", quoll("z.md"), "open z.md as Quoll @1"],
    ])("goes back to the group of %s", async (_label, input, wayBack) => {
      put(1, input);
      put(2, quoll("a.md"));
      await start();
      expect(commandLog.at(-1)).toBe(wayBack);
      expect(layout()).toContain("1![");
      expect(pages.map((page) => page.takeFocus)).toEqual([false]);
    });

    it("keeps the preview state of both tabs", async () => {
      put(1, text("z.txt"), { preview: true });
      put(2, quoll("a.md"), { preview: true });
      await start();
      expect(commandLog).toContain("open a.md as Quoll @2 preview");
      expect(commandLog.at(-1)).toBe("open z.txt as text @1 preview");
    });

    it("stays in our group when the other one shows settings: there is no way back", async () => {
      put(1, {});
      put(2, quoll("a.md"));
      await start();
      expect(layout()).toBe("1[*:?] 2![*a.md:Q]");
      expect(errors).not.toHaveBeenCalled();
    });

    it.each([
      ["the dead tab", "close a.md as Quoll @2"],
      ["Quoll", "open a.md as Quoll @2"],
    ])("goes back when a step fails: %s", async (_label, step) => {
      put(1, text("z.txt"));
      put(2, quoll("a.md"));
      onCommand = (command) => {
        if (command === step) {
          throw new Error("refused");
        }
      };
      await start();
      expect(commandLog.at(-1)).toBe("open z.txt as text @1");
      expect(layout()).toContain("1![");
    });

    it("a way back that fails does not hide the step that failed", async () => {
      put(1, text("z.txt"));
      put(2, quoll("a.md"));
      onCommand = (command) => {
        if (command === "open a.md as Quoll @2") {
          throw new Error("no Quoll");
        }
        if (command === "open z.txt as text @1") {
          throw new Error("no way back");
        }
      };
      await start();
      const logged = JSON.stringify(errors.mock.calls, (_key, value) =>
        value instanceof Error ? value.message : value
      );
      expect(logged).toContain("no Quoll");
      expect(logged).toContain("no way back");
    });

    const userMoves = (step: string) => {
      onCommand = (command) => {
        if (command === step) {
          queueMicrotask(() => queueMicrotask(() => focusGroup(3)));
        }
      };
    };
    it("goes to the third group when the user moved there before Quoll opens", async () => {
      put(1, text("z.txt"));
      put(2, quoll("a.md"));
      put(3, text("y.txt"));
      userMoves("close a.md as Quoll @2");
      await start();
      expect(commandLog.at(-1)).toBe("open y.txt as text @3");
      expect(layout()).toContain("3![");
    });

    it("leaves the user in a group they moved to after Quoll opened", async () => {
      put(1, text("z.txt"));
      put(2, quoll("a.md"));
      put(3, text("y.txt"));
      userMoves("close a.md as text @2");
      await start();
      expect(commandLog.at(-1)).toBe("close a.md as text @2");
      expect(layout()).toContain("3![");
    });
  });

  describe("the message about pages that ended", () => {
    const MESSAGE =
      "Text typed in a.md after Quoll restarted may not be in the file. If Quoll kept a copy, it tries to open it in an untitled tab. If none appears, open a Markdown file in Quoll in this workspace.";
    /** Unsaved changes keep a.md from being replaced. */
    const startDirty = async (...found: Parameters<typeof recordOf>) => {
      dirty.add("a.md");
      startHost(recordOf(...found));
      await settle();
    };

    it("comes when the user closes a dead tab and no page is there to bring its text", async () => {
      const a = put(1, quoll("a.md"));
      await startDirty(["a.md"]);
      expect(warnings).toEqual([]);
      removeTab(a);
      await settle();
      expect(warnings).toEqual([MESSAGE]);
      expect(recorded()).toEqual([]);
      fireTabs({});
      await settle();
      expect(warnings).toHaveLength(1);
    });

    it("comes for a tab that was closed while no host ran, one message for all files", async () => {
      put(1, text("z.txt"));
      startHost(recordOf(["a.md", "notes/b.md", "c.md"]));
      await settle();
      expect(warnings).toEqual([
        MESSAGE.replace("a.md", "a.md, notes/b.md and c.md").replace("the file.", "the files."),
      ]);
    });

    it("lists the files the way the translated sentence needs", async () => {
      l10n.bundle = JSON.parse(
        readFileSync(new URL("../../../l10n/bundle.l10n.ja.json", import.meta.url), "utf8")
      );
      env.language = "ja";
      try {
        put(1, text("z.txt"));
        startHost(recordOf(["a.md", "c.md"]));
        await settle();
        expect(warnings).toEqual([expect.stringContaining("に a.md、c.md に入力された")]);
      } finally {
        l10n.bundle = undefined;
        env.language = "en";
      }
    });

    it("comes when the new page ends before it has started", async () => {
      startsWith = null;
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      await settle();
      expect(warnings).toEqual([]);
      pages[0]?.closed();
      removeTab(groupAt(1).tabs[0] as FakeTab);
      await settle();
      expect(warnings).toEqual([MESSAGE]);
      expect(recorded()).toEqual([]);
    });

    it("does not come after a replacement, even by a page that cannot store", async () => {
      startsWith = false;
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md"]));
      await settle();
      expect(warnings).toEqual([]);
      expect(recorded()).toEqual(["a.md false"]);
    });

    it("comes when the new page has not started in time, and that page can still start", async () => {
      startsWith = null;
      put(1, quoll("a.md"));
      startHost(recordOf(["a.md", "c.md"]));
      await vi.advanceTimersByTimeAsync(4999);
      expect(warnings).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const both = MESSAGE.replace("a.md", "a.md and c.md").replace("the file.", "the files.");
      expect(warnings).toEqual([both]);
      expect(recorded()).toEqual(["a.md false"]);
      pages[0]?.setCanStore(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recorded()).toEqual(["a.md true"]);
      expect(warnings).toHaveLength(1);
      expect(commandLog).toEqual(REPLACED);
    });

    it("waits no longer than that for a page in front that replaced nothing", async () => {
      const a = put(1, quoll("a.md"));
      await startDirty(["a.md"]);
      put(1, quoll("b.md"));
      openPage("b.md", 1, null);
      removeTab(a);
      await vi.advanceTimersByTimeAsync(4999);
      expect(warnings).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(warnings).toEqual([MESSAGE]);
    });

    it.each([
      ["can store: none, it brings the text", true, true, 0],
      ["cannot store itself", true, false, 1],
      ["can store, but the ended page could not", false, true, 1],
    ])("with a living page that %s", async (_label, endedCould, liveCan, count) => {
      const a = put(1, quoll("a.md"));
      put(1, quoll("b.md"));
      await startDirty([["a.md", endedCould]]);
      openPage("b.md", 1, liveCan);
      await settle();
      removeTab(a);
      await settle();
      expect(warnings).toHaveLength(count);
    });

    it("comes whichever of two copies is closed, if one could not store; the other stays", async () => {
      put(1, quoll("a.md"));
      const right = put(2, quoll("a.md"));
      put(3, quoll("b.md"));
      startHost(
        recordOf([
          ["a.md", true],
          ["a.md", false],
        ])
      );
      openPage("b.md", 3);
      await settle();
      removeTab(right);
      await settle();
      expect(warnings).toHaveLength(1);
      expect(recorded()).toEqual(["a.md false", "b.md true"]);
      expect(commandLog).toEqual([]);
      removeTab(groupAt(1).tabs[0] as FakeTab);
      await settle();
      expect(warnings).toHaveLength(2);
    });

    it("does not come for a tab moved to another group", async () => {
      const a = put(1, quoll("a.md"));
      put(1, text("z.txt"));
      await startDirty(["a.md"]);
      const moved = put(2, quoll("a.md"));
      fireTabs({ opened: [moved] });
      await settle();
      removeTab(a);
      await settle();
      expect(warnings).toEqual([]);
      expect(deadTabs.hasNoEditor(moved as unknown as Tab)).toBe(true);
    });

    it("does not come while VS Code opens the file again behind another tab", async () => {
      const a = put(1, quoll("a.md"));
      put(1, text("z.txt"));
      put(2, text("z.txt"));
      await startDirty(["a.md"]);
      fireTabs({ opened: [put(2, quoll("a.md"), { front: false })] });
      await settle();
      expect(warnings).toEqual([]);
      removeTab(a);
      await settle();
      expect(warnings).toEqual([]);
    });

    it("waits while the tab in front starts, whose page can bring the text", async () => {
      const a = put(1, quoll("a.md"));
      await startDirty(["a.md"]);
      fireTabs({ opened: [put(1, quoll("b.md"))] });
      removeTab(a);
      await settle();
      const page = openPage("b.md", 1, null);
      await settle();
      expect(warnings).toEqual([]);
      page.setCanStore(true);
      await settle();
      expect(warnings).toEqual([]);
      expect(recorded()).toEqual(["b.md true"]);
    });

    it("waits for a replacement under way, whose page can bring the text", async () => {
      put(1, quoll("a.md"));
      const b = put(2, quoll("b.md"));
      dirty.add("b.md");
      startHost(recordOf(["a.md", "b.md"]));
      onCommand = (command) => {
        if (command === "close a.md as Quoll @1") {
          removeTab(b);
        }
      };
      await settle();
      expect(warnings).toEqual([]);
      expect(recorded()).toEqual(["a.md true"]);
    });
  });
});
