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
//     EXCEPT for the innermost mark on a row of quoted code (fence rows
//     included): there HIDE stops at the delimiter the parser consumed, so
//     the rest of the row (code indentation, fence indentation, list
//     padding) renders exactly as the same code does unquoted.
//   - REVEAL = Decoration.mark over [mark.from, mark.to) with the
//     "quoll-syntax-reveal" class.
//
// Nested `> >` produces multiple QuoteMark nodes on the same line; each
// is decorated independently against the same line range — they share
// the reveal/hide decision because they share the line.

import { type EditorState, RangeSetBuilder } from "@codemirror/state";
import type { Decoration } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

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

/** HIDE end for a QuoteMark. Whitespace after the mark is quote structure
 *  (absorbed) unless the mark is the innermost one on a row of quoted code:
 *  body and closing-fence rows put the mark inside the FencedCode /
 *  CodeBlock node, and a block's first row (fence opener or indented code)
 *  has that node as next sibling. An outer mark followed by another
 *  QuoteMark on the same line still absorbs the gap up to it. */
function hideEnd(state: EditorState, mark: SyntaxNode): number {
  const parent = mark.parent?.name;
  const next = mark.nextSibling;
  const inCode =
    parent === "FencedCode" ||
    parent === "CodeBlock" ||
    next?.name === "FencedCode" ||
    next?.name === "CodeBlock";
  const lineEnd = state.doc.lineAt(mark.from).to;
  const outerMark = next?.name === "QuoteMark" && next.from <= lineEnd;
  return inCode && !outerMark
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
            builder.add(node.from, hideEnd(ctx.state, node.node), HIDE);
          }
        },
      });
    }
    return builder.finish();
  },
};
