// The "Copy draft" button of the discard notice and of the pause banner.

import { t } from "./l10n.js";

export type CopyDraftButton = {
  element: HTMLButtonElement;
  /** The draft is another one now: the label no longer tells of the last copy. */
  reset: () => void;
};

export function createCopyDraftButton(getDraft: () => string | null): CopyDraftButton {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "quoll-copy-draft";
  // A late clipboard result cannot relabel a newer draft or copy attempt.
  let attempt = 0;
  const reset = (): void => {
    attempt++;
    element.textContent = t("Copy draft");
  };
  reset();
  element.addEventListener("click", () => {
    const draft = getDraft();
    if (draft === null) {
      return;
    }
    const own = ++attempt;
    const failed = (err: unknown): void => {
      if (own !== attempt) {
        return;
      }
      console.warn("[quoll] copy draft failed", err);
      element.textContent = t("Copy failed");
    };
    try {
      navigator.clipboard.writeText(draft).then(() => {
        if (own === attempt) {
          element.textContent = t("Copied");
        }
      }, failed);
    } catch (err) {
      failed(err);
    }
  });
  return { element, reset };
}
