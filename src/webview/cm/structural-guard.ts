// Shared Markdown "structural reparse" guard for the changed-range-bounded
// StateFields — any field that recomputes only a WINDOW around the change and
// reuses its records outside it, whether that window is a block's blank-line-
// delimited run or the changed lines plus a neighbour. Every such field assumes a
// block's identity can only change from WITHIN the window it recomputed. Markdown
// block boundaries are NOT stable under edits, so `touchesStructuralReparse` is
// the SOUND over-approximation that routes an edit which could re-shape a boundary
// OUTSIDE that window to a FULL rebuild. Consumers import the PAIRED admission
// test `requiresFullBoundedRebuild` (below) rather than either term on its own or
// a hand-rolled predicate; `git grep requiresFullBoundedRebuild src/` is the live
// consumer list, and no count is kept here because a count goes stale the next time
// a field is added.
//
// Fenced-code collapse composes the shared frontier predicate with its own structural
// predicate; see `fencedCollapseSpec.docChangePlan`.
//
// The dual old/new line-slice scan is memoised per Transaction (a WeakMap keyed
// on `tr`): in @codemirror/state 6.6.x CodeMirror hands the SAME Transaction to
// every StateField.update() in one dispatch, so every consumer of this predicate
// shares ONE scan. The WeakMap holds `tr` weakly (entries GC with the
// transaction — no eviction, no leak). The sharing is an efficiency win, not a
// correctness dependency: `touchesStructuralReparse` is a pure function of `tr`,
// so if a future CM ever cloned the transaction per field, each field would just
// recompute the same verdict — result unchanged, only the sharing lost.

import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState, Transaction } from "@codemirror/state";
import type { Interval } from "./bounded-recompute.js";
import { linkReferenceRisk } from "./link-reference-risk.js";

/** SHAPE over-approximation for a structural reparse — the fenced field's proven
 *  `STRUCTURAL` regex (`fenced-code-collapse.ts`, the #63 precedent: fence delimiters,
 *  list/blockquote container markers, HTML block openers + the unanchored type-1/2/3/5
 *  terminators) PLUS three alternations the fenced field deliberately omits because they
 *  cannot affect FENCE grouping but DO re-shape the block-window consumers' blocks:
 *   - ATX-heading alt `#{1,6}(?:[ \t]|$)`: an in-place single-line edit `x q`→`# q` makes
 *     a heading interrupt a lazy continuation, closing a list and flipping a far `  # h`
 *     from ListItem to Document (Fable parser-verified, Conf 95). NEWLINE-DELTA below does
 *     NOT cover this single-line case, so the alt is a soundness requirement here.
 *   - underscore thematic-break alt `(?:_[ \t]*){3,}`: `___` opens a thematic break that
 *     terminates a preceding paragraph/list run. The `-`/`*` thematic forms are already
 *     caught by the container-marker alt, so only `_` needs adding.
 *   - Setext-underline alt `=+[ \t]*(?:\n|$)`: typing into a `===` line flips a whole run
 *     between SetextHeading and Table/Paragraph, and no other arm sees it — the line has no
 *     pipe, no newline, no `>`, no blank flip, no indent change (bounded-exhaustive oracle
 *     finding, cm-structural-guard-exhaustive.test.ts). ⚠️ `STRUCTURAL` has NO `m` flag, so a
 *     line end MUST be spelled `(?:\n|$)` — writing `$` anchors to end-of-STRING and silently
 *     matches almost nothing.
 *  Link references need more than a changed-line SHAPE alt: labels/destinations/titles
 *  may reach later lines. The LINK-REFERENCE arm below scans their nonblank prefix.
 *  Every marker alternation's indent bound is `[ \t]*`, NOT CommonMark's top-level `{0,3}`:
 *  a line's legal marker indent is relative to its CONTAINER's content indent, and inside a
 *  nested list `    # h` IS a real heading — a line-in-isolation regex cannot see the
 *  container, so it must not assume the top-level bound (the container-marker alt already
 *  used `[ \t]*`; the fence / HTML-open / ATX / underscore alts now match it). Both this and
 *  the Setext alt were found by the same bounded-exhaustive oracle: it is a DELIBERATE
 *  conservative regression (a `#`/`` ``` ``/`<tag>`/`___` line indented 4+, or any `===`
 *  line, now full-rebuilds even inside a fenced or indented code block) accepted because no
 *  line-in-isolation regex can tell such a line apart from a real container-relative marker.
 *  Purely syntactic: a false match only costs a full rebuild (speed), never correctness. */
