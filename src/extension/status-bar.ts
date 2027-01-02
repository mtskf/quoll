// Host-owned status-bar parity for an active Quoll editor. A custom editor is
// not a `TextEditor`, so `window.activeTextEditor` is undefined and VS Code
// drops ALL of its built-in status-bar items (cursor position, EOL, language,
// encoding, indentation). This reintroduces the subset whose data already
// flows to the host: cursor position (`Ln X, Col Y`), EOL (`LF`/`CRLF`), and a
// static language indicator.
//
// OUT of scope on purpose: encoding (no public VS Code API reads a document's
// encoding — the built-in indicator is internal) and indentation (no
// `TextEditor.options` for a custom editor). A non-empty PRIMARY selection is
// appended to the caret slot (`Ln X, Col Y (N selected)`, VS Code's native
// format) from the `selectedChars` count on the `caret-report` wire.
//
// Pure of VS Code: the controller drives an injected `StatusBarSlot`
// interface with injected text, so the whole module unit-tests without a
// live host (the real `vscode.StatusBarItem` satisfies `StatusBarSlot`
// structurally). The panel is the single place that calls
// `window.createStatusBarItem` and feeds the live document in.

import type { Caret } from "./handoff/caret-handoff.js";

// vscode.EndOfLine: LF = 1, CRLF = 2. Mirrored as a literal union so this
// module stays vscode-free (no `import "vscode"`); the panel passes
// `document.eol` straight through, and the two-valued enum is the only input
// the formatter ever sees.
export type EndOfLineValue = 1 | 2;

const EOL_CRLF: EndOfLineValue = 2;

/** `LF` / `CRLF` from a `vscode.EndOfLine` value (1 = LF, 2 = CRLF). The input
 *  is the `1 | 2` union only; the runtime `else` (→ LF) is defensive, not a
 *  third case — the type keeps callers from ever passing anything else. */
// Exported for tests.
export function formatEol(eol: EndOfLineValue): string {
  return eol === EOL_CRLF ? "CRLF" : "LF";
}

/** The caret to seed the status bar with when a panel opens: the caret
 *  stashed from a text→Quoll toggle wins, else the last webview-reported
 *  caret, else the document origin. Extracted so the seed decision is
 *  unit-tested rather than inlined at the panel construction site. */
export function resolveSeedCaret({
  switchCaret,
  lastKnownCaret,
}: {
  switchCaret: Caret | null;
  lastKnownCaret: Caret | null;
}): Caret {
  return switchCaret ?? lastKnownCaret ?? { line: 0, character: 0 };
}

/** A friendly language label from a `document.languageId`. Quoll only opens
 *  Markdown, so this is a lightweight capitalisation of the id (`markdown` →
 *  `Markdown`), NOT the full VS Code language-mode registry name. */
export function formatLanguageLabel(languageId: string): string {
  if (languageId.length === 0) {
    return languageId;
  }
  return languageId.charAt(0).toUpperCase() + languageId.slice(1);
}

// --- Word / character count + reading-time -------------------------------
//
// The count slot mirrors a Ulysses / Zettlr-style readout: prose words, raw
// character count, and a whole-minute reading-time estimate. The counting RULE
// lives here (the single source of truth) and is deliberately simple so it is
// predictable and fully unit-testable without a Markdown parse:
//
//   - Words + reading-time count PROSE only: YAML frontmatter and fenced code
//     blocks are stripped first so neither inflates the estimate (a code block
//     is not something you "read" at prose speed, and frontmatter is metadata).
//   - Character count is the raw document length (UTF-16 code units, matching
//     VS Code's native selection readout) — NOT prose-filtered. It reports
//     document size, so it stays provenance-free and predictable.
//   - Reading-time = words ÷ a fixed WPM constant, rounded up to whole minutes.

/** Words-per-minute constant for the reading-time estimate. 200 wpm is the
 *  conventional average adult silent-reading speed used by prose-focused
 *  editors; kept as a single named constant so the rule is greppable. */
const READING_WPM = 200;

/** The line without trailing padding (or the \r of a CRLF document), its tabs
 *  expanded to CommonMark's 4-column tab stops so indentation can be compared
 *  in columns. Only spaces and tabs count as padding: `trimEnd()` would also
 *  drop a non-breaking space, which is content. */
function normaliseLine(line: string): string {
  let end = line.length;
  while (end > 0 && " \t\r".includes(line[end - 1])) {
    end--;
  }
  const trimmed = line.slice(0, end);
  if (!trimmed.includes("\t")) {
    return trimmed;
  }
  let out = "";
  for (const char of trimmed) {
    out += char === "\t" ? " ".repeat(4 - (out.length % 4)) : char;
  }
  return out;
}

