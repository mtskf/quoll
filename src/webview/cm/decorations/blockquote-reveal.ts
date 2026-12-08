// Blockquote syntax-token reveal. Walks QuoteMark nodes DIRECTLY (NOT via
// the outer Blockquote node) so the iterate stays inside ctx.visibleRanges
// even when the outer Blockquote spans many lines (review fix #3).
//
// For each QuoteMark:
//   - Reveal-trigger = the LINE containing the mark
//     (state.doc.lineAt(mark.from)).
//   - HIDE = Decoration.replace over [mark.from, mark.to + structural-
//     whitespace) — review fix #5 absorbs ALL consecutive space/tab
//     characters (Codex H1) so `>\tquote` and `>  quote` also hide
//     cleanly, not just the single-space `> quote`.
//     EXCEPT on a row of quoted code (fence rows included): there the
//     innermost mark hides `>` plus its delimiter (one space or tab) and
//     keeps exactly the columns CommonMark leaves after it — the code and
//     fence indentation, plus a padding tab's leftover (a tab gives one column
//     of padding; the rest of its width is indentation). An outer mark hides
//     the gap up to the next `>` except the continuation padding of any list
//     between the two quotes (meaningful, and visible unquoted; measured in
//     columns with Lezer's 4-column tab stops); the optional indent before a
//     `>` is insignificant and hides. A tab is one indivisible byte, so
//     columns no byte range can keep are drawn by a `QuotePaddingWidget` in
//     the hidden range's place. `quoteMarkHide` is the single source of
//     truth, shared with list-hang-indent's `blockquotePrefixCols`.
//     Known limit: a tab KEPT visible after the widget (e.g. the code's own
//     indentation in `>\t\tcode`) renders by its display column, not its
//     source column, so it can show fewer columns than the source indent.
//   - REVEAL = Decoration.mark over [mark.from, mark.to) with the
//     "quoll-syntax-reveal" class.
//
// Nested `> >` produces multiple QuoteMark nodes on the same line; each
// is decorated independently against the same line range — they share
// the reveal/hide decision because they share the line.

import { countColumn, type EditorState, type Line, RangeSetBuilder } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";

import { QuotePaddingWidget } from "./quote-padding-widget.js";
import { absorbStructuralWhitespace, HIDE, intersectsAnySelection, REVEAL_MARK } from "./shared.js";
import type { DecorationProvider } from "./types.js";

/** End of the quote delimiter a code row hides: `>` plus one space or tab,
 *  opener and continuation alike. A tab is one column of padding and the
 *  rest of its width indentation (CommonMark; patched into @lezer/markdown);
 *  the hide replaces the whole tab and a `QuotePaddingWidget` draws the
 *  leftover columns. */
function delimiterEnd(state: EditorState, mark: SyntaxNode): number {
  const next = state.doc.sliceString(mark.to, mark.to + 1);
  return next === " " || next === "\t" ? mark.to + 1 : mark.to;
}

/** A quote mark's caret-off HIDE: replace `[mark.from, to)` and draw `cols`
 *  columns of spaces in its place (none when `cols` is 0). */
export interface QuoteHide {
  to: number;
  cols: number;
}

/** Lezer measures indentation with fixed 4-column tab stops. */
const TAB_STOP = 4;

/** Padding columns per (tree, innermost ListItem start). A tree is immutable
 *  for its document version, so an off-screen list opener's row is read once
 *  per version, not once per visible quote mark per rebuild. */
const listPadCache = new WeakMap<Tree, Map<number, number>>();

/** Continuation padding, in columns, that the lists between a quote and the
 *  next inner one take on every following row: from that quote's content column
 *  (`>` plus one padding column of a space or tab) to the content of `item`
 *  (the innermost of those lists), both measured
 *  on `item`'s marker row, so nesting and tabs (4-column stops) count exactly
 *  as Lezer counts them. Content = the marker plus 1–4 columns of
 *  whitespace, or one column when 5+ columns or nothing follow. Reads the
 *  marker row only up to 5 characters past the marker. */
