import { FENCE_LINE } from "../../../markdown/frontmatter.js";
import { iterateLines, type ScannedLine } from "./line-scan.js";
import { type Steps, UNITS_PER_STEP } from "./steps.js";

// Offset where body content begins after a file-leading YAML frontmatter block,
// or 0 when the document has none. The lint engine slices this prefix off before
// parsing so frontmatter YAML never lints as Markdown (markdownlint excludes
// front matter by default; without this a `# comment` line parses as an
// ATXHeading, and trailing spaces / double blanks inside the block get flagged).
//
// Detection mirrors the webview widget detector: opener
// at doc start, close at the first subsequent bare `---` line — single-sourced on
// the `FENCE_LINE` predicate. Line splitting is delegated to `iterateLines`, so
// LF / CRLF / lone-CR are handled uniformly and the returned offset lands on the
// first byte AFTER the closer's line terminator. No closer → not frontmatter per
// CommonMark (a leading `---` is a thematic break + prose), so we return 0 and the
// whole document lints normally.
export function* leadingFrontmatterBodyStart(raw: string): Steps<number> {
  let opened = false;
  let closed = false;
  let scanned = 0;
  for (const { content, from } of iterateLines(raw)) {
    if (++scanned % UNITS_PER_STEP === 0) {
      yield;
    }
    if (closed) {
      return from; // the line after the closer
    }
    const isFence = FENCE_LINE.test(content);
    if (opened) {
      closed = isFence;
    } else if (isFence) {
      opened = true;
    } else {
      return 0; // the first line is not a fence: no need to read further
    }
  }
  // Out of lines: the closer was the last one (empty body after it), or there
  // was no closer → not frontmatter.
  return closed ? raw.length : 0;
}

// The content lines of a file-leading YAML frontmatter block: the lines STRICTLY
// BETWEEN the opener (line 0) and the first subsequent `---` fence line. `block`
// is the sliced leading frontmatter (`raw.slice(0, leadingFrontmatterBodyStart)`)
// and starts at document offset 0, so each returned line's `from` is already an
// absolute document offset. Returns `[]` when the block has no closer or no
// content between the fences. This confines all fence (`FENCE_LINE`) knowledge to
// this module so the frontmatter lint RULE stays free of any `src/markdown/`
// import — it receives only content lines to classify.
export function* frontmatterContentLines(block: string): Steps<ScannedLine[]> {
  const content: ScannedLine[] = [];
  let opened = false;
  let scanned = 0;
  for (const line of iterateLines(block)) {
    if (++scanned % UNITS_PER_STEP === 0) {
      yield;
    }
    if (!opened) {
      opened = true; // the opener
    } else if (FENCE_LINE.test(line.content)) {
      return content;
    } else {
      content.push(line);
    }
  }
  return []; // no closer in the block
}
