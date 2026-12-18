// The reparsed top-level block span: per transaction, the span of top-level blocks in the
// new syntax tree that were NOT reused at their mapped position. A changed-range-bounded
// StateField adds it to its own recompute window (via `boundedRebuildPlan` in
// structural-guard.ts), so a block the edit re-shaped OUTSIDE that window is recomputed
// from the tree rather than guessed at from the changed line's text. On a complete
// snapshot `narrowedReparsedSpan` (below) narrows it inside an unchanged container.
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
import type { SyntaxNode, Tree, TreeCursor } from "@lezer/common";

/** New-doc positions, LINE-ALIGNED: `from` is the start of its line and `to` the end of
 *  its line, so fold marks on an indented block's first line are covered. */
export type ReparsedSpan = { from: number; to: number };

// Exported for tests: witness checks made by the last uncached `reparsedBlockSpan` call.
export let __reparsedSpanSteps = 0;

/** Soundness point 1 of the plan: `node` (a child of a new-tree parent whose old counterpart
 *  is `oldParent` — the Document at the top level) is a block the edit provably left alone. */
function isWitness(tr: Transaction, m: Mapper, oldParent: SyntaxNode, node: TreeCursor): boolean {
  __reparsedSpanSteps++;
  const o = m.inv(node.from, -1);
  if (m.fwd(o, -1) !== node.from || m.fwd(o, 1) !== node.from) {
    return false;
  }
  const old = oldParent.cursor();
  if (!old.childAfter(o) || old.from !== o || old.type !== node.type) {
    return false;
  }
  if (m.touches(tr.startState.doc.lineAt(old.from).from, old.to)) {
    return false;
  }
  return m.fwd(old.to, -1) === node.to && m.fwd(old.to, 1) === node.to;
}

/** Position mapping for the witness walks, built once per transaction. `ChangeDesc.mapPos`
 *  and `touchesRange` scan the change sections from the start on every call, so a walk that
 *  checks M siblings after the last of N changes would cost O(N × M). Outside the changes
 *  the answer is known: a position strictly before the first changed range maps to itself,
 *  one strictly after the last maps by the total length delta (`mapPos` passes every
 *  section and returns through the final gap), and a range wholly outside touches nothing.
 *  At or inside the changed bounds, where the assoc matters, the real call is made. */
export interface Mapper {
  /** New-doc bounds of the changes: lowest changed `fromB`, highest `toB`. */
  readonly first: number;
  readonly last: number;
  /** `tr.changes.mapPos(pos, assoc)`. */
  fwd(pos: number, assoc: -1 | 1): number;
  /** `tr.changes.invertedDesc.mapPos(pos, assoc)`. */
  inv(pos: number, assoc: -1 | 1): number;
  /** `tr.changes.touchesRange(from, to) !== false`. */
  touches(from: number, to: number): boolean;
}

const mapperMemo = new WeakMap<Transaction, Mapper>();

/** Exported for tests: the Mapper equivalence property test. */
export function mapperOf(tr: Transaction): Mapper {
  const cached = mapperMemo.get(tr);
  if (cached !== undefined) {
    return cached;
  }
  const changes = tr.changes;
  let firstA = Number.POSITIVE_INFINITY;
  let lastA = Number.NEGATIVE_INFINITY;
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    firstA = Math.min(firstA, fromA);
    lastA = Math.max(lastA, toA);
    first = Math.min(first, fromB);
    last = Math.max(last, toB);
  });
  const delta = changes.newLength - changes.length;
  // `invertedDesc` builds a new ChangeDesc on every read: build it at most once.
  let inverse: ChangeDesc | null = null;
  const m: Mapper = {
    first,
    last,
    fwd: (pos, assoc) =>
      pos < firstA ? pos : pos > lastA ? pos + delta : changes.mapPos(pos, assoc),
    inv: (pos, assoc) => {
      if (pos < first) {
        return pos;
      }
      if (pos > last) {
        return pos - delta;
      }
      inverse ??= changes.invertedDesc;
      return inverse.mapPos(pos, assoc);
    },
    touches: (from, to) =>
      to < firstA || from > lastA ? false : changes.touchesRange(from, to) !== false,
  };
  mapperMemo.set(tr, m);
  return m;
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
  const m = mapperOf(tr);
  const w = walkChildren(
    tr,
    m,
    syntaxTree(tr.state).topNode,
    syntaxTree(tr.startState).topNode,
    m.first,
    m.last
  );
  const span = lineAlign(tr, w.lo, w.hi);
  spanMemo.set(tr, span);
  return span;
}

