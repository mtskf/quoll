// CodeMirror's own texts that a Quoll user can meet: the go-to-line dialog, the
// completion list and what is read out to a screen reader. Its search panel and fold
// markers are not listed, since Quoll draws its own.
//
// CodeMirror fills in `$` and joins some of these with a value, a space or a full stop
// itself, so a translation has to fit that order.

import { EditorState, type Extension } from "@codemirror/state";

import { t } from "../l10n.js";

// Exported for tests.
export const CM_PHRASES: Readonly<Record<string, string>> = {
  // `<label>: [input] <button>`
  "Go to line": t("Go to line"),
  go: t("go"),
  close: t("close"),
  Completions: t("Completions"),
  "Selection deleted": t("Selection deleted"),
  // `<phrase>.`
  "replaced match on line $": t("replaced match on line $"),
  "replaced $ matches": t("replaced $ matches"),
  // `<current match>. <text> <on line> 3.`
  "current match": t("current match"),
  "on line": t("on line"),
  // `<Folded lines> 3 <to> 8.`
  "Folded lines": t("Folded lines"),
  "Unfolded lines": t("Unfolded lines"),
  to: t("to"),
};

export const quollPhrases: Extension = EditorState.phrases.of(CM_PHRASES);
