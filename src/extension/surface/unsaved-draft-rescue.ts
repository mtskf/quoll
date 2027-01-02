// Best-effort delivery after close. Recovery ownership and limits:
// ARCHITECTURE.md's surface/unsaved-draft-rescue.ts entry.

import { l10n } from "vscode";
import type { DraftReason } from "../session/host-session-core.js";
import { draftReasonText } from "../session/session-notice.js";

export interface UnsavedDraftRescueDeps {
  readonly openUntitled: (content: string) => PromiseLike<unknown>;
  // biome-ignore lint/suspicious/noConfusingVoidType: VS Code notifier may return void or a Thenable.
  readonly showWarning: (message: string) => void | PromiseLike<unknown>;
  // biome-ignore lint/suspicious/noConfusingVoidType: VS Code notifier may return void or a Thenable.
  readonly showError: (message: string) => void | PromiseLike<unknown>;
}

export interface UnsavedDraft {
  readonly content: string;
  readonly reason: DraftReason;
}

/** Also said when text that a page kept got no tab (`openKeptText`). */
export const draftNotOpenedMessage = (name: string): string =>
  l10n.t("Quoll could not reopen the unsaved draft for {0}.", name);

const report = (...args: unknown[]): void => {
  try {
    console.error(...args);
  } catch {
    // Nothing left to report to.
  }
};

export function rescueUnsavedDraft(
  draft: UnsavedDraft,
  fsPath: string,
  deps: UnsavedDraftRescueDeps
): void {
  const notify = (
    // biome-ignore lint/suspicious/noConfusingVoidType: notifier callbacks share the VS Code return contract.
    send: (message: string) => void | PromiseLike<unknown>,
    message: string
  ): void => {
    try {
      void Promise.resolve(send(message)).catch((err) => {
        report("[quoll] unsaved-draft notification failed", err);
      });
    } catch (err) {
      report("[quoll] unsaved-draft notification failed", err);
    }
  };
  notify(
    deps.showWarning,
    l10n.t(
      "Quoll could not save an edit to {0}. Opening the unsaved draft in an untitled document. Reason: {1}",
      fsPath,
      draftReasonText(draft.reason)
    )
  );
  const failed = (cause: unknown): void => {
    // Metadata only: the draft is the user's document and the forwarded console
    // is persisted to VS Code's window log; never write document bytes there.
    report("[quoll] could not open unsaved draft", cause, {
      fsPath,
      reason: draft.reason,
      contentLength: draft.content.length,
    });
    // `openUntitled` chains create + open; a failed open can leave the untitled
    // document alive, so never claim the draft is lost.
    notify(deps.showError, draftNotOpenedMessage(fsPath));
  };
  try {
    void Promise.resolve(deps.openUntitled(draft.content)).then(undefined, failed);
  } catch (err) {
    failed(err);
  }
}