interface ChildWalk {
  lo: number;
  hi: number;
  /** Distinct non-witness children the walk crossed, and the last one (enough to tell
   *  "exactly one"). */
  count: number;
  only: SyntaxNode | null;
}

/** The outward walk over `newParent`'s direct children: backward from the lowest changed
 *  position, forward from the highest, each stopping at the first witness (the old child
 *  looked up among `oldParent`'s children). Running out of children ends a walk. The span
 *  is one enclosing interval, so a walk from an inner changed range would cross the same
 *  children again and stop at the same witness. */
function walkChildren(
  tr: Transaction,
  m: Mapper,
  newParent: SyntaxNode,
  oldParent: SyntaxNode,
  first: number,
  last: number
): ChildWalk {
  const w: ChildWalk = { lo: first, hi: last, count: 0, only: null };
  const add = (c: TreeCursor) => {
    w.lo = Math.min(w.lo, c.from);
    w.hi = Math.max(w.hi, c.to);
    if (w.only === null || w.only.from !== c.from) {
      w.count++;
      w.only = c.node;
    }
  };
  // Default cursor mode: transparent to the anonymous balancing wrappers, so these are the
  // parent's real children.
  const back = newParent.cursor();
  if (back.childBefore(first)) {
    do {
      if (isWitness(tr, m, oldParent, back)) {
        break;
      }
      add(back);
    } while (back.prevSibling());
  }
  const fwd = newParent.cursor();
  if (fwd.childAfter(last)) {
    do {
      if (isWitness(tr, m, oldParent, fwd)) {
        break;
      }
      add(fwd);
    } while (fwd.nextSibling());
  }
  return w;
}

const CONTAINERS = new Set(["BulletList", "OrderedList", "ListItem", "Blockquote"]);

/** Rules 2–4 of the descent: `n` (new) is a container whose old counterpart `o` has the same
 *  type and mapped extent (the start agreeing under both assocs; the end under assoc +1, so
 *  typing at a container's last position still descends), and no change touches `o`'s first
 *  line — the line that fixes the children's context (list marker and content column, quote
 *  prefix, callout header). */
function admitsDescent(
  tr: Transaction,
  m: Mapper,
  n: SyntaxNode,
  o: SyntaxNode | null
): o is SyntaxNode {
  if (o === null || !CONTAINERS.has(n.name) || o.type !== n.type) {
    return false;
  }
  if (m.fwd(o.from, -1) !== n.from || m.fwd(o.from, 1) !== n.from) {
    return false;
  }
  if (m.fwd(o.to, 1) !== n.to) {
    return false;
  }
  const line = tr.startState.doc.lineAt(o.from);
  return !m.touches(line.from, line.to);
}

/** The old child of `oldParent` starting at `n`'s inverse-mapped start, or null. */
function oldCounterpart(m: Mapper, n: SyntaxNode, oldParent: SyntaxNode): SyntaxNode | null {
  const o = m.inv(n.from, -1);
  const c = oldParent.cursor();
  return c.childAfter(o) && c.from === o ? c.node : null;
}

export type NarrowedSpan = ReparsedSpan & { depth: number };

const narrowedMemo = new WeakMap<Transaction, NarrowedSpan>();

/** The reparsed span narrowed inside an unchanged container, for COMPLETE snapshots only
 *  (`boundedRebuildPlan`; the partial-snapshot path and `isLocalEdit` keep the top-level
 *  span). Starting from `reparsedBlockSpan`, it descends while
 *   1. every changed range lies inside one top-level block, and the top-level span is
 *      exactly that block's lines (a multi-block span never descends);
 *   2–4. that block — and then the single re-parsed child — passes `admitsDescent`,
 *  running the same witness walk over the container's children at each level. It stops when
 *  the walk's interval is not exactly one child that again passes rules 2–4, and returns
 *  that interval, line-aligned. `depth` is the number of descents (0 = the top-level span).
 *
 *  Soundness is the top-level argument with "Document context" replaced by the container's
 *  context, which rules 3–4 hold fixed: a child's parse depends on the container's first
 *  line (marker and content column, quote prefix) and on the prefixes of its own lines, and
 *  a touched line belongs to the child holding it. Like the top level it is a
 *  parser-behaviour argument: the narrowed exactness and coverage rows in
 *  cm-reparsed-span.test.ts and the consumer oracle are the tripwire. An ancestor whose
 *  first line lies above the span is not re-walked; its records depend only on that line
 *  (rule 4) and its extent (rule 3). */
