// The two host format commands, both forwarding to the ACTIVE panel's webview
// through the shared active-panel latch (active-panel.ts). Neither mutates the
// document here: the webview runs the actual CodeMirror transaction.
//
//   - `quoll.format` (inline format: bold / italic / …) — keybinding-only.
//   - `quoll.formatDocument` (whole-document Format) — palette-only, no argument.
//
// Why `quoll.format` is a host command at all:
// VS Code forwards EVERY webview keydown to the workbench keybinding service
// (handleInnerKeydown, webview/browser/pre/index.html) regardless of
// preventDefault, so a webview-only keymap would double-fire globally-bound
// chords (Cmd+B toggles the sidebar, Cmd+Shift+X opens Extensions, Cmd+K starts
// a chord). Instead package.json binds those chords, scoped to
// `activeCustomEditorId == 'quoll.editMarkdown'`, to this single command — a
// more-specific `when` clause overrides the unscoped workbench default (standard
// VS Code keybinding precedence; toggle-editor.ts:15-20 reasons about such a
// binding double-firing with a webview handler, which confirms it fires during
// webview focus).
//
// Only the five keybindings ever supply `args`, so package.json also hides this
// command from the Command Palette (menus.commandPalette, when: "false") — a
// palette invocation can never carry an argument and would be meaningless.
// See runFormatCommand() for the remaining reachable no-argument paths (e.g. a
// user's own keybindings.json) and how they now report themselves instead of
// silently no-op'ing.
//
// The active poster is set/cleared by the panel on its active edge (a custom
// editor provider hands out no registry, so the active panel registers itself).

import { commands, window } from "vscode";
import {
  buildFormatCommandMessage,
  buildFormatDocumentMessage,
  FORMAT_ACTIONS,
  type FormatAction,
} from "../../shared/protocol.js";
import { showSafely } from "../surface/show-safely.js";
import { getActivePanelPost } from "./active-panel.js";

// Both the guard below and the toast's "one of …" list read the protocol's
// FORMAT_ACTIONS directly, so this command can never know a different action set
// than the wire does — the drift that let a valid action be rejected here as
// unknown is now unrepresentable rather than merely tested for.
function isFormatAction(value: unknown): value is FormatAction {
  return typeof value === "string" && (FORMAT_ACTIONS as readonly string[]).includes(value);
}

// Exported for tests.
export function normalizeFormatAction(arg: unknown): FormatAction | null {
  return isFormatAction(arg) ? arg : null;
}

/** Command body, exported as the unit-test seam (the registration itself needs
 *  a live host). Both failure arms used to fall off the end of the handler with
 *  no post, no log and no toast, which is indistinguishable from "the chord
 *  never reached the extension" — every silent exit now says what to do. */
// Exported for tests.
export function runFormatCommand(arg: unknown): void {
  const action = normalizeFormatAction(arg);
  if (action === null) {
    // Split on what the user can act on, which is whether they typed an action
    // at all: a misspelt one gets quoted back, while anything that is not a
    // string (`args` omitted, or hand-edited to null / a number / a nested
    // object) is the same "you still owe us an action" mistake — and naming
    // those with String() would only ever print "[object Object]".
    // (The Command Palette can reach neither — package.json hides this command
    // there, since a palette invocation can never supply an argument.)
    const detail =
      typeof arg === "string"
        ? `"${arg}" is not a recognized action`
        : "this command needs a string action argument";
    showSafely(
      window.showInformationMessage(`Quoll: ${detail} — one of ${FORMAT_ACTIONS.join(", ")}.`),
      "showInformationMessage"
    );
    return;
  }
  const post = getActivePanelPost();
  if (post === null) {
    showSafely(
      window.showInformationMessage(
        "Quoll: open a Markdown file in the Quoll editor to format a selection."
      ),
      "showInformationMessage"
    );
    return;
  }
  post(buildFormatCommandMessage(action));
}

/** Command body, exported as the unit-test seam. Palette-only and unscoped, so
 *  it is reachable with no Quoll panel active; the optional call this replaces
 *  turned that case into a silent no-op. */
// Exported for tests.
export function runFormatDocumentCommand(): void {
  const post = getActivePanelPost();
  if (post === null) {
    showSafely(
      window.showInformationMessage(
        "Quoll: open a Markdown file in the Quoll editor to format the document."
      ),
      "showInformationMessage"
    );
    return;
  }
  post(buildFormatDocumentMessage());
}

/** Registers both commands into `subscriptions` (activate()'s
 *  `context.subscriptions`). Each disposable is pushed as soon as its
 *  registration succeeds, so a throw from the second still leaves the first
 *  owned and disposed on deactivate. */
export function registerFormatCommands(subscriptions: { dispose(): unknown }[]): void {
  subscriptions.push(commands.registerCommand("quoll.format", runFormatCommand));
  subscriptions.push(commands.registerCommand("quoll.formatDocument", runFormatDocumentCommand));
}
