// Shared admission test for the changed-range-bounded StateFields — any field that
// recomputes only a WINDOW around the change and reuses its records outside it, whether
// that window is a block's blank-line-delimited run or the changed lines plus a neighbour.
// Every such field assumes a block's identity can only change from WITHIN the window it
// recomputed. Markdown block boundaries are NOT stable under edits (an unclosed fence
// swallows the blocks below it, un-listing re-contexts a nested `  # h`, …), so
// `boundedRebuildPlan` (below) tells each field either to rebuild in full or to add the
// REPARSED SPAN — the top-level blocks the parser did not reuse at their mapped position,
// read off the tree by reparsed-span.ts — to its own window. The tree is the single source
// of structural truth; no line regex guesses at it. Consumers call `boundedRebuildPlan`
// rather than either of its terms or a hand-rolled predicate; `git grep boundedRebuildPlan
// src/` is the live consumer list, and no count is kept here because a count goes stale
// the next time a field is added.
//
// Fenced-code collapse composes the shared frontier predicate with its own structural
// predicate; see `fencedCollapseSpec.docChangePlan`.
//
// The span is memoised per Transaction (reparsed-span.ts): in @codemirror/state 6.6.x
// CodeMirror hands the SAME Transaction to every StateField.update() in one dispatch, so
// every consumer shares ONE walk. It is a pure function of `tr`, so a future CM that cloned
// the transaction per field would only lose the sharing, not change a verdict.

import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState, Transaction } from "@codemirror/state";
import type { Interval } from "./bounded-recompute.js";
import { isLocalEdit, narrowedReparsedSpan, reparsedBlockSpan } from "./reparsed-span.js";

/** A Markdown blank line — the block separator the up/down walk stops at — is one
 *  containing ONLY ASCII spaces / tabs (CommonMark), the set the Lezer parser
 *  treats as insignificant at a block boundary (verified: a space-only line splits
 *  `foo` / `bar\n===` into a Paragraph + a SetextHeading). It deliberately EXCLUDES
 *  U+000B / U+000C / NBSP and every other Unicode space, which the parser keeps as
 *  significant paragraph content (mirrors image-field.ts's `trimAsciiWs`): a line
 *  whose only char is one of those is NOT a boundary, and stopping the walk there
 *  would drop the marker line of a Setext block that spans it → under-recompute.
 *  The common case is a truly-empty line (`""`). */
