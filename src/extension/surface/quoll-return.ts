// Returning to the Quoll tab a file already has. VS Code opens a `.md` in the
// text editor by default (Quoll's priority is "option") and does not see that a
// custom editor for it is already open, so opening the file again from the
// Explorer adds a text tab beside the Quoll tab. The surface-restore watcher
// hands such a tab to `returnToQuollTab`, which brings the Quoll tab forward and
// closes the text tab.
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

/** Files whose Quoll tab is being brought back, by `Uri.toString()`. */
const returning = new Set<string>();

/** True while the text editor showing `uriKey` is about to give way to its Quoll
 *  tab. The caret handoff then leaves that editor alone: its position is a
 *  leftover of the last text session, not a place the user went to. */
export function isReturningToQuoll(uriKey: string): boolean {
  return returning.has(uriKey);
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
 *  requested line right then; leaving earlier would drop it), or once one of the
 *  two tabs is gone. Driven by events only. */
function textEditorShown(
  uriKey: string,
  column: TabGroup["viewColumn"],
  quollViewType: string
): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      const shown = window.visibleTextEditors.some(
        (e) => e.viewColumn === column && e.document.uri.toString() === uriKey
      );
      if (shown || textTabBesideQuoll(uriKey, column, quollViewType) === undefined) {
        for (const sub of subs) {
          sub.dispose();
        }
        resolve();
      }
    };
    const subs = [
      window.onDidChangeVisibleTextEditors(check),
      window.tabGroups.onDidChangeTabs(check),
    ];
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
  closeTextTab: (textTab: Tab) => Thenable<unknown>;
}

const REAL_RETURN_DEPS: ReturnDeps = {
  mainThreadRoundTrip: () => commands.executeCommand("vscode.getEditorLayout"),
  openDoc: (uri) => workspace.openTextDocument(uri),
  revealQuoll: revealWith,
  // No `preserveFocus`: the tab is normally behind the Quoll tab by now. If the
  // second click of a double click has just activated it again, the focus belongs
  // in the editor.
  closeTextTab: (textTab) => window.tabGroups.close(textTab),
};

/** Bring the Quoll tab in `textTab`'s group forward, then close `textTab`. Never
 *  saves, and leaves both tabs open when the file has unsaved changes or a step
 *  fails. Never throws: like the restore, it was not asked for by a command, so a
 *  failure is only logged. Marks the file (`isReturningToQuoll`) from the call
 *  until it settles. */
export async function returnToQuollTab(
  uri: Uri,
  textTab: Tab,
  quollViewType: string,
  deps: ReturnDeps = REAL_RETURN_DEPS
): Promise<void> {
  const uriKey = uri.toString();
  const column = textTab.group.viewColumn;
  returning.add(uriKey);
  try {
    await Promise.all([deps.mainThreadRoundTrip(), textEditorShown(uriKey, column, quollViewType)]);
    const doc = await deps.openDoc(uri);
    const live = textTabBesideQuoll(uriKey, column, quollViewType);
    if (live === undefined || doc.isDirty) {
      return;
    }
    // The API does not say where the focus is. A preview tab comes from a single
    // click, which leaves the focus in its list (Explorer, search results), so it
    // stays there; any other open puts it in the editor.
    const keepFocus = live.isPreview;
    // Not active any more: the user has moved on to another tab, so only the
    // extra tab goes and the view stays where it is.
    const bringForward = live.isActive;
    if (bringForward) {
      await deps.revealQuoll(uri, quollViewType, column, keepFocus);
    }
    // Look both up again: the reveal took time, and tab objects do not survive a
    // tab change.
    const textTabNow = textTabBesideQuoll(uriKey, column, quollViewType);
    if (textTabNow !== undefined && !doc.isDirty) {
      const pinnedMeanwhile = bringForward && keepFocus && !textTabNow.isPreview;
      await deps.closeTextTab(textTabNow);
      // The second click of a double click came during the reveal and moved the
      // focus into the text editor, which is gone now.
      if (pinnedMeanwhile) {
        await deps.revealQuoll(uri, quollViewType, column, false);
      }
    }
  } catch (err) {
    console.error("[quoll] returning to the open Quoll tab failed", { uri: uriKey, err });
  } finally {
    returning.delete(uriKey);
  }
}