const STRUCTURAL =
  /(?:^|\n)[ \t]*(?:`{3,}|~{3,})|(?:^|\n)[ \t]*(?:[-*+]|\d{1,9}[.)]|>)|(?:^|\n)[ \t]*<[/!?A-Za-z]|<\/(?:script|pre|style|textarea)>|-->|\?>|\]\]>|(?:^|\n)[ \t]*#{1,6}(?:[ \t]|$)|(?:^|\n)[ \t]*(?:_[ \t]*){3,}|(?:^|\n)[ \t]*=+[ \t]*(?:\n|$)/i;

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
// TABLE-DELIM inputs — mirrors of @lezer/markdown's own table-formation tests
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
//     equivalence argued below does not hold, and not a container marker, so SHAPE does not
//     rescue it either. A one-character edit there deletes a whole `Table`.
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
// parser and not for the mirror), and that is harmless solely because SHAPE's container
// alternation `(?:^|\n)[ \t]*(?:[-*+]|\d{1,9}[.)]|>)` fires on every such line before this
// arm is reached. ⚠️ Narrowing SHAPE's container alternation would make these mirrors unsound
// without touching them; see the SHAPE follow-up entry in TODO.md. Drift in any of this is
// caught by cm-lezer-table-internals-tripwire.test.ts; the arm's overall soundness is
// measured by cm-structural-guard-exhaustive.test.ts.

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
 *  carried by SHAPE's container alternation firing on such a line first, so the pairing is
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
 *  the only offset dependency left is the whitespace one SHAPE's container alternation
 *  covers). Exported so the shape test can pin it directly. */
export function tableRowShapeChanged(oldText: string, newText: string): boolean {
  return (
    isTableDelimiterShaped(oldText) ||
    isTableDelimiterShaped(newText) ||
    hasUnescapedPipe(oldText) !== hasUnescapedPipe(newText) ||
    tableRowCellCount(oldText) !== tableRowCellCount(newText)
  );
}

/** SOUND syntactic over-approximation of "this edit could trigger a STRUCTURAL REPARSE
 *  that re-shapes a block boundary OUTSIDE the changed window". Some consumers bound their
 *  keystroke recompute to the changed blank-line-delimited run (`expandToEnclosingBlock`);
 *  others bound it to the changed lines plus a neighbour. Either way, the field assumes a
 *  block's identity can only change from WITHIN the window it recomputed. Markdown block
 *  boundaries are NOT stable under edits, so that assumption
 *  can strand/miss a fold chevron: an unclosed ``` fence swallows the blocks below it; a
 *  `<!DOCTYPE …>` type-4 HTML declaration swallows until its `>`; un-listing (`- a`→`a`)
 *  re-contexts a nested `  # h` to top-level; etc. When this fires, the field falls back to
 *  a FULL rebuild so a structural edit never leaves a stranded/missing chevron.
 *
 *  Mirrors the fenced field's guard (`touchesStructural` dual old/new line-expanded slice
 *  scan + `topLevelBoundaryRisk`'s newline/`>`/blank/indent/reference arms), with
 *  NO `insideBlock` gate: unlike the fenced field, this guard does not scope a trigger
 *  against a consumer's own reused per-block record, so ANY top-level structural trigger
 *  ⇒ full rebuild regardless of whether a given consumer holds reusable records at all.
 *  Fires when, for ANY changed range, ANY arm matches:
 *   - SHAPE — STRUCTURAL matches the OLD or NEW line-expanded slice.
 *   - NEWLINE-DELTA — the edit inserts or deletes a `\n`. A multi-line interior edit can
 *     promote/demote a FAR heading or terminate an enclosing list while its endpoints stay
 *     shapeless (endpoint-only SHAPE/blank/indent checks miss it). Cost is Enter/paste/
 *     line-delete only — single-char prose typing never trips it.
 *   - GT-DELTA — the edit adds or removes a `>`. A bare `>` terminates a type-4
 *     `<!DOCTYPE …>` declaration (a same-line, non-newline, non-shape edit that SHAPE and
 *     the other arms all miss); keying on the `>` being ADDED/REMOVED (not merely present)
 *     keeps it narrow (mirrors the fenced field's cycle-5 type-4 rationale).
 *   - LINK-REFERENCE — a possible container-relative `[` leaf start occurs at/before
 *     the changed line in its nonblank run on either side. Forming/dissolving a
 *     definition ends/extends a leaf, changing lazy list continuation and far block
 *     containment. Unlike a line-start SHAPE
 *     alt, this covers edits in multi-line labels, destinations and titles (see
 *     link-reference-risk.ts); NEWLINE-DELTA/BLANK-FLIP/INDENT cover boundary moves.
 *     Ordinary line-start links, malformed prefixes and code over-trigger, costing
 *     a full walk.
 *   - TABLE-DELIM — the changed line's TABLE SHAPE flips (`tableRowShapeChanged`). A HYBRID:
 *     PRESENCE on a line that is delimiter-shaped on either side (raw or `[ \t]`-stripped),
 *     because two of the parser's inputs there — `nextLine`'s `line.next` gate and
 *     `endLeaf`'s borrowed `basePos` — are not functions of that line; a DELTA on its
 *     unescaped-pipe presence and `parseRow` cell count everywhere else. Those are the facts
 *     @lezer/markdown forms a `Table` from, at both of its call sites, so a delimiter
 *     completing/breaking or a header losing a cell — which can CLOSE an enclosing list,
 *     re-shaping a boundary OUTSIDE the changed run — always fires, while typing inside a
 *     cell does not.
 *   - BLANK-FLIP — the changed line's blankness flips old↔new (single-line, since
 *     NEWLINE-DELTA already caught every multi-line edit). A blank line terminates a
 *     paragraph / loose list / type-6/7 HTML block between a far heading and its context.
 *   - INDENT-DELTA — the changed line's leading-whitespace prefix differs old↔new
 *     (single-line). `  x`→`x` flips whether an intervening run continues an enclosing
 *     loose list item, flipping a far `  # h` between list-content and top-level.
 *  On a non-docChanged transaction `iterChangedRanges` yields nothing → returns false.
 *
 *  SOUND over-approximation: false full-rebuilds only cost speed; UNDER-triggering would be
 *  unsound (a stranded chevron). ACCEPTED over-approximation (perf, not soundness): SHAPE is
 *  presence-based, so editing the BODY of a line that already starts with a marker
 *  (`- item`→`- itemx`) trips a full rebuild even though structure is unchanged. TABLE-DELIM
 *  is only PARTLY presence-based — it was wholly so, until the bounded-exhaustive oracle
 *  existed to prove a per-line delta sound off the delimiter row — so typing inside a table
 *  cell stays on the bounded path while editing a delimiter row does not.
 *  ⚠️ Do NOT "simplify" a DELTA clause with an over-approximating predicate the way a
 *  PRESENCE test may be: pinning both sides of a comparison to `true` erases the flip it
 *  exists to detect, turning a cheap false positive into a missed rebuild.
 *  Performance numbers and consumer-specific costs: .claude/docs/PERF.md.
 *  Exported so the negative-assertion tests can call it directly (pinning that plain
 *  prose typing stays on the bounded hot path).
 *  Memoised per Transaction so every consumer shares one dual-slice scan per
 *  dispatch (one scan per dispatch under CM 6.6.x). */