function isBlankLine(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

// ---------------------------------------------------------------------------
// TABLE-DELIM inputs — mirrors of @lezer/markdown's own table-formation tests, used by the
// fenced-code collapse guard's `topLevelBoundaryRisk` (the bounded block fields read table
// structure off the tree through `boundedRebuildPlan` instead)
// (`hasPipe`, `delimiterLine`, `parseRow`). A GFM `Table` exists in that parser iff a leaf
// block's first line has an unescaped pipe, a following line is delimiter-shaped, and the
// two lines' `parseRow` cell counts agree — via `TableParser.nextLine` for the ordinary
// case and via `endLeaf` for a paragraph split by a pipe line.
//
// ⚠️ A per-line DELTA is sound only where the parser's verdict is a pure function of the ONE
// line that changed. For a DELIMITER-SHAPED line it is NOT — at EITHER call site, and for a
// reason no mirror of that line can carry:
//   - `TableParser.nextLine` reaches `delimiterLine` only behind its own
//     `line.next == 45 || line.next == 58 || line.next == 124` gate ('-' ':' '|'), where
//     `line.next` is the first char past the CONTAINER prefix and lezer's `skipSpace`
//     advances over charCodes 32/9 ONLY. `delimiterLine`'s `\s` also accepts NBSP / U+3000 /
//     `\f` / `\v`, so a line the regex calls delimiter-shaped can be one the parser never
//     tests at all — the mirror flips where the parser does not, and vice versa.
//   - `endLeaf` runs `parseRow(cx, next, line.basePos)`: the PEEKED (delimiter) line measured
//     from the PRECEDING line's `basePos`. When the delimiter line is LESS indented than its
//     header — a lazy continuation at indent 0 under a list item at `basePos` 2 — the bytes
//     in `[0, basePos)` of that line are table CONTENT: not whitespace, so the offset
//     equivalence argued below does not hold, and not a container marker, so the caller's
//     container-marker alternation does not rescue it either. A one-character edit there deletes a whole `Table`.
// So `tableRowShapeChanged` RETREATS TO PRESENCE exactly there: a line that is
// delimiter-shaped on EITHER side of the edit always fires, no comparison attempted. That is
// affordable because the class this arm exists to keep bounded is table CELL BODY typing,
// and an ordinary cell row is not delimiter-shaped. ⚠️ "not delimiter-shaped" is a statement
// about ordinary content, NOT a guarantee: a row whose every cell is a bare dash run —
// `| - | - |` — does match the regex and so takes the presence path too. That is a perf
// edge, not a correctness one. The accepted cost is that editing a delimiter row itself
// always takes the full walk. ⚠️ Do NOT re-narrow this into a delta
// without a mirror that models EVERY start offset AND the `line.next` gate; the pre-2026-09-06
// four-fact delta looked sound and lost both classes above with every arm silent.
//
// The other two facts (`hasPipe`, `parseRow` cell count) ARE compared as a DELTA, and that
// comparison rests on a CROSS-ARM dependency that must not be silently removed: the parser
// starts them at `line.basePos` while these mirrors start at 0, which agrees exactly when
// `[0, basePos)` is whitespace. For a line whose prefix is a CONTAINER MARKER it does NOT
// agree (`> | b` counts 1 to the parser and 2 here, so `> | b` -> `> x | b` flips for the
// parser and not for the mirror), and that is harmless solely because the fenced field's
// `touchesStructural` container alternation `(?:^|\n)[ \t]*(?:[-*+]|\d{1,9}[.)]|>)`
// (fenced-code/fenced-code-collapse.ts) fires on every such line before its
// `topLevelBoundaryRisk` reaches this arm. ⚠️ Narrowing that alternation would make these
// mirrors unsound without touching them. Drift in any of this is caught by
// cm-lezer-table-internals-tripwire.test.ts.

/** Mirror of `hasPipe`: an unescaped `|` anywhere; `\` escapes the next character. */
function hasUnescapedPipe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const next = text.charCodeAt(i);
    if (next === 124 /* '|' */) {
      return true;
    }
    if (next === 92 /* '\' */) {
      i++;
    }
  }
  return false;
}

/** @lezer/markdown's `delimiterLine` regex, respelled to match the same lines. 1.7.0–1.8.2
 *  spelled it `/^[>\s]*\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?$/`, whose head overlaps the first
 *  cell's `\s*`, so a long indented non-delimiter line backtracked quadratically; this runs
 *  on every edited line. 1.8.3 respells it linearly (`(?:\s*>)*(?:\s*\|)?…`). Here the head
 *  takes all leading `>` / whitespace and the first cell starts at its optional `|`
 *  (whitespace before it is the head's, and `[>\s]*\s*` is `[>\s]*`).
 *  Equivalence with the installed regex is checked in cm-lezer-table-internals-tripwire. */
const TABLE_DELIMITER_LINE = /^[>\s]*(?:\|\s*)?:?-+:?\s*\|(?:\s*:?-+:?\s*\|)*(?:\s*:?-+:?\s*)?$/;

/** Is this line delimiter-SHAPED? One read of the raw text is enough: the regex opens with
 *  `[>\s]*` (upstream's `(?:\s*>)*(?:\s*\|)?` likewise), which absorbs any leading whitespace and `>` quote marker, so it answers the
 *  same for `endLeaf`'s raw `peekLine` and for `TableParser.nextLine`'s `line.pos`-onward
 *  text (`> |---|` is true either way). Only a LIST-MARKER prefix (`- |---|`) is false here
 *  while the parser, starting past the marker, sees `|---|` and says true; that value is
 *  carried by the caller's container alternation firing on such a line first (see the
 *  mirrors' header), so the pairing is
 *  no more self-contained than the `hasPipe`/`parseRow` offsets above.
 *  ⚠️ cm-lezer-table-internals-tripwire.test.ts goes red on any version bump (its version
 *  pin) and whenever the installed regex answers differently on its short-line corpus. A
 *  rewrite that matches the same short lines passes the corpus, so at each bump re-read
 *  upstream's regex and re-derive how each call site reads the line, rather than assuming
 *  one read. */
// Exported for tests.
export function isTableDelimiterShaped(text: string): boolean {
  return TABLE_DELIMITER_LINE.test(text);
}

/** Mirror of `parseRow`'s return value: cells split on unescaped `|`; a leading pipe opens
 *  no cell and a trailing pipe closes none; a run of only spaces/tabs is not content.
 *  Counting raw `|` characters instead would MISS `a | b` → `  | b`, which drops the count
 *  2 → 1 with the pipe count unchanged — a header edit that breaks a whole table. */
