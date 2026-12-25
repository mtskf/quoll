// A single line of the raw document: its content with the terminator stripped,
// the absolute offset of its first character, and whether a line terminator
// followed it (false only for the final line at EOF).
export type ScannedLine = {
  readonly content: string;
  readonly from: number;
  readonly terminated: boolean;
};

// The lines of the raw text with their absolute start offset, EXCLUDING the line
// terminator from each line's content. Handles LF / CRLF / lone-CR uniformly
// (`split("\n")` would leave a trailing "\r" on CRLF lines and hide real trailing
// whitespace). `lintMarkdown` is a raw-Markdown contract — a future host mirror
// may see CRLF even though the live webview is LF-internal — so EOL-robustness
// belongs here, shared by every line-oriented rule. ALWAYS ends with a
// terminator-less entry for the EOF line (which is empty when the document ends
// with a newline); line-oriented rules that care about that phantom must account
// for it. Lazy, so a caller can pause between lines or stop early.
export function* iterateLines(text: string): Generator<ScannedLine, void, undefined> {
  let from = 0;
  // The next terminator of each kind, searched for again only once passed:
  // otherwise a document without one kind is rescanned to its end on every line.
  let lf = text.indexOf("\n");
  let cr = text.indexOf("\r");
  while (lf !== -1 || cr !== -1) {
    const end = lf === -1 || (cr !== -1 && cr < lf) ? cr : lf;
    yield { content: text.slice(from, end), from, terminated: true };
    from = end + (end === cr && lf === cr + 1 ? 2 : 1); // consume CRLF as one terminator
    if (lf !== -1 && lf < from) {
      lf = text.indexOf("\n", from);
    }
    if (cr !== -1 && cr < from) {
      cr = text.indexOf("\r", from);
    }
  }
  yield { content: text.slice(from), from, terminated: false }; // final line (no terminator)
}

/** `iterateLines` as an array. */
export function scanLines(text: string): ScannedLine[] {
  return [...iterateLines(text)];
}
