// The words in Quoll's status bar items. status-bar.ts stays free of `vscode` and
// gets these two functions from caret-handoff-wiring.ts.

import type { Caret } from "./handoff/caret-handoff.js";
import { countCharacters, countWords, estimateReadingMinutes } from "./status-bar.js";

/** `Ln X, Col Y` — VS Code's built-in label. The caret is 0-based (VS Code
 *  `Position` convention); the status bar shows it 1-based. A non-empty
 *  primary selection appends ` (N selected)`, matching VS Code's native
 *  format; `selectedChars <= 0` (collapsed) renders position-only. */
export function formatCaretPosition(caret: Caret, selectedChars = 0): string {
  const position = `Ln ${caret.line + 1}, Col ${caret.character + 1}`;
  return selectedChars > 0 ? `${position} (${selectedChars} selected)` : position;
}

/** Group an integer with `,` thousands separators (locale-independent so the
 *  formatter stays test-stable — `toLocaleString` varies by host locale). */
function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** The count slot's label: `<words> words · <chars> chars · <min> min read`,
 *  numbers grouped with thousands separators, singular nouns for a count of 1
 *  (`min read` stays fixed). Pure function of the document text — the single
 *  place the counting rule is rendered. */
export function formatDocumentStats(text: string): string {
  const words = countWords(text);
  const chars = countCharacters(text);
  const minutes = estimateReadingMinutes(words);
  const wordLabel = words === 1 ? "word" : "words";
  const charLabel = chars === 1 ? "char" : "chars";
  return `${groupThousands(words)} ${wordLabel} · ${groupThousands(chars)} ${charLabel} · ${minutes} min read`;
}