function tableRowCellCount(text: string): number {
  let count = 0;
  let first = true;
  let cellStart = -1;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const next = text.charCodeAt(i);
    if (next === 124 /* '|' */ && !esc) {
      if (!first || cellStart > -1) {
        count++;
      }
      first = false;
      cellStart = -1;
    } else if (esc || (next !== 32 && next !== 9)) {
      if (cellStart < 0) {
        cellStart = i;
      }
    }
    esc = !esc && next === 92 /* '\' */;
  }
  if (cellStart > -1) {
    count++;
  }
  return count;
}

/** The narrowed TABLE-DELIM arm — a HYBRID, for the reason spelled out in the mirrors' header
 *  above: PRESENCE on a delimiter-shaped line (neither the `line.next` gate nor `endLeaf`'s
 *  borrowed `basePos` is a function of that line alone), a DELTA on every other line (where
 *  the only offset dependency left is the whitespace one the caller's container alternation
 *  covers). Exported so the shape test can pin it directly. */
export function tableRowShapeChanged(oldText: string, newText: string): boolean {
  return (
    isTableDelimiterShaped(oldText) ||
    isTableDelimiterShaped(newText) ||
    hasUnescapedPipe(oldText) !== hasUnescapedPipe(newText) ||
    tableRowCellCount(oldText) !== tableRowCellCount(newText)
  );
}

/** The admission test every changed-range-bounded StateField applies on a docChanged
 *  transaction before it may reuse records. Evaluated in a fixed order:
 *   1. `frontierIncomplete(tr)` → "full": the published parse frontier moved in a way the
 *      kept records cannot follow (see below).
 *   2. A PARTIAL snapshot — either PUBLISHED tree shorter than its doc — → "full" unless
 *      the edit is local (`isLocalEdit`, reparsed-span.ts): its reparse stays inside its
 *      own top-level blocks, which match the old ones one-to-one in type and mapped extent.
 *      Spelled on the published lengths, deliberately NOT `syntaxTreeAvailable`: that reads
 *      the parse CONTEXT, which can report EOF while the published tree — the one every
 *      field walked — is still short.
 *   3. Otherwise `{ reparsed, descended }`, line-aligned, new-doc positions. On a partial
 *      snapshot `reparsed` is the reparsed top-level block span (`reparsedBlockSpan`) and
 *      `descended` is false. On a complete snapshot it is `narrowedReparsedSpan`: inside a
 *      top-level container whose type, mapped extent and first line are unchanged it narrows
 *      to the re-parsed children, and `descended` says it did. The field adds it to its own
 *      changed-range window; every block outside it is a witness whose subtree equals the old
 *      one (or an ancestor container whose first line and extent are unchanged), so its
 *      records stay right. A field that widens each change to its blank-line run may skip
 *      that widening when `descended`: the narrowed span already holds every changed line.
 *  The verdict is never "bounded with no span": a field that only checks `"full"` and drops
 *  `reparsed` is a type-visible choice at its call site.
 *
 *  Only spelling: test/build/frontier-gate-needs-structural-guard.test.ts pins it. Callers
 *  may OR their own extra risks IN FRONT of this (fold/index.ts adds a facet flip, the block
 *  fields a frontmatter move); what they must not do is take either term away. */
export function boundedRebuildPlan(
  tr: Transaction
): "full" | { reparsed: Interval; descended: boolean } {
  if (frontierIncomplete(tr)) {
    return "full";
  }
  const partialSnapshot =
    syntaxTree(tr.startState).length < tr.startState.doc.length ||
    syntaxTree(tr.state).length < tr.state.doc.length;
  if (partialSnapshot) {
    return isLocalEdit(tr) ? { reparsed: reparsedBlockSpan(tr), descended: false } : "full";
  }
  const narrowed = narrowedReparsedSpan(tr);
  return { reparsed: { from: narrowed.from, to: narrowed.to }, descended: narrowed.depth > 0 };
}

