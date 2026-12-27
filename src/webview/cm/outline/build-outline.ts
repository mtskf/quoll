// Pure heading extraction for the document outline.
//
// CM-native: walk the Lezer syntax tree for heading nodes (../headings.ts) rather
// than regexing raw lines. The tree walk is what correctly excludes `#`-prefixed
// lines inside fenced/indented code (Lezer emits FencedCode > CodeText, not
// ATXHeading). Headings ALSO nest inside Blockquote / ListItem (verified:
// "> # x" => Blockquote > ATXHeading1), so the walk descends into every block —
// it does NOT early-exit non-heading subtrees, which would silently drop those
// nested headings.
//
// Pure: this module takes an already-obtained tree and never decides WHEN or
// with what parse budget to produce it (that policy lives in outline-panel.ts).
// View-only: callers read these entries and never mutate the document.

import type { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { collectHeadings, headingDisplayText } from "../headings.js";

// `@lezer/common` is a direct dep as of PR #66 (for the lint incremental
// parser's `TreeFragment`); derive the tree type from syntaxTree's return type
// instead of importing it to avoid widening the direct-dep import surface (repo
// convention — see src/webview/cm/decorations/types.ts).
type Tree = ReturnType<typeof syntaxTree>;

/** One heading (ATX or Setext), in document order. Identity is positional
 *  (`from`), never a slugged text, so duplicate heading text yields distinct entries. */
export interface OutlineHeading {
  /** Heading level 1..6. */
  level: number;
  /** 0-based render/nesting depth, computed via a level stack so a skipped
   *  level (e.g. h1 then h3) collapses to contiguous indentation. */
  depth: number;
  /** The heading's source text on one line, inline markup included
   *  (headingDisplayText). Empty for a heading without content, such as a bare `#`. */
  text: string;
  /** 1-based number of the line the heading starts on (CodeMirror `Line.number`). */
  line: number;
  /** Document offset of the heading line start — the jump target and the
   *  positional identity that disambiguates duplicate text. */
  from: number;
}

/** Build outline entries from `collectHeadings`'s document-order list (which
 *  descends into every block, so headings nested in blockquotes / list items are
 *  included). A nascent Setext heading gets no row: the editor shows it as a
 *  paragraph, and a row would flash in and out while a list is being typed. */
export function extractOutline(state: EditorState, tree: Tree): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  const ancestors: number[] = []; // levels of open ancestors, strictly increasing
  for (const heading of collectHeadings(state, tree)) {
    const { kind, level, from } = heading;
    if (kind === "setext-nascent") {
      continue;
    }
    const docLine = state.doc.lineAt(from);
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] >= level) {
      ancestors.pop();
    }
    const depth = ancestors.length;
    ancestors.push(level);
    headings.push({
      level,
      depth,
      text: headingDisplayText(state, tree, heading),
      line: docLine.number,
      from: docLine.from,
    });
  }
  return headings;
}
