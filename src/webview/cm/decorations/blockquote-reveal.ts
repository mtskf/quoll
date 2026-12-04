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
//     EXCEPT on a row of quoted code (fence rows included): there every
//     mark hides only the delimiter the parser consumed, so the rest of the
//     row (code and fence indentation, list padding, the indent before a
//     nested `>`) renders exactly as the same row does with that quote
//     removed.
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

/** True when the line's content belongs to a code block: resolving the
 *  line end lands inside a FencedCode (opener, body or closing fence) or an
 *  indented CodeBlock. It depends only on the line, so every quote mark on
 *  the row gets the same answer. */
function isCodeRow(tree: Tree, line: Line): boolean {
  for (let n: SyntaxNode | null = tree.resolveInner(line.to, -1); n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") {
      return true;
    }
  }
  return false;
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
            const hideTo = isCodeRow(ctx.tree, line)
              ? delimiterEnd(ctx.state, node.node)
              : absorbStructuralWhitespace(ctx.state, node.to);
            builder.add(node.from, hideTo, HIDE);
          }
        },
      });
    }
    return builder.finish();
  },
};
