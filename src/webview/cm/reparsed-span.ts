// The reparsed top-level block span: per transaction, the span of top-level blocks in the
// new syntax tree that were NOT reused at their mapped position. A changed-range-bounded
// StateField adds it to its own recompute window (via `boundedRebuildPlan` in
// structural-guard.ts), so a block the edit re-shaped OUTSIDE that window is recomputed
// from the tree rather than guessed at from the changed line's text.
//
// Why a STRUCTURAL witness, not tree identity: lezer reuses unchanged top-level blocks as
// the same `Tree` objects, but not always — a doc ending in a list (`NotLast` rollback) and
// a blank-free run (the `findBlankLine` cut) re-parse structurally unchanged blocks. And no
// balancing wrapper before an edit is ever an old object, so any walk that proves identity
// from the document ends is O(n). So the walk goes OUTWARD from the changed ranges along the
// new tree's top-level siblings and stops, on each side, at the first witness:
//   - a top-level block that no change touches, counted from the START OF ITS FIRST LINE
//     (a block starts after its leading indent, but a tab inside it is measured from column
//     0, so an edit in that indent can re-shape the block without touching a byte of it),
//   - whose type matches the old top-level block at the inverse-mapped start, and
//   - whose start and end each map unambiguously (assoc -1 and +1 agree) onto it.
// Such a block's text is byte-identical to the old block's, and a top-level block's parse
// depends only on its own text and the Document context, so its subtree equals the old one.
// Contiguity — that nothing past a witness re-diverged — rests on @lezer/markdown deciding
// a block's extent from its own lines plus at most the next one. No proof: the evidence is
// the exactness oracle in test/webview/cm-reparsed-span.test.ts (span EQUALS a serialised-
// subtree reference on every single-char edit of SHAPE_CORPUS) and the consumer oracle in
// test/webview/cm-reparsed-span-consumer-oracle.test.ts. A future lezer that breaks either
// is a span bug to fix here, not an oracle to weaken.
//
// The span is one enclosing interval, so only its outermost changed positions are walked:
// backward from the lowest, forward from the highest. A walk from an inner range would cross
// the same edited blocks again and stop at the same witness. Cost: O(log n + blocks outside
// the outermost ranges up to the witnesses), and one inverse ChangeDesc per transaction;
// witness checks stay ≤ 8 on the bench fixture at 100 KB and 1 MB alike, and do not grow
// with the number of carets.
//
// Memoised per Transaction (WeakMap keyed on `tr`), like the guard it replaces: CodeMirror
// hands the same Transaction to every StateField.update() in one dispatch, so every
// bounded consumer shares one walk. A pure function of `tr`, so losing the sharing would
// only cost speed.

import { syntaxTree } from "@codemirror/language";
import type { ChangeDesc, Text, Transaction } from "@codemirror/state";
import type { Tree, TreeCursor } from "@lezer/common";

/** New-doc positions, LINE-ALIGNED: `from` is the start of its line and `to` the end of
 *  its line, so fold marks on an indented block's first line are covered. */
export type ReparsedSpan = { from: number; to: number };

// Exported for tests: witness checks made by the last uncached `reparsedBlockSpan` call.
export let __reparsedSpanSteps = 0;

/** Soundness point 1 of the plan: `node` (a top-level child of the new tree) is a block the
 *  edit provably left alone. */
function isWitness(tr: Transaction, inverse: ChangeDesc, oldTree: Tree, node: TreeCursor): boolean {
  __reparsedSpanSteps++;
  const changes = tr.changes;
  const o = inverse.mapPos(node.from, -1);
  if (changes.mapPos(o, -1) !== node.from || changes.mapPos(o, 1) !== node.from) {
    return false;
  }
  const old = oldTree.cursor();
  if (!old.childAfter(o) || old.from !== o || old.type !== node.type) {
    return false;
  }
  if (changes.touchesRange(tr.startState.doc.lineAt(old.from).from, old.to)) {
    return false;
  }
  return changes.mapPos(old.to, -1) === node.to && changes.mapPos(old.to, 1) === node.to;
}

const spanMemo = new WeakMap<Transaction, ReparsedSpan>();

/** The line-aligned interval from the nearest witness before the lowest changed position to
 *  the nearest witness after the highest one (both excluded), covering every changed range.
 *  Running out of siblings ends a walk; the span does NOT extend to 0 or to the published
 *  end on its own. */
