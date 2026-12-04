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
//     innermost mark hides only the delimiter the parser consumed, so the
//     code and fence indentation stay. An outer mark hides the gap up to
//     the next `>` except the continuation padding of any list between the
//     two quotes (meaningful, and visible unquoted); the optional indent
//     before a `>` is insignificant and hides. `quoteMarkHideEnd` is the
//     single source of truth, shared with list-hang-indent's
//     `blockquotePrefixCols`.
//   - REVEAL = Decoration.mark over [mark.from, mark.to) with the
//     "quoll-syntax-reveal" class.
//
// Nested `> >` produces multiple QuoteMark nodes on the same line; each
// is decorated independently against the same line range — they share
// the reveal/hide decision because they share the line.

import { type EditorState, type Line, RangeSetBuilder } from "@codemirror/state";
import type { Decoration } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";

import { absorbStructuralWhitespace, HIDE, intersectsAnySelection, REVEAL_MARK } from "./shared.js";
import type { DecorationProvider } from "./types.js";

/** End of the quote delimiter exactly as Lezer consumes it: `>` plus one
 *  space, or on a continuation line one space or tab. The opener (the mark
 *  that starts its Blockquote) takes only a space, so a tab after it is the
 *  following block's indentation. */
function delimiterEnd(state: EditorState, mark: SyntaxNode): number {
  const next = state.doc.sliceString(mark.to, mark.to + 1);
  const isOpener = mark.parent?.name === "Blockquote" && mark.parent.from === mark.from;
  return next === " " || (next === "\t" && !isOpener) ? mark.to + 1 : mark.to;
}

/** Continuation padding a ListItem requires on its following rows: the
 *  columns from the item's start to its content (marker plus 1–4 spaces; one
 *  space when the marker is followed by 5+ spaces or nothing, as CommonMark
 *  and Lezer count it). Space-indented; a tab counts as one byte. */
function listPadding(state: EditorState, item: SyntaxNode): number {
  const marker = item.firstChild;
  if (marker === null) {
    return 0;
  }
  const rest = state.doc.sliceString(marker.to, state.doc.lineAt(marker.to).to);
  const spaces = /^ */.exec(rest)?.[0].length ?? 0;
  const gap = spaces >= 1 && spaces <= 4 && spaces < rest.length ? spaces : 1;
  return marker.to - item.from + gap;
}

/** The quote nesting of a code row, outer to inner: one entry per enclosing
 *  Blockquote, holding the list padding that sits between it and the next
 *  inner Blockquote (0 when no list does). Null when the row is not code:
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
  const padAfter: number[] = [];
  for (const n of chain.reverse()) {
    if (n.name === "Blockquote") {
      padAfter.push(0);
    } else if (padAfter.length > 0) {
      padAfter[padAfter.length - 1] += listPadding(state, n);
    }
  }
  return padAfter;
}

/** How many quote marks precede `mark` on its row. Scans only the row's
 *  text before the mark (the quote prefix) and resolves each `>` locally,
 *  so the cost does not grow with the size of the enclosing block. */
function quoteLevel(state: EditorState, tree: Tree, line: Line, mark: SyntaxNode): number {
  const prefix = state.doc.sliceString(line.from, mark.from);
  let level = 0;
  for (let i = prefix.indexOf(">"); i >= 0; i = prefix.indexOf(">", i + 1)) {
    const n = tree.resolveInner(line.from + i, 1);
    if (n.name === "QuoteMark" && n.from === line.from + i) {
      level += 1;
    }
  }
  return level;
}

/** Where the caret-off HIDE of `mark` ends. Prose rows absorb all structural
 *  whitespace. On a code row the innermost mark hides only its delimiter;
 *  an outer mark hides the whitespace up to whatever follows it except the
 *  last `pad` columns, the padding of any list between it and the next
 *  quote (whitespace is interchangeable, so keeping the trailing columns
 *  looks the same as keeping the leading ones). */
export function quoteMarkHideEnd(state: EditorState, tree: Tree, mark: SyntaxNode): number {
  const line = state.doc.lineAt(mark.from);
  const pads = codeRowQuotes(state, tree, line);
  if (pads === null) {
    return absorbStructuralWhitespace(state, mark.to);
  }
  const level = quoteLevel(state, tree, line, mark);
  const delimiter = delimiterEnd(state, mark);
  const pad = pads[level];
  if (level >= pads.length - 1 || pad === undefined) {
    return delimiter;
  }
  return Math.max(delimiter, absorbStructuralWhitespace(state, mark.to) - pad);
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
            builder.add(node.from, quoteMarkHideEnd(ctx.state, ctx.tree, node.node), HIDE);
          }
        },
      });
    }
    return builder.finish();
  },
};