function listPadding(state: EditorState, tree: Tree, item: SyntaxNode): number {
  let cache = listPadCache.get(tree);
  if (cache === undefined) {
    cache = new Map();
    listPadCache.set(tree, cache);
  }
  const cached = cache.get(item.from);
  if (cached !== undefined) {
    return cached;
  }
  const marker = item.firstChild;
  let pad = 0;
  if (marker !== null) {
    const line = state.doc.lineAt(marker.to);
    const text = state.doc.sliceString(line.from, Math.min(line.to, marker.to + 5));
    const markerEnd = marker.to - line.from;
    let i = markerEnd;
    while (text[i] === " " || text[i] === "\t") {
      i += 1;
    }
    const markerCol = countColumn(text, TAB_STOP, markerEnd);
    const spaceCols = countColumn(text, TAB_STOP, i) - markerCol;
    const gap = spaceCols >= 1 && spaceCols <= 4 && i < text.length ? spaceCols : 1;
    // The quote this padding follows owns the last `>` before the marker.
    for (let q = text.lastIndexOf(">", markerEnd); q >= 0; q = text.lastIndexOf(">", q - 1)) {
      const quote = tree.resolve(line.from + q, 1);
      if (quote.name === "QuoteMark" && quote.from === line.from + q) {
        // The quote's content column: `>` plus one column of a space or tab
        // (a tab's byte ends past it, at its stop, so not delimiterEnd's column).
        const padded = text[q + 1] === " " || text[q + 1] === "\t" ? 1 : 0;
        const base = countColumn(text, TAB_STOP, q + 1) + padded;
        pad = Math.max(0, markerCol + gap - base);
        break;
      }
    }
  }
  cache.set(item.from, pad);
  return pad;
}

/** The quote nesting of a code row, outer to inner: one entry per enclosing
 *  Blockquote, holding the padding of the lists between it and the next inner
 *  Blockquote (0 when no list does). Null when the row is not code:
 *  resolving the line end lands in no FencedCode (opener, body or closing
 *  fence) or indented CodeBlock. Walks only the row's ancestors. */
function codeRowQuotes(state: EditorState, tree: Tree, line: Line): number[] | null {
  const chain: SyntaxNode[] = [];
  let code = false;
  for (let n: SyntaxNode | null = tree.resolveInner(line.to, -1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") {
      code = true;
    } else if (n.name === "Blockquote" || n.name === "ListItem") {
      chain.push(n);
    }
  }
  if (!code) {
    return null;
  }
  // Outer to inner; remember the innermost ListItem after each Blockquote.
  const innermostItem: (SyntaxNode | null)[] = [];
  for (const n of chain.reverse()) {
    if (n.name === "Blockquote") {
      innermostItem.push(null);
    } else if (innermostItem.length > 0) {
      innermostItem[innermostItem.length - 1] = n;
    }
  }
  return innermostItem.map((item) => (item === null ? 0 : listPadding(state, tree, item)));
}

/** Nodes a code row's container prefix may hold before the code itself. */
const PREFIX_NODES = new Set([
  "QuoteMark",
  "ListMark",
  "Blockquote",
  "ListItem",
  "BulletList",
  "OrderedList",
  "FencedCode",
  "CodeBlock",
]);

/** The first `depth` QuoteMarks of a row's container prefix, outer to inner.
 *  One TreeCursor walk in document order from the row's first non-space
 *  character: it passes through containers, collects quote marks, and stops
 *  at the first other node (the code, a fence mark), at the line end, or once
 *  `depth` marks are found, so it never reads the code's own indentation.
 *  `next()` steps to the following sibling or child directly, so the walk is
 *  linear in the prefix and independent of the enclosing block's size. */
function prefixQuoteMarks(state: EditorState, tree: Tree, line: Line, depth: number): SyntaxNode[] {
  const marks: SyntaxNode[] = [];
  const start = absorbStructuralWhitespace(state, line.from);
  if (depth === 0 || start >= line.to) {
    return marks;
  }
  const cursor = tree.cursorAt(start, 1);
  do {
    // A node outside the row (a container begun on an earlier line, or the
    // next line) or one that is not prefix syntax ends the walk; marks it
    // did not reach fall back to their delimiter.
    if (cursor.from < line.from || cursor.from >= line.to || !PREFIX_NODES.has(cursor.name)) {
      break;
    }
    if (cursor.name === "QuoteMark") {
      marks.push(cursor.node);
    }
  } while (marks.length < depth && cursor.next());
  return marks;
}

/** Caret-off HIDEs of every quote mark on a code row, keyed by mark start.
 *  Each mark replaces its delimiter and leaves `want` columns visible after
 *  its content column (`>` plus one padding column): the innermost mark a
 *  padding tab's leftover (0 for a space), an outer mark the padding of any
 *  list between it and the next quote, capped by the gap up to whatever
 *  follows. Trailing gap bytes are kept as long as they fit in `want` (for
 *  spaces, keeping the trailing columns looks the same as keeping the
 *  leading ones); the columns no kept byte covers are drawn as `cols`. */
