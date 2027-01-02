// Reopening the tabs that lost their extension host. After Restart Extensions, or a
// crash of the host, Quoll's pages stay on screen, but VS Code never connects them to
// the next host. That host finds them in a record the last one kept, and replaces
// each such dead tab as soon as closing it cannot cost anything.
//
// Terms:
//   - Dead page: a page of an earlier host of this window, from the record.
//   - Dead tab: a Quoll tab that shows one; see `isDead`. The Tabs API does not say
//     which page a tab shows, so split copies of a file look the same.
//   - Bridge: the file as text in the same group while its Quoll tab is replaced.
//     It keeps the tab's position, and the group itself.

import {
  type Disposable,
  env,
  l10n,
  type Memento,
  type Tab,
  type TabGroup,
  TabInputCustom,
  TabInputText,
  Uri,
  type WebviewPanel,
  window,
  workspace,
} from "vscode";
import { DEFAULT_TEXT_EDITOR_VIEW_TYPE, openWithOptions } from "./open-with.js";
import { openOwnText } from "./own-text-opens.js";

const RECORD_KEY = "quoll.panels";
const PAGE_START_TIMEOUT_MS = 5000;

/** A page as the record holds it. */
interface PageRecord {
  /** The file, as `Uri.toString()`. */
  readonly uri: string;
  /** Whether the page can keep text that no host confirms (kept-text.ts). */
  readonly canStore: boolean;
}

/** A page of this host. */
interface LivePage {
  readonly uri: string;
  readonly panel: Pick<WebviewPanel, "active" | "viewColumn" | "onDidChangeViewState">;
  /** Undefined until the page has started and said so. Also false once it has had its
   *  time to start: nothing waits for it then, but it may still start. */
  canStore: boolean | undefined;
  /** Its HTML could not be built: the tab stays blank. */
  hasFailed: boolean;
}

/** The page that a replacement opens. */
interface NewPage {
  mayTakeFocus: boolean;
  /** Whether it starts in time. */
  started: Promise<boolean>;
}

/** What the panel of a page reports here. */
export interface OpenedPage {
  /** This page replaces a dead one that may have had the keyboard focus. */
  readonly takeFocus: boolean;
  setCanStore(canStore: boolean): void;
  /** Its HTML could not be built. */
  failed(): void;
  /** The panel is gone. Not to be called before: its tab would look dead. */
  closed(): void;
}

export interface DeadTabs {
  /** VS Code asks for a page: it gets one of this host. */
  pageOpened(uri: Uri, panel: LivePage["panel"]): OpenedPage;
  /** Whether a Quoll tab is no place to edit its file: dead, or blank because its
   *  page could not be built. */
  hasNoEditor(tab: Tab): boolean;
  /** Whether a text editor of the file may be a bridge, which nobody asked for. */
  isReplacing(uri: Uri): boolean;
  /** Start replacing. Call it once the custom editor provider is registered. */
  watch(): Disposable;
}

/** The pages that the last host of this window left. In another session, so after
 *  Reload Window too, VS Code restores the tabs itself and none is dead. */
function deadPagesIn(record: unknown): PageRecord[] {
  const { session, pages } = (record ?? {}) as { session?: unknown; pages?: unknown };
  if (session !== env.sessionId || !Array.isArray(pages)) {
    return [];
  }
  return pages
    .filter((page) => typeof page?.uri === "string")
    .map(({ uri, canStore }) => ({ uri, canStore: canStore === true }));
}

