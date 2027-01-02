// Host-side handler for a webview "codex-context-handoff" request. Pure-function
// design (deps injected) so it unit-tests without a live VS Code host — mirrors
// handle-context-handoff.ts (the Claude path). `l10n` is the only thing it takes
// from vscode at runtime.
//
// Codex delivery differs fundamentally from Claude: it is a sidebar webview, not
// a terminal, and its only stable public command that accepts a document argument
// is `chatgpt.addFileToThread(uri)` — WHOLE-FILE only. The range-capable
// `chatgpt.addToThread` reads window.activeTextEditor and would require activating
// a raw text editor (a focus-stealing "second editor surface" the project's
// guardrails forbid). So Quoll hands Codex the whole file; line-range handoff is a
// documented product limitation of Codex's current public API, not a Quoll bug
// (see .claude/docs/SPEC.md). The host still owns the path: it passes THIS
// document's uri, never anything from the webview.
//
// COUPLING NOTE (future-proof): the command id below is the ONLY surface coupled
// to Codex. It is isolated here so a future upstream change is a one-file edit.
// The id is "what the Codex extension currently registers" (cross-checked against
// openai.chatgpt v26.623.70822 out/extension.js), NOT a published contract — treat
// the manual smoke + this comment as the canary.

import { l10n } from "vscode";
import { makeHandoffGuards } from "./handoff-guards.js";

const { tryBool, tryShow } = makeHandoffGuards("codex-context-handoff");

/** The Codex command that adds a whole file (by Uri) to the active Codex thread
 *  and reveals its sidebar. Isolated so an upstream rename is a one-line edit. */
// Exported for tests.
export const CODEX_ADD_FILE_COMMAND = "chatgpt.addFileToThread";

/** U is the host's Uri type, kept generic so this module needs no vscode type
 *  (matches handle-context-handoff.ts's generic-Terminal posture). */
export type HandleCodexContextHandoffDeps<U> = {
  /** document.uri — the whole-file reference Codex adds. Host-owned; the webview
   *  never sends a path. */
  documentUri: U;
  /** The save gate: document.isDirty, or true for an untitled document, which the
   *  wiring refuses (see context-handoff-wiring.ts `saveForHandoff`). */
  isDirty: boolean;
  /** Saves the document. Resolves false when the save failed, or when the wiring
   *  refused to try (untitled); either way the handoff stops with a warning. */
  save: () => Thenable<boolean>;
  /** commands.executeCommand bound (id + single Uri arg). */
  executeCommand: (id: string, arg: U) => Thenable<unknown>;
  /** `notify` bound to info — success toast. */
  showInfo: (message: string) => Thenable<unknown>;
  /** `notify` bound to warning — save-failure / command-missing abort. */
  showWarn: (message: string) => Thenable<unknown>;
};

export async function handleCodexContextHandoff<U>(
  deps: HandleCodexContextHandoffDeps<U>
): Promise<void> {
  // Save first so Codex reads the file on disk, not stale bytes. A FAILED save
  // (false / throw) means the disk is still stale — abort with a warning that
  // names the FAILURE (not "just save it": usually the automatic save just failed,
  // so that would misdirect a read-only / permission error; an untitled document
  // is refused without trying and gets the same warning). Note:
  // document.save() flushes APPLIED edits; the webview posts this message only
  // once the host has acked the text on screen (cm/context-handoff.ts
  // `afterSettled`), so those are the user's latest keystrokes.
  if (deps.isDirty) {
    const saved = await tryBool(deps.save, "document.save()");
    if (!saved) {
      await tryShow(
        deps.showWarn,
        l10n.t("Quoll: couldn't save this file, so it wasn't added to Codex.")
      );
      return;
    }
  }

  // Whole-file handoff: addFileToThread takes the document Uri, adds the entire
  // file to the active Codex thread, and reveals the Codex sidebar. No line range
  // — Codex exposes no public Uri+range command (module header + SPEC). A rejection
  // (Codex not installed / command missing) aborts with a warning; we never claim
  // a success we did not achieve.
  try {
    await deps.executeCommand(CODEX_ADD_FILE_COMMAND, deps.documentUri);
  } catch (err) {
    console.error("[quoll] codex-context-handoff: addFileToThread failed", err);
    await tryShow(
      deps.showWarn,
      l10n.t("Quoll: couldn't add this file to Codex — is the Codex extension installed?")
    );
    return;
  }

  // Concise, honest success toast: the user pressed the chord (possibly over a
  // selection) and Codex received the WHOLE file, so state that plainly.
  await tryShow(
    deps.showInfo,
    l10n.t("Added this file to Codex (whole file — Codex doesn't support line-range handoff).")
  );
}