/** Strip leading YAML frontmatter + fenced code blocks so neither inflates the
 *  prose word count / reading-time. Rule (line-based, no Markdown parse):
 *   - Frontmatter: only when the FIRST line is exactly `---`; stripped through
 *     the next `---` or `...` fence line. An unterminated opener is left intact
 *     (over-count beats swallowing the whole document).
 *   - Fenced code: a ``` or ~~~ opener, on its own line or after list markers,
 *     through the first bare closing fence of the same marker char and at least
 *     the opener's length, so a shorter inner fence stays code. Both may be
 *     indented at most 3 columns, and a backtick opener's info string holds no
 *     backtick (that line is an inline code span). An unterminated fence runs to
 *     the end of its list item, or of the document. Fence lines are dropped too.
 *     Indentation counts from the enclosing list item's content, not from the
 *     line start: a fence in a nested item normally sits 4+ columns in.
 *  Known limitation: no paragraph state is kept, so lazy continuation lines and
 *  a marker that cannot interrupt a paragraph (`2.` right after text) are read
 *  as if they stood alone. */
function stripNonProse(text: string): string {
  const lines = text.split("\n");
  let start = 0;

  // Leading YAML frontmatter (allow a trailing \r from CRLF documents).
  if (lines.length > 0 && /^---\s*\r?$/.test(lines[0])) {
    for (let i = 1; i < lines.length; i++) {
      if (/^(---|\.\.\.)\s*\r?$/.test(lines[i])) {
        start = i + 1;
        break;
      }
    }
  }

  const out: string[] = [];
  // Content columns of the open list items, outermost first.
  const items: number[] = [];
  // Whether the previous line was a bare marker, leaving the innermost empty.
  let emptyItem = false;
  // The open fence's marker run (e.g. "~~~~"); "" when outside a fence.
  let fence = "";
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const probe = normaliseLine(line);
    let column = probe.search(/[^ ]/);
    if (column === -1) {
      // A blank line ends an item that has no content yet, but no other item
      // and no fence.
      if (emptyItem) {
        items.pop();
        emptyItem = false;
      }
      if (fence === "") {
        out.push(line);
      }
      continue;
    }
    emptyItem = false;
    while (items.length > 0 && column < items[items.length - 1]) {
      items.pop();
      // No item opens inside a fence, so an open fence belongs to the innermost.
      fence = "";
    }
    let base = items[items.length - 1] ?? 0;

    if (fence !== "") {
      const closer = /^(`{3,}|~{3,})$/.exec(probe.slice(column));
      if (column - base <= 3 && closer?.[1].startsWith(fence)) {
        fence = "";
      }
      continue;
    }

    // Where a thematic break could start: the line's tail made of one repeated
    // `-` or `*`. Found once per line, so a long marker run stays linear.
    let breakStart = probe.length;
    const last = probe[probe.length - 1];
    while (
      breakStart > column &&
      (probe[breakStart - 1] === last || probe[breakStart - 1] === " ")
    ) {
      breakStart--;
    }

    // Step over list markers until a fence opener or other content.
    while (column - base <= 3) {
      const rest = probe.slice(column);
      const opener = /^(?:(`{3,})[^`]*$|(~{3,}))/.exec(rest);
      if (opener) {
        fence = opener[1] ?? opener[2];
        break;
      }
      // `* * *` is a thematic break, not three nested list items.
      if (column >= breakStart && /^([-*])(?: *\1){2}/.test(rest)) {
        break;
      }
      const marker = /^([-+*]|\d{1,9}[.)])( +|$)/.exec(rest);
      if (!marker) {
        break;
      }
      // 5+ spaces after a marker are one separator plus indented code.
      const gap = marker[2].length > 4 ? 1 : Math.max(marker[2].length, 1);
      base = column + marker[1].length + gap;
      items.push(base);
      column += marker[0].length;
      emptyItem = column === probe.length;
    }
    if (fence === "") {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** A run of text in a script written without spaces between words. The captured
 *  run is kept by `split`. Korean is absent because it puts spaces between words.
 *  The listed marks belong to kana words (`サーバー`) but Unicode gives them no
 *  single script: the long vowel mark and the combining voiced sound marks, and
 *  the halfwidth forms of both. `scx` would cover them, but it also matches
 *  punctuation such as `・`, which must not cut a URL or Korean text. */
const SPACELESS_RUN =
  /([\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\u30fc\uff70\u3099\u309a\uff9e\uff9f]+)/u;

/** The locale is fixed so the count does not follow VS Code's display language.
 *  It does not limit which scripts are segmented: ICU picks its dictionary by
 *  script. */
const wordSegmenter = new Intl.Segmenter("en", { granularity: "word" });

/** Prose word count of the frontmatter/code-stripped text. Text is cut at
 *  whitespace, and a piece counts as one word when it holds at least one Unicode
 *  letter or number, so bare Markdown punctuation (`#`, `-`, `>`, `|`) does not.
 *  Scripts without spaces between words (Japanese, Chinese, Thai, ...) are cut
 *  out of each piece and counted by `Intl.Segmenter` instead; what is left around
 *  them, such as a URL, still counts by the first rule. Only those runs go to the
 *  segmenter: it would split `foo-bar` and URLs. */
export function countWords(text: string): number {
  let count = 0;
  const spacelessRuns: string[] = [];
  for (const token of stripNonProse(text).split(/\s+/)) {
    // Odd indexes are the captured runs.
    for (const [i, part] of token.split(SPACELESS_RUN).entries()) {
      if (i % 2 === 1) {
        spacelessRuns.push(part);
      } else if (/[\p{L}\p{N}]/u.test(part)) {
        count++;
      }
    }
  }
  // One call for all runs: a call per run is several times slower on text that
  // switches script often. The newline keeps the runs separate words.
  for (const segment of wordSegmenter.segment(spacelessRuns.join("\n"))) {
    if (segment.isWordLike) {
      count++;
    }
  }
  return count;
}

/** Raw character count — the document's total length (UTF-16 code units,
 *  matching VS Code's native readout). NOT frontmatter/code-filtered. */
export function countCharacters(text: string): number {
  return text.length;
}

/** Whole-minute reading-time estimate: prose words ÷ READING_WPM, rounded up.
 *  0 words → 0 min (no special-casing); 1–200 words → 1 min. */
export function estimateReadingMinutes(words: number): number {
  return Math.ceil(words / READING_WPM);
}

/** Minimal surface of a `vscode.StatusBarItem` the controller drives. Injected
 *  as an interface so the show/hide/update/dispose logic is unit-testable
 *  without a live host. */
export interface StatusBarSlot {
  text: string;
  show(): void;
  hide(): void;
  dispose(): void;
}

/** The slots the controller owns, in native left-to-right order (caret is
 *  leftmost / highest priority; `count` is appended rightmost so the
 *  established caret→eol→language order is undisturbed). */
export interface StatusBarSlots {
  caret: StatusBarSlot;
  eol: StatusBarSlot;
  language: StatusBarSlot;
  count: StatusBarSlot;
}

/** Live inputs for a refresh: the 0-based caret, the document's EOL, and the
 *  primary-selection character count (0 = no selection). Required (mirroring
 *  the required `CaretReportMessage.selectedChars`) so a caller cannot silently
 *  conflate "no selection" with "count omitted" — the seed passes an explicit
 *  0 for its pre-any-caret-report state. */
export interface StatusBarView {
  caret: Caret;
  eol: EndOfLineValue;
  selectedChars: number;
}

/** The sentences of the caret and count slots: status-bar-text.ts. */
export interface StatusBarText {
  formatCaretPosition(caret: Caret, selectedChars: number): string;
  formatDocumentStats(documentText: string): string;
}

export interface StatusBarController {
  /** Refresh the caret + EOL text from the live document. */
  update(view: StatusBarView): void;
  /** Refresh the word / character count + reading-time from the live document
   *  text. Kept separate from `update` so a selection change (which drives
   *  `update`) does not re-scan the whole document — only a content change does. */
  updateCount(text: string): void;
  /** Show all slots (call on the panel's active edge). */
  show(): void;
  /** Hide all slots (call on the inactive edge). */
  hide(): void;
  /** Dispose all slots (call when the panel is disposed). */
  dispose(): void;
}

/** Wire the injected slots into a controller. The language slot is static
 *  (set once); caret + EOL + count are seeded from `init` so a `show()` before
 *  the first `update()` / `updateCount()` never reveals a blank item. */
export function createStatusBarController(
  slots: StatusBarSlots,
  text: StatusBarText,
  init: { view: StatusBarView; languageLabel: string; documentText: string }
): StatusBarController {
  slots.language.text = init.languageLabel;
  const all: readonly StatusBarSlot[] = [slots.caret, slots.eol, slots.language, slots.count];

  const controller: StatusBarController = {
    update({ caret, eol, selectedChars }) {
      slots.caret.text = text.formatCaretPosition(caret, selectedChars);
      slots.eol.text = formatEol(eol);
    },
    updateCount(documentText) {
      slots.count.text = text.formatDocumentStats(documentText);
    },
    show() {
      for (const slot of all) {
        slot.show();
      }
    },
    hide() {
      for (const slot of all) {
        slot.hide();
      }
    },
    dispose() {
      for (const slot of all) {
        slot.dispose();
      }
    },
  };

  controller.update(init.view);
  controller.updateCount(init.documentText);
  return controller;
}
