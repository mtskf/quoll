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
//     code and fence indentation stay. An outer mark still absorbs the
//     (insignificant) indent up to the next `>`, unless a list sits between
//     the two quotes: that gap is the list's padding and stays, as it does
//     unquoted. `quoteMarkHideEnd` is the single source of truth, shared
//     with list-hang-indent's `blockquotePrefixCols`.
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

/** The quote nesting of a code row, outer to inner: one entry per enclosing
 *  Blockquote, `true` when a ListItem sits between it and the next inner
 *  Blockquote (the gap after that quote's mark is list padding). Null when
 *  the row is not code: resolving the line end lands in no FencedCode
 *  (opener, body or closing fence) or indented CodeBlock. */
function codeRowQuotes(tree: Tree, line: Line): boolean[] | null {
  const chain: string[] = [];
  let code = false;
  for (let n: SyntaxNode | null = tree.resolveInner(line.to, -1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") {
      code = true;
    } else if (n.name === "Blockquote" || n.name === "ListItem") {
      chain.push(n.name);
    }
  }
  if (!code) {
    return null;
  }
  const listAfter: boolean[] = [];
  for (const name of chain.reverse()) {
    if (name === "Blockquote") {
      listAfter.push(false);
    } else if (listAfter.length > 0) {
      listAfter[listAfter.length - 1] = true;
    }
  }
  return listAfter;
}

/** Where the caret-off HIDE of `mark` ends. Prose rows absorb all structural
 *  whitespace. On a code row each mark is matched to its quote level (marks
 *  sit outer to inner along the row): the innermost one, or one followed by
 *  a list's padding, hides only its delimiter; an outer one absorbs the
 *  indent up to the next `>`. */
export function quoteMarkHideEnd(state: EditorState, tree: Tree, mark: SyntaxNode): number {
  const line = state.doc.lineAt(mark.from);
  const quotes = codeRowQuotes(tree, line);
  if (quotes === null) {
    return absorbStructuralWhitespace(state, mark.to);
  }
  let level = 0;
  tree.iterate({
    from: line.from,
    to: mark.from,
    enter: (n) => {
      if (n.name === "QuoteMark" && n.from >= line.from && n.from < mark.from) {
        level += 1;
      }
    },
  });
  const innermost = level >= quotes.length - 1;
  return innermost || quotes[level]
    ? delimiterEnd(state, mark)
    : absorbStructuralWhitespace(state, mark.to);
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
