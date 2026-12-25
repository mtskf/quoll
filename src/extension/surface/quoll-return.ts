// Returning to the Quoll tab a file already has. VS Code opens a `.md` in the
// text editor by default (Quoll's priority is "option") and does not see that a
// custom editor for it is already open, so opening the file again from the
// Explorer adds a text tab beside the Quoll tab. The surface-restore watcher
// hands such a tab to `returnToQuollTab`, which brings the Quoll tab forward and
// closes the text tab.
//
// A return never outlives the user's interest in the text tab: it ends when the
// tab is not (or no longer) in front, when either tab goes, and when Quoll itself
// opens the file as text (the switch, the mention reveal), which cancels it.
//
// The Tabs API does not say who opened a tab. What is told apart, and how:
//   - Text that Quoll opens itself: marked (own-text-opens.ts).
//   - Text in another group, or no Quoll tab in the group: read off the tab.
//   - Unsaved changes: read off the tab, and checked again before the close.
//   - Reopen Editor With → Text Editor: VS Code opens the text tab and closes
//     the Quoll tab in one step but sends two events. A round trip to the main
//     thread started at the first event returns after the second has arrived, so
//     a Quoll tab that is still open then is one VS Code is keeping.
//   - A requested line (search result, Go to Definition, a link): sent as a
//     selection event right after the text editor shows. `isRequestedSelection`
//     recognises it, and caret-handoff-wiring.ts carries it to the Quoll tab.
// Not told apart: an open from the Explorer and a deliberate Open With → Text
// Editor in the same group. Both return to Quoll; the switch (⌘⌥E) is the way
// to the text editor.

import {
  commands,
  type Tab,
  type TabGroup,
  TabInputCustom,
  TabInputText,
  type TextDocument,
  type TextEditorSelectionChangeKind,
  type Uri,
  version,
  window,
  workspace,
} from "vscode";
import { revealWith } from "./open-with.js";

/** The running return of each file, by `Uri.toString()`. */
const returning = new Map<string, AbortController>();

/** True while the text editor showing `uriKey` is about to give way to its Quoll
 *  tab. The caret handoff then leaves that editor alone: its position is a
 *  leftover of the last text session, not a place the user went to. */
export function isReturningToQuoll(uriKey: string): boolean {
  return returning.has(uriKey);
}

/** End the running return of `uriKey`, if any, without touching its tabs. The mark
 *  is gone at once, before the events of whatever the caller does next. */
export function cancelReturnToQuoll(uriKey: string): void {
  returning.get(uriKey)?.abort();
  returning.delete(uriKey);
}

/** Whether a selection event of an editor that is giving way to Quoll carries a
 *  position somebody asked for, as opposed to VS Code restoring the last one.
 *  A restored selection has no `kind`. Before 1.97 a requested one has none
 *  either, so there every position counts as requested: a leftover caret may
 *  then move Quoll's caret, but a requested line is never dropped. */
export function isRequestedSelection(
  kind: TextEditorSelectionChangeKind | undefined,
  hostVersion: string = version
): boolean {
  const [major = 0, minor = 0] = hostVersion.split(".").map(Number);
  return kind !== undefined || (major === 1 && minor < 97);
}

const isTextTab = (tab: Tab, uriKey: string): boolean =>
  tab.input instanceof TabInputText && tab.input.uri.toString() === uriKey;

const isQuollTab = (tab: Tab, uriKey: string, quollViewType: string): boolean =>
  tab.input instanceof TabInputCustom &&
  tab.input.viewType === quollViewType &&
  tab.input.uri.toString() === uriKey;

/** The live text tab of `uriKey` in the group at `column`, if a Quoll tab for
 *  the file is open in that same group. */
function textTabBesideQuoll(
  uriKey: string,
  column: TabGroup["viewColumn"],
  quollViewType: string
): Tab | undefined {
  const tabs = window.tabGroups.all.find((g) => g.viewColumn === column)?.tabs ?? [];
  return tabs.some((t) => isQuollTab(t, uriKey, quollViewType))
    ? tabs.find((t) => isTextTab(t, uriKey))
    : undefined;
}

/** True iff the just-opened text tab should give way to a Quoll tab: one is open
 *  in the same group and the file has no unsaved changes. */
export function shouldReturnToQuoll(textTab: Tab, uriKey: string, quollViewType: string): boolean {
  return (
    !textTab.isDirty &&
    textTabBesideQuoll(uriKey, textTab.group.viewColumn, quollViewType) !== undefined
  );
}

/** Settle once the text editor for `uriKey` shows in `column` (VS Code applies a
 *  requested line right then; leaving earlier would drop it), or once there is
 *  nothing to wait for: the text tab is not in front of its group, one of the two
 *  tabs is gone, or `signal` aborts. Driven by events only. */
function textEditorShown(
  uriKey: string,
  column: TabGroup["viewColumn"],
  quollViewType: string,
  signal: AbortSignal
): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      const shown = window.visibleTextEditors.some(
        (e) => e.viewColumn === column && e.document.uri.toString() === uriKey
      );
      const inFront = textTabBesideQuoll(uriKey, column, quollViewType)?.isActive === true;
      if (shown || !inFront || signal.aborted) {
        for (const sub of subs) {
          sub.dispose();
        }
        signal.removeEventListener("abort", check);
        resolve();
      }
    };
    const subs = [
      window.onDidChangeVisibleTextEditors(check),
      window.tabGroups.onDidChangeTabs(check),
    ];
    signal.addEventListener("abort", check);
    check();
  });
}

