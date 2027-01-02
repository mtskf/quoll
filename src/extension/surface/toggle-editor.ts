// `quoll.toggleEditor` — swap the active `.md` between Quoll and the built-in
// text editor. Direction is classified from the ACTIVE TAB (Tabs API, stable
// since 1.67) and the active text editor — stateless, no per-panel tracking:
//   - Active tab is the Quoll custom editor  → forward: reopen in the text editor.
//   - Otherwise a markdown text editor is active → reverse: validate with
//     canEditWith, stash its caret, then open Quoll IN PLACE via the shared
//     `reopenTextEditorAsQuoll` helper (findSourceTab + finalizeSurfaceSwap —
//     the same helper the title-bar cat button `quoll.editWith` drives, so both
//     directions share ONE swap path; the helper clears the stash once the open
//     settles, so neither a failed open nor a revealed existing tab orphans it).
//   - Anything else (diff editor, non-markdown, non-text tab) → a friendly no-op
//     notification (do NOT blindly open Quoll).
//
// Not a "No-dual-editor" violation: forward drives VS Code's NATIVE text editor
// (vscode.openWith … "default"); a convenience affordance, not a second runtime.
//
// NOTE (keybindings): the Quoll→text chord (⌘⌥E / Ctrl+Alt+E) is a raw keydown
// handler in src/webview/cm/switch-editor.ts, matched on the physical
// `event.code` — NOT a package.json keybinding. A forward workbench keybinding
// scoped to `activeCustomEditorId` would double-fire with that handler and can
// bounce the switch. package.json binds the chord to this command ONLY while a
// markdown text tab is shown (the reverse context): in the text itself, or, via
// the context key from markdown-text-tab.ts, with focus outside it.

import { commands, l10n, TabInputCustom, type TextEditor, window, workspace } from "vscode";
import { stashSwitchCaret, takeSwitchCaret } from "../handoff/editor-switch-caret.js";
import { QuollEditorPanel } from "../session/quoll-editor-panel.js";
import { canEditWith, type EditWithRefusal } from "./can-edit-with.js";
import { isMarkdownTextInput } from "./markdown-text-tab.js";
import { notify } from "./notify.js";
import { openWith } from "./open-with.js";
import { noteSurface } from "./surface-memory.js";
import { finalizeSurfaceSwap, findSourceTab } from "./surface-swap.js";
import { getActiveSwitchPoster } from "./switch-poster.js";

export type SwitchTarget = "to-text" | "to-quoll" | "none";

/** Pure direction decision. Forward (Quoll active) takes priority over reverse.
 *  `activeMarkdownUriKey` is the active text editor's `Uri.toString()` when it is
 *  a markdown document, else null. */
// Exported for tests.
export function decideSwitchTarget(ctx: {
  onQuollTab: boolean;
  activeMarkdownUriKey: string | null;
}): SwitchTarget {
  if (ctx.onQuollTab) {
    return "to-text";
  }
  if (ctx.activeMarkdownUriKey !== null) {
    return "to-quoll";
  }
  return "none";
}

function refusalText(reason: EditWithRefusal, scheme: string): string {
  switch (reason) {
    case "notOnDisk":
      return l10n.t('Quoll can only open files on disk (scheme "{0}" is not supported).', scheme);
    case "mdx":
      return l10n.t("Quoll does not support MDX (.mdx) files.");
    case "notMarkdown":
      return l10n.t("Quoll only opens Markdown files (.md / markdown language).");
    case "readOnly":
      return l10n.t("Quoll cannot open a read-only document.");
  }
}

/** Ask the active Quoll panel to switch through its edit-sync and caret gate.
 *  Shared by `quoll.toggleEditor` and `quoll.reopenInTextEditor`. */
export async function reopenActiveQuollTabAsText(): Promise<void> {
  const input = window.tabGroups.activeTabGroup.activeTab?.input;
  if (!(input instanceof TabInputCustom) || input.viewType !== QuollEditorPanel.viewType) {
    return;
  }
  const poster = getActiveSwitchPoster();
  if (poster === null || !poster(input.uri.toString())) {
    console.warn("[quoll] forward: no Quoll panel for the active tab; switch not sent");
  }
}