/** The frontier half of `boundedRebuildPlan`: true when the records a bounded field
 *  holds cannot be trusted outside the recomputed window because of the parse frontier.
 *
 *  Two frontiers are in play, and they diverge. The parse CONTEXT (`syntaxTreeAvailable`)
 *  is what an `ensureSyntaxTree` caller advances; the SNAPSHOT (`syntaxTree(state)`, the
 *  tree stored in the state) is what every field walked to build its records, and it is
 *  only replaced by the next transaction.
 *
 *  First test (G2, unchanged): the frontier is "complete" — bounded is fine — unless
 *   - `!syntaxTreeAvailable(tr.state, …)` — the post-edit parse has not reached the end, or
 *   - `syntaxTree(tr.startState).length < tr.startState.doc.length` — the records were
 *     built over a PARTIAL snapshot. Spelled on the snapshot, never as
 *     `syntaxTreeAvailable(tr.startState, …)`: after `ensureSyntaxTree` the context is
 *     already complete while the snapshot is still partial, so the context spelling stays
 *     false on exactly the transaction this clause exists for.
 *
 *  Second test, only when the first says "incomplete": did the published frontier only MAP
 *  through the edit? `syntaxTree(tr.state).length === tr.changes.mapPos(old length)`. On a
 *  document longer than the idle parser's reach (`viewport.to + 100 000`, beyond which the
 *  snapshot never completes on its own) the first test is true on EVERY keystroke, and
 *  without this test every bounded field re-walked the whole parsed prefix per keystroke
 *  (2026-12-12 audit: 36.7 ms/keystroke at the 50 % point of a 1 MB doc). When the frontier
 *  only mapped, the tree beyond the recomputed window is the old tree shifted by the edit,
 *  so the kept records — which already cover exactly that prefix — are still right.
 *   - Longer (`new > mapped`): the parser reached blocks the records never saw → full. This
 *     includes the first docChanged transaction after an `ensureSyntaxTree` context advance.
 *   - Shorter (`new < mapped`): a starved parse published LESS; a forward-only `>` test would
 *     keep records for blocks no longer in the tree → full.
 *   The verdict depends on the observed lengths, not on where the edit is: an insert exactly
 *  at the old snapshot end is usually full (the parse runs on to the next block), but it is
 *  bounded when the parse stops at the same mapped length.
 *   This test must not REPLACE the first: on a complete document an EOF append is
 *  old 11 / mapped 11 / new 12, so the comparison alone would send every keystroke at the
 *  end of a small document to a full rebuild.
 *
 *  ⚠️ No proof: soundness rests on how the upstream parser places its stop (a partial parse
 *  holds a leaf block whole or not at all — the "frontier pin" rows in
 *  test/webview/cm-structural-blocks.test.ts). The evidence is the differential oracle in
 *  test/webview/cm-frontier-mapped-oracle.test.ts. If it ever finds a counterexample, the
 *  fix is to rebuild from the start of the top-level blocks straddling the old and new
 *  frontier — not to patch this comparison.
 *
 *  What a partial snapshot admits. This test admits (i) the edits whose published frontier
 *  only mapped; before PERF-01 the paired line-regex term (SHAPE) let only the SHAPE-free
 *  ones among them through. `boundedRebuildPlan` widens that to (ii) any mapped-frontier edit that is local by `isLocalEdit`
 *  (reparsed-span.ts), structural characters and newlines included: its reparse stays
 *  inside its own top-level blocks, which the field recomputes anyway. Everything else on a
 *  partial snapshot — a spill into a neighbour, a type flip — is "full". So "partial parse
 *  → full fallback" now reads "partial parse → full unless local". The invariant is that
 *  bounded output equals a full rebuild over the SAME published tree, and converges after a
 *  later publication: the next tree-identity change full-rebuilds every field. It is not
 *  "the eventual full parse is unaffected" — text past the frontier can re-shape later
 *  (``` replacing `xx` there swallows a later heading), and the published snapshot simply
 *  holds no record for it yet. Evidence: the partial-snapshot and convergence rows in
 *  test/webview/cm-frontier-mapped-oracle.test.ts.
 *
 *  A selection-only transaction after `ensureSyntaxTree` self-heals without any of this:
 *  the tree identity changes with no doc change, which every bounded field already treats
 *  as "full".
 *
 *  Exported for fenced-code/fenced-code-collapse.ts only, which pairs it with its own
 *  narrower structural check. Any other bounded field calls `boundedRebuildPlan`;
 *  test/build/frontier-gate-needs-structural-guard.test.ts counts calls to this name. */