export function narrowedReparsedSpan(tr: Transaction): NarrowedSpan {
  const cached = narrowedMemo.get(tr);
  if (cached !== undefined) {
    return cached;
  }
  const top = reparsedBlockSpan(tr);
  let result: NarrowedSpan = { ...top, depth: 0 };
  const m = mapperOf(tr);
  const { first, last } = m;
  const c = syntaxTree(tr.state).topNode.cursor();
  if (c.childBefore(first) && c.to >= last) {
    const own = lineAlign(tr, c.from, c.to);
    if (own.from === top.from && own.to === top.to) {
      let n: SyntaxNode = c.node;
      let o = oldCounterpart(m, n, syntaxTree(tr.startState).topNode);
      let depth = 0;
      while (admitsDescent(tr, m, n, o)) {
        depth++;
        const w = walkChildren(tr, m, n, o, first, last);
        result = { ...lineAlign(tr, w.lo, w.hi), depth };
        const only = w.only;
        if (w.count !== 1 || only === null || w.lo !== only.from || w.hi !== only.to) {
          break;
        }
        const next = oldCounterpart(m, only, o);
        n = only;
        o = next;
      }
    }
  }
  narrowedMemo.set(tr, result);
  return result;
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
  let verdict = localMemo.get(tr);
  if (verdict === undefined) {
    verdict = computeIsLocalEdit(tr);
    localMemo.set(tr, verdict);
  }
  return verdict;
}

// Memoised per Transaction like the spans: every bounded consumer shares one verdict.
const localMemo = new WeakMap<Transaction, boolean>();

function computeIsLocalEdit(tr: Transaction): boolean {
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
  const queries: Array<[number, -1 | 1]> = [];
  for (const o of oldOwn) {
    queries.push([o.from, -1], [o.to, 1]);
  }
  const mapped = mapPositionsInOrder(tr.changes, queries);
  return newOwn.every((n, i) => {
    const o = oldOwn[i] as OwnBlock;
    return o.name === n.name && mapped[2 * i] === n.from && mapped[2 * i + 1] === n.to;
  });
}

/** `changes.mapPos(pos, assoc)` (MapMode.Simple) for every query, in ONE ordered pass over
 *  the changes: `mapPos` scans the change sections from the start on every call, so mapping
 *  one boundary per edited block of an N-caret edit would cost O(N²). Results come back in
 *  query order. The rule per changed section [fromA, toA) → [fromB, toB) is `mapPos`'s own:
 *  a position before it maps through the gap; one it catches (inside, or at `fromA` of an
 *  insertion with assoc < 0) maps to `fromB` at its start or with assoc < 0, else to `toB`.
 *  Queries are visited by position, assoc −1 before +1, so a section skipped for one query
 *  is skipped for every later one. Exported for tests: its equivalence property test. */
export function mapPositionsInOrder(
  changes: ChangeDesc,
  queries: ReadonlyArray<readonly [number, -1 | 1]>
): number[] {
  const sections: number[] = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    sections.push(fromA, toA, fromB, toB);
  }, true);
  const order = queries.map((_, i) => i);
  order.sort((x, y) => {
    const [px, ax] = queries[x] as readonly [number, -1 | 1];
    const [py, ay] = queries[y] as readonly [number, -1 | 1];
    return px - py || ax - ay;
  });
  const out: number[] = new Array(queries.length);
  let k = 0;
  // Offset of the gap after the last section passed (new − old).
  let delta = 0;
  for (const qi of order) {
    const [pos, assoc] = queries[qi] as readonly [number, -1 | 1];
    let result: number | null = null;
    while (k < sections.length) {
      const fromA = sections[k] as number;
      const toA = sections[k + 1] as number;
      const fromB = sections[k + 2] as number;
      const toB = sections[k + 3] as number;
      if (pos < fromA) {
        result = fromB - (fromA - pos);
        break;
      }
      if (toA > pos || (toA === pos && assoc < 0 && fromA === toA)) {
        result = pos === fromA || assoc < 0 ? fromB : toB;
        break;
      }
      delta = toB - toA;
      k += 4;
    }
    out[qi] = result ?? pos + delta;
  }
  return out;
}