const structuralMemo = new WeakMap<Transaction, boolean>();
// Exported for tests.
export function touchesStructuralReparse(tr: Transaction): boolean {
  const cached = structuralMemo.get(tr);
  if (cached !== undefined) {
    return cached;
  }
  let hit = false;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (hit) {
      return;
    }
    const oldSlice = tr.startState.doc.sliceString(
      tr.startState.doc.lineAt(fromA).from,
      tr.startState.doc.lineAt(toA).to
    );
    const newSlice = tr.state.doc.sliceString(
      tr.state.doc.lineAt(fromB).from,
      tr.state.doc.lineAt(toB).to
    );
    if (STRUCTURAL.test(oldSlice) || STRUCTURAL.test(newSlice)) {
      hit = true;
      return;
    }
    const insertedText = tr.state.doc.sliceString(fromB, toB);
    const deletedText = tr.startState.doc.sliceString(fromA, toA);
    if (insertedText.includes("\n") || deletedText.includes("\n")) {
      hit = true;
      return;
    }
    if (insertedText.includes(">") || deletedText.includes(">")) {
      hit = true;
      return;
    }
    // Past this point the change is confined to ONE line on each side — neither the
    // inserted nor the deleted text contains a `\n` (NEWLINE-DELTA returned above) — so
    // `fromA..toA` and `fromB..toB` each sit inside a single line. The comparisons below
    // depend on that; LINK-REFERENCE also reads the preceding nonblank lines.
    const oldLine = tr.startState.doc.lineAt(fromA);
    const newLine = tr.state.doc.lineAt(fromB);
    if (linkReferenceRisk(tr.startState, fromA) || linkReferenceRisk(tr.state, fromB)) {
      hit = true;
      return;
    }
    // TABLE-DELIM — the per-line facts lezer forms a `Table` from (see the mirrors above).
    // Completing or breaking a delimiter row, or changing a header's cell count, makes a
    // `Table` appear or vanish and can CLOSE an enclosing list — re-shaping block structure
    // OUTSIDE the changed run, which SHAPE and the other arms all miss. Keying on the DELTA
    // of pipe presence and cell count, rather than on the mere PRESENCE of a `|` on the
    // line, is what keeps typing inside a table cell — `tableBlockField`'s own primary
    // scenario — on the bounded path; the delimiter ROW itself stays on presence.
    if (tableRowShapeChanged(oldLine.text, newLine.text)) {
      hit = true;
      return;
    }
    if (isBlankLine(oldLine.text) !== isBlankLine(newLine.text)) {
      hit = true;
      return;
    }
    const oldIndent = /^[ \t]*/.exec(oldLine.text)?.[0] ?? "";
    const newIndent = /^[ \t]*/.exec(newLine.text)?.[0] ?? "";
    if (oldIndent !== newIndent) {
      hit = true;
    }
  });
  structuralMemo.set(tr, hit);
  return hit;
}