export function frontierIncomplete(tr: Transaction): boolean {
  const legacyIncomplete =
    !syntaxTreeAvailable(tr.state, tr.state.doc.length) ||
    syntaxTree(tr.startState).length < tr.startState.doc.length;
  return (
    legacyIncomplete &&
    syntaxTree(tr.state).length !== tr.changes.mapPos(syntaxTree(tr.startState).length)
  );
}

/** Expand [from,to] to the enclosing blank-line-delimited block: line-align, then
 *  walk out through contiguous non-blank lines in BOTH directions. A heading's
 *  gutter tag rides the FIRST line of its (possibly multi-line Setext) block, and
 *  a block's heading-ness can only change from WITHIN that same non-blank run — so
 *  the whole run is exactly the region a change can flip. The up-walk is load-
 *  bearing: a Setext underline (`===` / `---`) typed several lines BELOW its title
 *  turns the whole paragraph into a heading whose marker sits on the FIRST line, a
 *  case a naive ±1-line window (image-field.ts's single-line-image G1) would miss.
 *  The stop predicate is `isBlankLine` (ASCII space/tab only), matching the parser's
 *  block boundaries exactly: a whitespace-CONTAMINATED blank line still stops the
 *  walk, so a keystroke never over-expands across such a separator into unrelated
 *  blocks (which would resurrect the whole-doc cost this bounding removes). Reads
 *  post-edit `state`, so a merged/split block is measured at its new extent (a
 *  deleted blank line makes two former blocks one contiguous run the walk spans).
 *  Fold and callout cap both walks at the line containing the published tree end.
 *  Their collectors walk the published tree, and mapped-frontier admission keeps
 *  record coverage within the same mapped prefix. For edits beyond the cap, start
 *  the up-walk at the published edge so it can still include the boundary block
 *  without reading the intervening unparsed lines. The interval still includes
 *  the changed end's line. Inline formatting uses the full text run to decide
 *  how far to advance the parser. */
// Exported for tests: lines stepped over by `expandToEnclosingBlock`, cumulative (read a
// before/after difference).
export let __blankRunSteps = 0;

export function expandToEnclosingBlock(
  state: EditorState,
  from: number,
  to: number,
  scanTo = state.doc.length
): Interval {
  const doc = state.doc;
  const len = doc.length;
  let top = doc.lineAt(Math.max(0, Math.min(from, scanTo, len)));
  while (top.from > 0) {
    const prev = doc.lineAt(top.from - 1);
    __blankRunSteps++;
    if (isBlankLine(prev.text)) {
      break;
    }
    top = prev;
  }
  let bottom = doc.lineAt(Math.max(0, Math.min(to, len)));
  while (bottom.to < scanTo) {
    const next = doc.lineAt(bottom.to + 1);
    __blankRunSteps++;
    if (isBlankLine(next.text)) {
      break;
    }
    bottom = next;
  }
  return { from: top.from, to: bottom.to };
}

/** Each changed range of `tr`, expanded by `expandToEnclosingBlock` (capped at `scanTo`),
 *  for the fold and callout fields, in O(changed ranges + lines walked once). Two shortcuts,
 *  both giving the same union as expanding every range:
 *   - Changed ranges arrive in ascending order and an expansion's `to` grows with the
 *     range's, so a range inside the last expansion lies inside a union of whole
 *     blank-delimited runs that already holds its own run: it is skipped. N carets in one
 *     blank-free run would otherwise walk it N times (O(N²) line visits).
 *   - A range starting at or past `scanTo` expands to the run above the line holding
 *     `scanTo` (the up-walk starts there for every such range) and to its own end's line
 *     (the down-walk stops at `scanTo`). That top is walked once and reused, so N carets past
 *     a mapped partial frontier do not re-walk the published run each. */
export function expandChangedBlocks(tr: Transaction, scanTo: number): Interval[] {
  const state = tr.state;
  const doc = state.doc;
  const out: Interval[] = [];
  let last: Interval | null = null;
  let cappedTop: number | null = null;
  tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (last !== null && fromB >= last.from && toB <= last.to) {
      return;
    }
    if (fromB >= scanTo && cappedTop !== null) {
      const iv = { from: cappedTop, to: doc.lineAt(Math.min(toB, doc.length)).to };
      if (last !== null && last.from === cappedTop) {
        out[out.length - 1] = iv;
      } else {
        out.push(iv);
      }
      last = iv;
      return;
    }
    last = expandToEnclosingBlock(state, fromB, toB, scanTo);
    if (fromB >= scanTo) {
      cappedTop = last.from;
    }
    out.push(last);
  });
  return out;
}