export function reparsedBlockSpan(tr: Transaction): ReparsedSpan {
  const cached = spanMemo.get(tr);
  if (cached !== undefined) {
    return cached;
  }
  __reparsedSpanSteps = 0;
  const newTree = syntaxTree(tr.state);
  const oldTree = syntaxTree(tr.startState);
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    lo = Math.min(lo, fromB);
    hi = Math.max(hi, toB);
  });
  const first = lo;
  const last = hi;
  const inverse = tr.changes.invertedDesc;
  // Default cursor mode: transparent to the anonymous balancing wrappers, so these are the
  // Document's real top-level blocks.
  const back = newTree.cursor();
  if (back.childBefore(first)) {
    do {
      if (isWitness(tr, inverse, oldTree, back)) {
        break;
      }
      lo = Math.min(lo, back.from);
      hi = Math.max(hi, back.to);
    } while (back.prevSibling());
  }
  const fwd = newTree.cursor();
  if (fwd.childAfter(last)) {
    do {
      if (isWitness(tr, inverse, oldTree, fwd)) {
        break;
      }
      lo = Math.min(lo, fwd.from);
      hi = Math.max(hi, fwd.to);
    } while (fwd.nextSibling());
  }
  const span = lineAlign(tr, lo, hi);
  spanMemo.set(tr, span);
  return span;
}

function lineAlign(tr: Transaction, lo: number, hi: number): ReparsedSpan {
  const doc = tr.state.doc;
  return {
    from: doc.lineAt(Math.min(lo, doc.length)).from,
    to: doc.lineAt(Math.min(hi, doc.length)).to,
  };
}

interface OwnBlock {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

/** Top-level blocks of `tree` meeting `[from, to]`, endpoints included, appended to `out`
 *  unless `seen` already holds the block's start (a multi-range edit inside one block pairs
 *  it once). A block counts from the start of its first line, as in `isWitness`: an
 *  edit in its leading indent is the block's own edit. O(own blocks): enters at
 *  `childBefore(from)`, never scans the document. */
function collectOwnBlocks(
  tree: Tree,
  doc: Text,
  from: number,
  to: number,
  out: OwnBlock[],
  seen: Set<number>
): void {
  const c = tree.cursor();
  let ok = c.childBefore(from);
  if (ok) {
    // `childBefore` is the last block starting before `from`; an earlier one can only still
    // touch `from` if siblings abut, so step back while they do.
    while (c.prevSibling()) {
      if (c.to < from) {
        c.nextSibling();
        break;
      }
    }
    if (c.to < from) {
      ok = c.nextSibling();
    }
  } else {
    ok = c.firstChild();
  }
  for (; ok && doc.lineAt(c.from).from <= to; ok = c.nextSibling()) {
    if (c.to >= from && !seen.has(c.from)) {
      seen.add(c.from);
      out.push({ name: c.name, from: c.from, to: c.to });
    }
  }
}

/** The partial-snapshot locality test (plan, constraint reading (a)+(b)). True when the
 *  edit's reparse stays inside its own blocks:
 *   (a) the span is exactly the line-aligned union of the changed lines and the new
 *       top-level blocks meeting the changed ranges ("own blocks") — no neighbour pulled in;
 *   (b) the old top-level blocks meeting the old changed ranges match the new own blocks
 *       one-to-one: same type, and the mapped extent `[mapPos(old.from, -1),
 *       mapPos(old.to, 1)]` equals the new block's `[from, to]`.
 *  (b) is what rejects a spill whose neighbours are still witnesses: a fence that swallows
 *  the blocks after it keeps the span to itself, but its mapped old end no longer matches.
 *  Used only on partial snapshots (`boundedRebuildPlan`), after `frontierIncomplete`. */
export function isLocalEdit(tr: Transaction): boolean {
  const newTree = syntaxTree(tr.state);
  const oldTree = syntaxTree(tr.startState);
  const newOwn: OwnBlock[] = [];
  const oldOwn: OwnBlock[] = [];
  const newSeen = new Set<number>();
  const oldSeen = new Set<number>();
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    lo = Math.min(lo, fromB);
    hi = Math.max(hi, toB);
    collectOwnBlocks(newTree, tr.state.doc, fromB, toB, newOwn, newSeen);
    collectOwnBlocks(oldTree, tr.startState.doc, fromA, toA, oldOwn, oldSeen);
  });
  for (const b of newOwn) {
    lo = Math.min(lo, b.from);
    hi = Math.max(hi, b.to);
  }
  const own = lineAlign(tr, lo, hi);
  const span = reparsedBlockSpan(tr);
  if (span.from !== own.from || span.to !== own.to) {
    return false;
  }
  if (newOwn.length !== oldOwn.length) {
    return false;
  }
  return newOwn.every((n, i) => {
    const o = oldOwn[i] as OwnBlock;
    return (
      o.name === n.name &&
      tr.changes.mapPos(o.from, -1) === n.from &&
      tr.changes.mapPos(o.to, 1) === n.to
    );
  });
}