/** Reverse swap: open a markdown text editor as Quoll IN PLACE, closing the
 *  source text tab (save-then-swap; see surface-swap.ts). Shared by
 *  `quoll.toggleEditor`'s to-quoll case and the title-bar `quoll.editWith` (cat
 *  icon) button so both directions drive ONE swap path — no duplicated
 *  surface-swap logic, and the cat button no longer opens a second tab.
 *
 *  Order is load-bearing (do NOT reorder): validate → findSourceTab (captured
 *  BEFORE openWith per surface-swap.ts:findSourceTab) → stash caret (AFTER
 *  validate, so a rejected validate cannot orphan a stash) → openWith →
 *  noteSurface → finalizeSurfaceSwap, then clear the caret stash on every path
 *  (success, failure, or an existing Quoll tab that was only revealed) so it
 *  cannot mis-apply on a later normal open. `editor` must be a markdown
 *  text editor; canEditWith re-checks scheme/readonly and warns + no-ops if not. */
export async function reopenTextEditorAsQuoll(editor: TextEditor): Promise<void> {
  const decision = canEditWith(editor.document, (scheme) =>
    workspace.fs.isWritableFileSystem(scheme)
  );
  if (!decision.ok) {
    notify("warning", refusalText(decision.reason, editor.document.uri.scheme));
    return;
  }
  const key = editor.document.uri.toString();
  const sourceTab = findSourceTab(key, "text", QuollEditorPanel.viewType);
  const active = editor.selection.active;
  stashSwitchCaret(key, { line: active.line, character: active.character });
  try {
    // Open Quoll directly (validation already done above). The fresh panel takes
    // the stashed caret at `ready`. NOT delegated to the `quoll.editWith` command
    // so a swallowed rejection cannot leave the stash orphaned and un-toasted.
    await openWith(editor.document.uri, QuollEditorPanel.viewType);
    // Record intent AFTER the open succeeds and BEFORE the source close, so the
    // surface-restore watcher adopts "quoll" instead of bouncing this deliberate
    // swap (and a failed open records nothing).
    noteSurface(key, "quoll");
    await finalizeSurfaceSwap(editor.document.uri, sourceTab);
  } catch (err) {
    console.error("[quoll] could not open the rich editor", err);
    notify(
      "error",
      l10n.t(
        "Quoll: could not open the rich editor: {0}",
        err instanceof Error ? err.message : String(err)
      )
    );
  } finally {
    // Clear on EVERY path. A fresh panel already took the stash inside
    // resolveCustomTextEditor (which openWith awaits); an existing Quoll tab is
    // only revealed — no resolve, no take — and a failed open never resolves.
    // Either leftover would jump a later ordinary open to this stale caret.
    takeSwitchCaret(key);
  }
}

export function registerToggleEditor(): { dispose(): void } {
  return commands.registerCommand("quoll.toggleEditor", async () => {
    const input = window.tabGroups.activeTabGroup.activeTab?.input;
    const onQuollTab =
      input instanceof TabInputCustom && input.viewType === QuollEditorPanel.viewType;
    const activeEditor = window.activeTextEditor;
    // Reverse requires the ACTIVE TAB to be a plain text editor for a markdown
    // file (isMarkdownTextInput — a diff tab is excluded), AND the active text
    // editor to be that same document. Gating on the tab input (not
    // window.activeTextEditor alone) keeps a markdown diff side from being
    // mis-toggled into Quoll (the "diff editor → no-op" contract above).
    const reverseEditor =
      isMarkdownTextInput(input) &&
      activeEditor !== undefined &&
      activeEditor.document.uri.toString() === input.uri.toString()
        ? activeEditor
        : null;
    const activeMarkdownUriKey = reverseEditor ? reverseEditor.document.uri.toString() : null;

    const target = decideSwitchTarget({ onQuollTab, activeMarkdownUriKey });
    switch (target) {
      case "to-text": {
        // The active tab is the Quoll custom editor here (onQuollTab). Delegate
        // to the shared forward-swap helper — also the title-bar
        // `quoll.reopenInTextEditor` handler — so both drive one swap path. This
        // is the Command-Palette forward entry; the webview reports the caret.
        await reopenActiveQuollTabAsText();
        return;
      }
      case "to-quoll": {
        // activeEditor is a markdown editor here (activeMarkdownUriKey !== null).
        if (reverseEditor === null) {
          return; // unreachable when target is "to-quoll", but narrows for TS
        }
        // Delegate to the shared reverse-swap helper — also the title-bar
        // `quoll.editWith` (cat) handler — so both drive one in-place swap path.
        await reopenTextEditorAsQuoll(reverseEditor);
        return;
      }
      case "none":
        notify(
          "info",
          l10n.t("Quoll: open a Markdown file to toggle between the rich and text editors.")
        );
        return;
      default: {
        // Exhaustiveness guard — a new SwitchTarget without a case reds tsc,
        // mirroring the closed-union guards in QuollEditorPanel.handleInbound
        // and shell.ts rather than silently falling through to a notification.
        const _exhaustive: never = target;
        void _exhaustive;
        return;
      }
    }
  });
}
