import {
  classifyDocument,
  collectUntouched,
  type Range,
  type UntouchedRanges,
} from "../../../../markdown/format/segment.js";
import { t } from "../../../l10n.js";
import { iterateLines } from "../line-scan.js";
import { type Steps, UNITS_PER_STEP, walkTree } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// Trailing whitespace run at the end of a line's content (terminator stripped).
// The lookbehind keeps a long run inside the line linear: without it the match is
// retried from every character of the run.
const TRAILING_WS = /(?<![ \t])[ \t]+$/;
// True when the line has at least one non-whitespace character.
const HAS_CONTENT = /\S/;

type Candidate = { lineFrom: number; from: number; to: number; ws: string };

// MD009-equivalent: flag trailing whitespace on a content line. Exempts the
// Markdown hard line break (exactly two trailing spaces, no tab) so intentional
// `text  \n` breaks are not false-flagged. Whitespace-only (blank) lines are NOT
// this rule's concern (and a mark over an empty line would be invisible), so
// they are skipped. The range covers the trailing whitespace itself (always >= 1
// char, so the underline is visible).
//
// Whitespace Format Document leaves byte-untouched is content, not a finding,
// so it is exempt too — otherwise the fix would rewrite a code block, or delete
// the space after a literal `\` and turn it into a hard break:
// - any line of a protected block (frontmatter, code, HTML / comment /
//   processing-instruction block) and the whitespace inside a multi-line literal
//   inline span (inline code, raw HTML, comment, processing instruction, link
//   title) — the same nodes Format Document leaves alone (`collectUntouched`);
// - a run directly after an odd number of backslashes.
// Table rows stay in scope: GFM trims cell content, so the trim is inert there.
export const noTrailingSpaces: LintRule = function* (ctx: LintContext): Steps<LintDiagnostic[]> {
  const candidates: Candidate[] = [];
  let scanned = 0;
  for (const { content, from, terminated } of iterateLines(ctx.text)) {
    if (++scanned % UNITS_PER_STEP === 0) {
      yield;
    }
    const match = TRAILING_WS.exec(content);
    if (match === null || !HAS_CONTENT.test(content)) {
      continue;
    }
    // match[0] is the matched trailing-whitespace run (present whenever match is non-null).
    const ws = match[0];
    // A Markdown hard line break is exactly two trailing spaces on a TERMINATED
    // line (it needs a following line to break to). Two spaces at EOF (no
    // terminator) are just trailing whitespace, so they ARE flagged.
    //
    // Hard-break policy for 3+ trailing spaces (decided 2026-06-27): CommonMark
    // treats TWO-OR-MORE trailing spaces as a valid hard break, so a 3+-space
    // run is a *non-idiomatic* hard break, not strictly malformed. We still
    // treat it as ACCIDENTAL: only the canonical exactly-two form is exempt
    // (matches markdownlint MD009's `br_spaces: 2` default — counts ≠ 2 are
    // flagged). Consequently the opt-in autofix below deletes the whole run
    // rather than trimming it to two. Full removal — NOT trim-to-two — is the
    // deliberate choice: trim-to-two would silently CEMENT a hard break from
    // whitespace that was probably accidental, and (worse) the result is then
    // exempt from re-linting, so the unwanted invisible `<br>` could never be
    // surfaced again. An author who genuinely wanted a break re-adds `  ` or a
    // trailing `\` after the explicit, opt-in fix; that recourse is cheap and
    // visible, whereas a silently-created break is not. See SPEC.md "lint" and
    // LEARNING.md for the full rationale and the rejected alternatives.
    const isHardBreak = terminated && ws === "  ";
    if (isHardBreak || endsWithOddBackslashes(content, match.index)) {
      continue;
    }
    candidates.push({ lineFrom: from, from: from + match.index, to: from + content.length, ws });
  }
  if (candidates.length === 0) {
    return []; // the common case: no classification walk at all
  }

  const { protectedRanges, literalSpans } = yield* collectUntouchedSteps(ctx);
  // Candidates arrive in document order, so each test is a forward cursor.
  const inProtected = intersects(protectedRanges);
  const inLiteral = intersects(literalSpans);
  const diagnostics: LintDiagnostic[] = [];
  for (const { lineFrom, from, to, ws } of candidates) {
    yield;
    if (inProtected(lineFrom, to) || inLiteral(from, to)) {
      continue;
    }
    diagnostics.push({
      from,
      to, // end of content, before the terminator
      severity: "warning",
      code: "no-trailing-spaces",
      message: ws.includes("\t")
        ? t("Trailing whitespace includes a tab; remove it.")
        : ws.length === 1
          ? t("Trailing whitespace ({0} space); remove it.", 1)
          : t("Trailing whitespace ({0} spaces); remove it.", ws.length),
      // Opt-in autofix: deleting the trailing-whitespace run trims the line.
      // Applied ONLY by the explicit applyLintFixAtSelection command (Mod-.),
      // which re-lints fresh before applying — never automatically. Same range
      // as the underline so the squiggle and its fix describe the same bytes.
      fix: { from, to, insert: "" },
    });
  }
  return diagnostics;
};