/** Injectable IO seam for `returnToQuollTab`, like `RestoreDeps`. */
export interface ReturnDeps {
  /** Settles after every event VS Code had already sent has arrived. */
  mainThreadRoundTrip: () => Thenable<unknown>;
  openDoc: (uri: Uri) => Thenable<TextDocument>;
  revealQuoll: (
    uri: Uri,
    quollViewType: string,
    column: TabGroup["viewColumn"],
    preserveFocus: boolean
  ) => Thenable<unknown>;
  /** False when the close was cancelled. */
  closeTextTab: (textTab: Tab) => Thenable<boolean>;
  /** Whether a single click opens a preview tab (`workbench.editor.enablePreview`). */
  previewsEnabled: () => boolean;
  /** Whether closing the tab in front shows the one that was in front before it,
   *  not its neighbour (`workbench.editor.focusRecentEditorAfterClose`). */
  closeGoesToLastTab: () => boolean;
}

const REAL_RETURN_DEPS: ReturnDeps = {
  mainThreadRoundTrip: () => commands.executeCommand("vscode.getEditorLayout"),
  openDoc: (uri) => workspace.openTextDocument(uri),
  revealQuoll: revealWith,
  // No `preserveFocus`: the tab is normally behind the Quoll tab by now. If the
  // second click of a double click has just activated it again, the focus belongs
  // in the editor.
  closeTextTab: (textTab) => window.tabGroups.close(textTab),
  previewsEnabled: () =>
    workspace.getConfiguration("workbench.editor").get<boolean>("enablePreview", true),
  closeGoesToLastTab: () =>
    workspace
      .getConfiguration("workbench.editor")
      .get<boolean>("focusRecentEditorAfterClose", true),
};

/** Bring the Quoll tab in `textTab`'s group forward, then close `textTab`. Two
 *  cases differ, because the view must stay where the user is:
 *  - The text tab is not in front of its group (opened in the background, or left
 *    by the user): it is only closed, which changes nothing visible.
 *  - It is in front, but another group is active: it is only closed if that leads
 *    back to the Quoll tab. Otherwise the file would show nowhere, so it stays.
 *  Call it from the text tab's opened event, before that tab comes to the front.
 *  Never saves, and leaves both tabs open when the file has unsaved changes or a
 *  step fails. Never throws: like the restore, it was not asked for by a command,
 *  so a failure is only logged. Marks the file (`isReturningToQuoll`) until it
 *  settles or is cancelled. */
export async function returnToQuollTab(
  uri: Uri,
  textTab: Tab,
  quollViewType: string,
  deps: ReturnDeps = REAL_RETURN_DEPS
): Promise<void> {
  const uriKey = uri.toString();
  const column = textTab.group.viewColumn;
  const cancel = new AbortController();
  returning.set(uriKey, cancel);
  // False too when the new tab replaced a preview tab that was in front of Quoll:
  // VS Code reports that one closed first, and no tab as active.
  const quollWasInFront = textTab.group.tabs.some(
    (t) => t.isActive && isQuollTab(t, uriKey, quollViewType)
  );
  // Looked up again after every wait: tab objects do not survive a tab change.
  // None once cancelled: the text tab is not this return's to handle any more.
  const liveTextTab = (): Tab | undefined =>
    cancel.signal.aborted ? undefined : textTabBesideQuoll(uriKey, column, quollViewType);
  const isActiveGroup = (): boolean => window.tabGroups.activeTabGroup.viewColumn === column;
  try {
    // First the round trip: only after it does the model show whether the new tab
    // came to the front and whether VS Code keeps the Quoll tab.
    await deps.mainThreadRoundTrip();
    await textEditorShown(uriKey, column, quollViewType, cancel.signal);
    const doc = await deps.openDoc(uri);
    let live = liveTextTab();
    if (live === undefined || doc.isDirty) {
      return;
    }
    // No reveal in an inactive group: `vscode.openWith` would activate it even with
    // `preserveFocus`. The close does not. (A move that VS Code has not reported yet
    // is missed: the reveal then wins.)
    const bringForward = live.isActive && isActiveGroup();
    if (live.isActive && !bringForward && !(quollWasInFront && deps.closeGoesToLastTab())) {
      return;
    }
    const wasPreview = live.isPreview;
    if (bringForward) {
      // The API does not say where the focus is. A single click leaves it in its
      // list (Explorer, search results) and opens a preview tab, or a pinned one
      // when previews are off. Take the focus only when it must be in the editor.
      const inEditor = !wasPreview && deps.previewsEnabled();
      await deps.revealQuoll(uri, quollViewType, column, !inEditor);
      live = liveTextTab();
      if (live === undefined || doc.isDirty) {
        return;
      }
    }
    const pinnedMeanwhile = bringForward && wasPreview && !live.isPreview;
    if (!(await deps.closeTextTab(live))) {
      console.error("[quoll] closing the extra text tab was cancelled", { uri: uriKey });
      return;
    }
    // The second click of a double click came during the reveal and moved the focus
    // into the text editor, which is gone now. Take it, unless the user (or a text
    // open by Quoll) has moved on since.
    const front = window.tabGroups.activeTabGroup.activeTab;
    if (
      pinnedMeanwhile &&
      !cancel.signal.aborted &&
      isActiveGroup() &&
      front !== undefined &&
      isQuollTab(front, uriKey, quollViewType)
    ) {
      await deps.revealQuoll(uri, quollViewType, column, false);
    }
  } catch (err) {
    console.error("[quoll] returning to the open Quoll tab failed", { uri: uriKey, err });
  } finally {
    // A cancelled return may outlive its mark; do not take a newer return's.
    if (returning.get(uriKey) === cancel) {
      returning.delete(uriKey);
    }
  }
}
