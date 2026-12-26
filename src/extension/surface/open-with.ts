// Open a resource with a given editor via `vscode.openWith`.
//
// Isolated in its own module (imports only `commands`) so the load-bearing
// contract — the `vscode.openWith` command id and the built-in text editor's
// viewType — is unit-testable under the vscode stub without dragging in
// QuollEditorPanel / the Tabs API. Every `vscode.openWith` call goes through
// `openWith` or `openWithOptions`, and the caller names the target editor. The one
// exception is context-handoff-wiring.ts's cleanup enforcement, which calls the
// command directly.
//
// The Quoll viewType is NOT defined here: its single source of truth stays
// QuollEditorPanel.viewType, which the caller passes in.

import { commands, type TextDocumentShowOptions, type Uri } from "vscode";

/** VS Code's built-in text-editor viewType for `vscode.openWith`. Opening a
 *  resource with this viewType opens/reveals the built-in text editor as a
 *  SEPARATE tab beside any existing editor of the resource — it does NOT replace
 *  a Quoll custom tab (E2E-probed 2026-07-10). The in-place swap closes the
 *  source tab separately (see surface-swap.ts). A stable VS Code contract. */
export const DEFAULT_TEXT_EDITOR_VIEW_TYPE = "default";

/** Open `uri` with the editor registered under `viewType`
 *  (`QuollEditorPanel.viewType` or `DEFAULT_TEXT_EDITOR_VIEW_TYPE`). `exec` is
 *  seamed for unit tests; production uses `commands.executeCommand`. Returns the
 *  underlying Thenable so callers can await / attach a rejection handler. */
export function openWith(
  uri: Uri,
  viewType: string,
  exec: (command: string, ...rest: unknown[]) => Thenable<unknown> = commands.executeCommand
): Thenable<unknown> {
  return exec("vscode.openWith", uri, viewType);
}

/** Like `openWith`, in a given group (`options.viewColumn`) and with a say over
 *  focus and preview. A tab that is already open there only comes forward. VS Code
 *  makes that group the active one even with `preserveFocus`. */
export function openWithOptions(
  uri: Uri,
  viewType: string,
  options: Pick<TextDocumentShowOptions, "viewColumn" | "preserveFocus" | "preview">,
  exec: (command: string, ...rest: unknown[]) => Thenable<unknown> = commands.executeCommand
): Thenable<unknown> {
  return exec("vscode.openWith", uri, viewType, options);
}