/** For files whose dead pages ended without being replaced. */
function endedMessage(uris: readonly string[]): string {
  const names = uris.map((uri) => workspace.asRelativePath(Uri.parse(uri)));
  // The list goes into a translated sentence when there is a translation, and into
  // the English one otherwise, whatever the display language.
  const list = new Intl.ListFormat(l10n.bundle ? env.language : "en-GB").format(names);
  return uris.length === 1
    ? l10n.t(
        "Text typed in {0} after Quoll restarted may not be in the file. If Quoll kept a copy, it tries to open it in an untitled tab. If none appears, open a Markdown file in Quoll in this workspace.",
        list
      )
    : l10n.t(
        "Text typed in {0} after Quoll restarted may not be in the files. If Quoll kept a copy, it tries to open it in an untitled tab. If none appears, open a Markdown file in Quoll in this workspace.",
        list
      );
}

const textFile = ({ input }: Tab): string | undefined =>
  input instanceof TabInputText ? input.uri.toString() : undefined;

const groupAt = (column: TabGroup["viewColumn"]): TabGroup | undefined =>
  window.tabGroups.all.find((group) => group.viewColumn === column);

const activeColumn = (): TabGroup["viewColumn"] => window.tabGroups.activeTabGroup.viewColumn;

/** Make the group at `column` the active one without moving the focus: open again
 *  what is already open there. Settings, a terminal and a diff offer no way back.
 *  Never throws: it must not hide the error of a step before it. */
async function giveBackActiveGroup(column: TabGroup["viewColumn"]): Promise<void> {
  const tab = groupAt(column)?.activeTab;
  const input = tab?.input;
  const options = { viewColumn: column, preserveFocus: true, preview: tab?.isPreview };
  try {
    if (input instanceof TabInputText) {
      await openWithOptions(input.uri, DEFAULT_TEXT_EDITOR_VIEW_TYPE, options);
    } else if (input instanceof TabInputCustom) {
      await openWithOptions(input.uri, input.viewType, options);
    }
  } catch (err) {
    console.error("[quoll] could not go back to the active group", err);
  }
}