function codeRowHides(
  state: EditorState,
  tree: Tree,
  line: Line,
  pads: readonly number[]
): Map<number, QuoteHide> {
  const hides = new Map<number, QuoteHide>();
  const marks = prefixQuoteMarks(state, tree, line, pads.length);
  // Columns up to the innermost mark's delimiter: the row's container prefix,
  // never the code's own indentation.
  const last = marks[marks.length - 1];
  const row = state.doc.sliceString(
    line.from,
    last === undefined ? line.from : delimiterEnd(state, last)
  );
  const cols: number[] = [0];
  for (let i = 0; i < row.length; i++) {
    const col = cols[i] ?? 0;
    cols.push(row[i] === "\t" ? col + TAB_STOP - (col % TAB_STOP) : col + 1);
  }
  const colAt = (pos: number): number => cols[pos - line.from] ?? 0;
  marks.forEach((mark, level) => {
    const delimEnd = delimiterEnd(state, mark);
    const contentCol = colAt(mark.to) + (delimEnd > mark.to ? 1 : 0);
    const pad = pads[level];
    const innermost = level === marks.length - 1 || pad === undefined;
    const limit = innermost ? delimEnd : absorbStructuralWhitespace(state, mark.to);
    const gap = colAt(limit) - contentCol;
    const want = innermost ? gap : Math.min(pad ?? 0, gap);
    let hideTo = limit;
    while (hideTo > delimEnd && colAt(limit) - colAt(hideTo - 1) <= want) {
      hideTo -= 1;
    }
    hides.set(mark.from, { to: hideTo, cols: want - (colAt(limit) - colAt(hideTo)) });
  });
  return hides;
}

/** Per (tree, line start): the code row's HIDEs, or null for a prose row.
 *  They do not depend on the selection, and a tree is immutable for its
 *  document version, so each row is worked out once per version however many
 *  marks it has or how often the viewport rebuilds. */
const rowHideCache = new WeakMap<Tree, Map<number, Map<number, QuoteHide> | null>>();

/** The caret-off HIDE of `mark`. Prose rows absorb all structural whitespace
 *  and draw nothing; code rows use `codeRowHides`. */
export function quoteMarkHide(state: EditorState, tree: Tree, mark: SyntaxNode): QuoteHide {
  const line = state.doc.lineAt(mark.from);
  let rows = rowHideCache.get(tree);
  if (rows === undefined) {
    rows = new Map();
    rowHideCache.set(tree, rows);
  }
  let hides = rows.get(line.from);
  if (hides === undefined) {
    const pads = codeRowQuotes(state, tree, line);
    hides = pads === null ? null : codeRowHides(state, tree, line, pads);
    rows.set(line.from, hides);
  }
  if (hides === null) {
    return { to: absorbStructuralWhitespace(state, mark.to), cols: 0 };
  }
  const hide = hides.get(mark.from);
  if (hide !== undefined) {
    return hide;
  }
  // A mark the prefix walk did not reach still sits on a code row: hide only
  // its delimiter rather than risk eating code indentation, and draw a
  // padding tab's leftover.
  const delimEnd = delimiterEnd(state, mark);
  const text = state.doc.sliceString(line.from, delimEnd);
  const markEnd = mark.to - line.from;
  const contentCol = countColumn(text, TAB_STOP, markEnd) + (delimEnd > mark.to ? 1 : 0);
  return { to: delimEnd, cols: countColumn(text, TAB_STOP, text.length) - contentCol };
}

export const blockquoteReveal: DecorationProvider = {
  build(ctx) {
    const builder = new RangeSetBuilder<Decoration>();
    for (const range of ctx.visibleRanges) {
      ctx.tree.iterate({
        from: range.from,
        to: range.to,
        enter: (node) => {
          if (node.name !== "QuoteMark") {
            return;
          }
          const line = ctx.state.doc.lineAt(node.from);
          const revealed = intersectsAnySelection(ctx.selection, line.from, line.to);
          if (revealed) {
            builder.add(node.from, node.to, REVEAL_MARK);
          } else {
            const hide = quoteMarkHide(ctx.state, ctx.tree, node.node);
            builder.add(
              node.from,
              hide.to,
              hide.cols === 0
                ? HIDE
                : Decoration.replace({ widget: new QuotePaddingWidget(hide.cols) })
            );
          }
        },
      });
    }
    return builder.finish();
  },
};