// True when `text` before `end` ends with an odd number of backslashes, i.e. the
// last one is not itself escaped.
function endsWithOddBackslashes(text: string, end: number): boolean {
  let i = end;
  while (i > 0 && text[i - 1] === "\\") {
    i -= 1;
  }
  return (end - i) % 2 === 1;
}

// Protected ranges and multi-line literal spans in raw-text offsets. The live
// webview text is LF-only, so the lint tree is reused and nothing is re-parsed
// (it comes from the editor's GFM parser; the protected / literal node names are
// the same @lezer/markdown nodes `classifyDocument` looks for). Tables are not
// entered, as there: a cell is one line, so it holds no multi-line span.
// `classifyDocument`'s parser splits lines on "\n" only, so raw CRLF / lone-CR
// text (the engine's raw-Markdown contract) is LF-normalised and re-parsed, and
// the ranges are mapped back — in one go, not in steps, since the live webview
// never gets here. The engine slices frontmatter off before body rules run, so
// frontmatter detection is off: a body opening with a `---` line (a thematic break
// after the real frontmatter) is not frontmatter.
function* collectUntouchedSteps(ctx: LintContext): Steps<UntouchedRanges> {
  if (!ctx.text.includes("\r")) {
    const found: UntouchedRanges = { protectedRanges: [], literalSpans: [] };
    yield* walkTree(ctx.tree, (node) =>
      node.name === "Table" || collectUntouched(node, ctx.text, found) ? false : undefined
    );
    return found;
  }
  // LF-text offset of each "\n" that replaced a two-char CRLF.
  const crlfAt: number[] = [];
  const lf = ctx.text.replace(/\r\n?/g, (eol, rawOffset: number) => {
    if (eol.length === 2) {
      crlfAt.push(rawOffset - crlfAt.length);
    }
    return "\n";
  });
  // Each CRLF before `offset` is one raw char longer than its "\n".
  const toRaw = (offset: number): number => {
    let lo = 0;
    let hi = crlfAt.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (crlfAt[mid] < offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return offset + lo;
  };
  const mapBack = (ranges: Range[]): Range[] =>
    ranges.map((r) => ({ from: toRaw(r.from), to: toRaw(r.to) }));
  const { protectedRanges, literalSpans } = classifyDocument(lf, { detectFrontmatter: false });
  return { protectedRanges: mapBack(protectedRanges), literalSpans: mapBack(literalSpans) };
}

// A [from, to) intersection test against `ranges` (any order, may overlap) for
// queries with non-decreasing `from`: one forward cursor instead of a rescan per
// line, which goes quadratic on a large document full of trailing whitespace.
function intersects(ranges: readonly Range[]): (from: number, to: number) => boolean {
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  let next = 0;
  return (from, to) => {
    while (next < sorted.length && sorted[next].to <= from) {
      next += 1;
    }
    // Every later range starts at or after this one, so if it starts past the
    // query, none can reach it.
    const head = sorted[next];
    return head !== undefined && head.from < to;
  };
}