export function createDeadTabs(
  quollViewType: string,
  state: Pick<Memento, "get" | "update">,
  showWarning: (message: string) => void
): DeadTabs {
  let dead: readonly PageRecord[] = deadPagesIn(state.get(RECORD_KEY));
  const live = new Set<LivePage>();
  /** Files from the event of a new Quoll tab until it has a page, or a Quoll tab of
   *  the file closes: VS Code opens the new tab first when it moves one. */
  const opening = new Set<string>();
  /** Files or folders that VS Code is renaming. It moves their tabs itself, but first
   *  reverts an unsaved document, which then looks as if its tab could be closed. If a
   *  renaming fails, no event tells: those tabs then stay as they are. */
  let renaming: readonly string[] = [];
  /** The file whose tab is being replaced, and its new page while VS Code opens that. */
  let replacing: string | undefined;
  let newPage: NewPage | undefined;

  const save = async (): Promise<void> => {
    const pages = [...dead, ...live].map(({ uri, canStore }) => ({
      uri,
      canStore: canStore === true,
    }));
    try {
      await state.update(RECORD_KEY, { session: env.sessionId, pages });
    } catch (err) {
      console.error("[quoll] could not record the open pages", err);
    }
  };

  const quollFile = ({ input }: Tab): string | undefined =>
    input instanceof TabInputCustom && input.viewType === quollViewType
      ? input.uri.toString()
      : undefined;
  const deadPagesOf = (uri: string): PageRecord[] => dead.filter((page) => page.uri === uri);

  /** Take `count` dead pages of a file off the record. Those that can store go
   *  first: a page that cannot must keep its tab from being replaced. */
  const drop = (uri: string, count: number): void => {
    const pages = deadPagesOf(uri).sort((a, b) => Number(b.canStore) - Number(a.canStore));
    const dropped = new Set(pages.slice(0, count));
    dead = dead.filter((page) => !dropped.has(page));
    void save();
  };

  /** The pages of this host that `tab` may show. */
  const livePagesOf = (tab: Tab): LivePage[] =>
    [...live].filter(
      ({ uri, panel }) =>
        uri === quollFile(tab) &&
        (panel.viewColumn === undefined || panel.viewColumn === tab.group.viewColumn)
    );

  const isDead = (tab: Tab): boolean => {
    const uri = quollFile(tab);
    return (
      uri !== undefined &&
      deadPagesOf(uri).length > 0 &&
      !opening.has(uri) &&
      livePagesOf(tab).length === 0
    );
  };

  const isBlank = (tab: Tab): boolean => livePagesOf(tab).some((page) => page.hasFailed);

  /** Replace the dead `tab` of `uri`, unless that could cost text. A step that fails
   *  leaves what is open: the file keeps a tab, and the next trigger tries again. */
  async function replace(tab: Tab, uri: Uri): Promise<void> {
    const key = uri.toString();
    const column = tab.group.viewColumn;
    const { isPreview } = tab;
    const document = await workspace.openTextDocument(uri);
    // Closing would ask to save, or would get in the way of a renaming.
    const mustStay = (): boolean =>
      document.isDirty || renaming.some((old) => key === old || key.startsWith(`${old}/`));
    // The last condition: text that is only on the screen would end.
    if (mustStay() || deadPagesOf(key).some((page) => !page.canStore)) {
      return;
    }
    // Looked up again after every wait: tab objects do not survive a tab change.
    const tabHere = (matches: (tab: Tab) => boolean): Tab | undefined =>
      groupAt(column)?.tabs.find(matches);
    const textTab = (): Tab | undefined => tabHere((t) => textFile(t) === key);
    const hadTextTab = textTab() !== undefined;
    const closeBridge = async (): Promise<void> => {
      const bridge = hadTextTab ? undefined : textTab();
      if (bridge !== undefined && !document.isDirty) {
        await window.tabGroups.close(bridge, true);
      }
    };

    let noted = activeColumn();
    const page: NewPage = { mayTakeFocus: false, started: Promise.resolve(false) };
    const swap = async (): Promise<void> => {
      if (!hadTextTab) {
        await openWithOptions(uri, DEFAULT_TEXT_EDITOR_VIEW_TYPE, {
          viewColumn: column,
          preserveFocus: true,
          preview: false,
        });
      }
      const deadTab = tabHere((t) => quollFile(t) === key && isDead(t));
      if (deadTab === undefined || mustStay() || textTab() === undefined) {
        await closeBridge();
        return;
      }
      if (!(await window.tabGroups.close(deadTab, true))) {
        return;
      }
      // The bridge made this group the active one, so another one is the user's.
      if (activeColumn() !== column) {
        noted = activeColumn();
      }
      page.mayTakeFocus = noted === column;
      newPage = page;
      try {
        await openWithOptions(uri, quollViewType, {
          viewColumn: column,
          preserveFocus: true,
          preview: isPreview,
        });
      } finally {
        newPage = undefined;
      }
      if (tabHere((t) => quollFile(t) === key && !isBlank(t)) !== undefined) {
        await closeBridge();
      }
    };
    replacing = key;
    try {
      await openOwnText(key, swap);
    } finally {
      // Opening a tab makes its group the active one, even with `preserveFocus`.
      if (noted !== column && activeColumn() === column) {
        await giveBackActiveGroup(noted);
      }
      replacing = undefined;
    }
    // A page that never starts brings no text, so `reportEnded` must hear of the old one.
    if (await page.started) {
      drop(key, 1);
    }
  }

  /** Dead pages without a dead tab: they ended, but not by a replacement. Say so,
   *  unless a page is here that brings all the text they can have left. */
  function reportEnded(): void {
    const tabs = window.tabGroups.all.flatMap((group) => group.tabs);
    const isStarting = (uri: string | undefined): boolean =>
      uri !== undefined &&
      (opening.has(uri) || [...live].some((p) => p.uri === uri && p.canStore === undefined));
    // Such a page may be the one that brings the text.
    if (
      window.tabGroups.all.some(({ activeTab }) => activeTab && isStarting(quollFile(activeTab)))
    ) {
      return;
    }
    const canDeliver = [...live].some((page) => page.canStore);
    const ended: string[] = [];
    for (const uri of new Set(dead.map((page) => page.uri))) {
      // It could be on top of any copy, so what is left cannot be counted.
      if ([...live].some((page) => page.uri === uri && page.panel.viewColumn === undefined)) {
        continue;
      }
      const pages = deadPagesOf(uri);
      const left = tabs.filter((tab) => quollFile(tab) === uri && isDead(tab)).length;
      if (isStarting(uri) || pages.length <= left) {
        continue;
      }
      drop(uri, pages.length - left);
      if (!canDeliver || pages.some((page) => !page.canStore)) {
        ended.push(uri);
      }
    }
    if (ended.length > 0) {
      showWarning(endedMessage(ended));
    }
  }

  let running = false;
  let again = false;
  /** Look at the tab in front of each group. One look at a time; a trigger that
   *  comes meanwhile causes one more. */
  async function check(): Promise<void> {
    again = true;
    if (running) {
      return;
    }
    running = true;
    try {
      while (again && dead.length > 0) {
        again = false;
        for (const column of window.tabGroups.all.map((group) => group.viewColumn)) {
          const tab = groupAt(column)?.activeTab;
          if (tab?.input instanceof TabInputCustom && isDead(tab)) {
            try {
              await replace(tab, tab.input.uri);
            } catch (err) {
              console.error("[quoll] could not reopen a tab", { uri: quollFile(tab), err });
            }
          }
        }
        reportEnded();
      }
    } finally {
      running = false;
    }
  }

  return {
    hasNoEditor: (tab) => isDead(tab) || isBlank(tab),
    isReplacing: (uri) => replacing === uri.toString(),
    pageOpened(uri, panel) {
      const key = uri.toString();
      const page: LivePage = { uri: key, panel, canStore: undefined, hasFailed: false };
      let settleStart = (_started: boolean): void => {};
      const started = new Promise<boolean>((resolve) => {
        settleStart = resolve;
      });
      const update = (canStore: boolean, hasStarted: boolean): void => {
        clearTimeout(timer);
        page.canStore = canStore;
        settleStart(hasStarted);
        void save();
        void check();
      };
      const timer = setTimeout(update, PAGE_START_TIMEOUT_MS, false, false);
      const replacement = replacing === key ? newPage : undefined;
      if (replacement !== undefined) {
        replacement.started = started;
      }
      opening.delete(key);
      live.add(page);
      // Its group may be known only now.
      panel.onDidChangeViewState(() => void check());
      void save();
      void check();
      return {
        takeFocus: replacement?.mayTakeFocus === true && panel.active,
        setCanStore: (canStore) => update(canStore, true),
        failed() {
          page.hasFailed = true;
        },
        closed() {
          clearTimeout(timer);
          live.delete(page);
          settleStart(false);
          void save();
          // Until now it could have been on top of any copy.
          void check();
        },
      };
    },
    watch() {
      const subscriptions = [
        window.tabGroups.onDidChangeTabs(({ opened, closed }) => {
          for (const uri of opened.map(quollFile)) {
            if (uri !== undefined) {
              opening.add(uri);
            }
          }
          for (const uri of closed.map(quollFile)) {
            if (uri !== undefined) {
              opening.delete(uri);
            }
          }
          void check();
        }),
        workspace.onWillRenameFiles(({ files }) => {
          renaming = files.map(({ oldUri }) => oldUri.toString());
        }),
        workspace.onDidRenameFiles(() => {
          renaming = [];
          void check();
        }),
        // A save's tab event can come while the document still reads as changed.
        workspace.onDidChangeTextDocument(({ document }) => {
          if (!document.isDirty) {
            void check();
          }
        }),
      ];
      void check();
      return {
        dispose() {
          for (const subscription of subscriptions) {
            subscription.dispose();
          }
        },
      };
    },
  };
}
