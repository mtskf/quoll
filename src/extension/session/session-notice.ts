// The sentences behind a session's notices. host-session-core.ts and
// effect-executor.ts stay free of `vscode` and pass data; the panel turns it into
// text here.

import { l10n } from "vscode";
import type { DraftReason, SessionNotice } from "./host-session-core.js";

export function sessionNoticeText(notice: SessionNotice): string {
  switch (notice.kind) {
    case "saveRefused":
      return l10n.t("Quoll could not save {0}. Reload the file or try again.", notice.fsPath);
    case "saveFailed":
      return l10n.t("Failed to save: {0}", notice.detail);
    // The save may or may not have landed, so neither sentence says which.
    case "saveInterrupted":
      // This notice can appear beside `resyncFailed`, in either order, or alone. So
      // "may not have been saved" is the same phrase in both, and it names both
      // steps (copy, then reload) itself.
      return notice.editsAtRisk
        ? l10n.t(
            "Quoll hit an internal error while completing a save of {0}. Recent edits may not have been saved — copy any text you can still see in the editor before reloading the window.",
            notice.fsPath
          )
        : l10n.t(
            "Quoll hit an internal error while completing a save of {0}. Reopen the file to check its contents.",
            notice.fsPath
          );
    // Also shown when the first document could not be built, before the user has
    // typed anything. So the loss stays conditional: "If you have unsaved changes".
    case "resyncFailed":
      return l10n.t(
        "Quoll could not update the editor view. If you have unsaved changes they may not have been saved — reload the window (Developer: Reload Window)."
      );
  }
}

/** Follows "Reason: " in the notice of unsaved-draft-rescue.ts. */
export function draftReasonText(reason: DraftReason): string {
  switch (reason.kind) {
    case "saveRefused":
      return l10n.t("the preceding save was refused");
    case "saveFailed":
      return l10n.t("the preceding save failed ({0})", reason.detail);
    case "textNotAsIntended":
      return l10n.t("the preceding write did not leave the intended text in the document");
    case "textUnverified":
      return l10n.t("the preceding save completed but Quoll could not verify the document");
    case "documentChanged":
      return l10n.t("the document changed before this later edit could be saved");
    // The check itself may have failed, so this does not say the file is read-only.
    case "notConfirmedWritable":
      return l10n.t("the file could not be confirmed writable");
    case "saveInterrupted":
      return l10n.t("an internal error interrupted the preceding save");
  }
}