/** The admission test every changed-range-bounded StateField applies on a docChanged
 *  transaction before it may reuse records: take the FULL rebuild when either the edit
 *  could re-shape a block boundary outside the recomputed window (`touchesStructuralReparse`
 *  — see above), or the published parse frontier moved in a way the kept records cannot
 *  follow (`frontierIncomplete` — see below).
 *
 *  The two terms answer DIFFERENT questions and neither implies the other: a structural
 *  reparse happens with a COMPLETE frontier, and a starved frontier happens on edits with
 *  no structural shape at all. Spelling them out per field is what let two fields ship with
 *  only the second — so this is the only spelling, and
 *  test/build/frontier-gate-needs-structural-guard.test.ts is what keeps it that way.
 *
 *  Callers may OR their own extra risks IN FRONT of this (fold/index.ts adds a facet flip);
 *  what they must not do is take either term away. */
export function requiresFullBoundedRebuild(tr: Transaction): boolean {
  return touchesStructuralReparse(tr) || frontierIncomplete(tr);
}

/** The frontier half of `requiresFullBoundedRebuild`: true when the records a bounded field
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
 *  A selection-only transaction after `ensureSyntaxTree` self-heals without any of this:
 *  the tree identity changes with no doc change, which every bounded field already treats
 *  as "full".
 *
 *  Exported for fenced-code/fenced-code-collapse.ts only, which pairs it with its own
 *  narrower structural check. Any other bounded field calls `requiresFullBoundedRebuild`;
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
    if (isBlankLine(prev.text)) {
      break;
    }
    top = prev;
  }
  let bottom = doc.lineAt(Math.max(0, Math.min(to, len)));
  while (bottom.to < scanTo) {
    const next = doc.lineAt(bottom.to + 1);
    if (isBlankLine(next.text)) {
      break;
    }
    bottom = next;
  }
  return { from: top.from, to: bottom.to };
}
