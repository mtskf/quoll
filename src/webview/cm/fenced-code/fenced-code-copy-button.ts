// Fenced-code "copy code" button: a selection-INDEPENDENT overlay pinned to the
// top-right of every rendered fenced code block — top-level AND blockquote-/
// list-NESTED. Display-only — the document bytes are never mutated, so the
// source round-trips identically.
//
// fencedCodeBody is the copy payload: the code BETWEEN the opening fence line
// (which carries the ```lang language tag) and the closing fence line, with any
// blockquote/list continuation prefix stripped per line (see below). CodeMirror's
// in-memory document is always LF-joined (Quoll never provides
// EditorState.lineSeparator, and the document's own EOL is applied outward by
// serializeDocument — see cm/seed.ts), so the copied text is the canonical code
// body regardless of the file's on-disk EOL. Deliberately LF: this button copies
// code for pasting into a terminal or another editor, not the document's bytes.

import { syntaxTree } from "@codemirror/language";
import { countColumn, type EditorState, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { toCtx } from "../decorations/build-context.js";
import type { BuildContext } from "../decorations/types.js";
import { CopyButtonWidget } from "./fenced-code-copy-button-widget.js";
import { asFencedCodeNode, type FencedCodeNode, type OpenLineOffset } from "./fenced-code-node.js";
import { buildVisibleFencedCodeWidgets } from "./fenced-code-open-widgets.js";

// `@lezer/common` is a direct dep as of PR #66 (for the lint incremental
// parser's `TreeFragment`); derive SyntaxNode from syntaxTree's return type
// rather than importing it to keep the direct-dep surface narrow. Same strategy
// as decorations/types.ts / list-geometry.ts. syntaxTree is a VALUE import (the
// build below calls it at runtime) but still backs these type aliases.
type Tree = ReturnType<typeof syntaxTree>;
type SyntaxNode = Tree["topNode"];

/** Strip up to `max` leading ASCII spaces (CommonMark removes up to the opening
 *  fence's indentation from each content line of an indented fenced block). A
 *  no-op for the common unindented fence (`max === 0`); stops early on a line
 *  with fewer leading spaces (e.g. a blank line). */
function stripLeadingSpaces(text: string, max: number): string {
  let i = 0;
  while (i < max && i < text.length && text[i] === " ") {
    i++;
  }
  return text.slice(i);
}

/** Content column of the innermost quote before a line-relative position.
 *  The prefix is container syntax: its last `>` owns one optional padding
 *  column for a following space or tab, measured with 4-column tab stops. */
function blockquoteContentColumn(text: string, offset: number): number {
  const quote = text.lastIndexOf(">", offset - 1);
  const padded = text[quote + 1] === " " || text[quote + 1] === "\t" ? 1 : 0;
  return countColumn(text, 4, quote) + 1 + padded;
}

/** How many indentation columns to strip from each body line so the copied payload is
 *  the code, not the fence's structural indent. Container-dependent (see the
 *  {@link fencedCodeBody} header): the whole open-line indent for a top-level
 *  fence; the indent past the blockquote content margin for a blockquote-nested
 *  fence; 0 for a list-nested / other fence (Lezer already stripped it). Measured
 *  on the OPEN line, so a blank / bare-`>` body line never skews the amount. */
function fenceIndentToStrip(doc: Text, node: SyntaxNode): number {
  const parent = node.parent;
  if (parent === null) {
    return 0;
  }
  const openLine = doc.lineAt(node.from);
  if (parent.name === "Document") {
    return node.from - openLine.from;
  }
  if (parent.name === "Blockquote") {
    const fenceCol = countColumn(openLine.text, 4, node.from - openLine.from);
    return Math.max(
      0,
      fenceCol - blockquoteContentColumn(openLine.text, node.from - openLine.from)
    );
  }
  return 0;
}

/** The code body of a `FencedCode` node — the code between the fences (fence and
 *  language-tag lines excluded), structural continuation prefix removed; "" when
 *  the block has no body. Works for both backtick (```` ``` ````) and tilde
 *  (`~~~`) fences.
 *
 *  Directly quoted bodies are rebuilt per document line, including lines with
 *  no CodeText. The quote content column recovers residual quote-padding tabs;
 *  fence indentation is removed in columns at absolute 4-column tab stops.
 *  Partly consumed tabs become spaces, while untouched tabs stay literal tabs.
 *  The closing CodeMark bounds these lines so an oversized node.to cannot include
 *  a trailing line (quoll-lezer-table-to-overshoots-trailing-line).
 *  Other bodies use CodeText, stripping spaces per line for top-level fences.
 *
 *  Fence-indent strip: CommonMark removes the open fence's own indentation from
 *  every body line. Lezer leaves that indentation inside CodeText for a top-level
 *  fence AND for a fence nested directly in a blockquote (the `> ` continuation is
 *  a fixed-width marker, independent of the fence indent, so any extra indent
 *  before the fence leaks into the body), so
 *  {@link fenceIndentToStrip} finishes the CommonMark strip for both — measuring
 *  the fence indent from the container's content margin (the open line only, so a
 *  bare-`>`/blank body line can't skew it) so genuine code indentation past the
 *  fence is preserved. A list-nested fence needs no strip: Lezer already folds an
 *  indented list-fence's inner indent into the continuation margin. */
export function fencedCodeBody(state: EditorState, node: FencedCodeNode): string {
  const doc = state.doc;
  const fenceIndent = fenceIndentToStrip(doc, node);
  const codeTexts = node.getChildren("CodeText");
  const closeMark = node.getChildren("CodeMark")[1];
  let body = "";
  if (node.parent?.name === "Blockquote") {
    const lines: string[] = [];
    let lastLine = closeMark ? doc.lineAt(closeMark.from).number - 1 : doc.lineAt(node.to).number;
    // The final empty document line is synthetic, not a quoted body row.
    if (!closeMark && lastLine === doc.lines && doc.line(lastLine).length === 0) {
      lastLine--;
    }
    let textIndex = 0;
    for (let n = doc.lineAt(node.from).number + 1; n <= lastLine; n++) {
      const line = doc.line(n);
      while (textIndex < codeTexts.length && codeTexts[textIndex].to <= line.from) {
        textIndex++;
      }
      const codeText = codeTexts[textIndex];
      const from =
        codeText && codeText.from <= line.to ? Math.max(line.from, codeText.from) : line.to;
      const text =
        codeText && codeText.from <= line.to
          ? doc.sliceString(from, Math.min(line.to, codeText.to))
          : "";
      const offset = from - line.from;
      let column = countColumn(line.text, 4, offset);
      const residual = Math.max(0, column - blockquoteContentColumn(line.text, offset));
      let strip = Math.max(0, fenceIndent - residual);
      let prefix = " ".repeat(Math.max(0, residual - fenceIndent));
      let i = 0;
      while (i < text.length && strip > 0 && (text[i] === " " || text[i] === "\t")) {
        const width = text[i] === "\t" ? 4 - (column % 4) : 1;
        prefix += " ".repeat(Math.max(0, width - strip));
        strip = Math.max(0, strip - width);
        column += width;
        i++;
      }
      lines.push(prefix + text.slice(i));
    }
    body = lines.join("\n");
  } else {
    let rawText = "";
    for (const codeText of codeTexts) {
      rawText = doc.sliceString(codeText.from, codeText.to);
      body += rawText
        .split("\n")
        .map((segment) => stripLeadingSpaces(segment, fenceIndent))
        .join("\n");
    }
    // Drop the synthetic row only when the last raw CodeText includes the
    // document's terminating newline and reaches EOF; a stripped container
    // prefix or indent after it can be a real blank row. Quoted bodies already
    // exclude the final empty document line above.
    if (!closeMark && rawText.endsWith("\n") && codeTexts.at(-1)?.to === doc.length) {
      body = body.slice(0, -1);
    }
  }
  return body;
}

/** The current copy payload of the fenced block whose OPEN line begins at
 *  `openFrom`, or null when no such block exists there (it was deleted / reshaped
 *  since the widget was built). This is the LAZY, click-time resolution: the body
 *  is a tree-walk of the LIVE state rather than a string materialised into the
 *  widget on every rebuild — so typing inside a large block no longer allocates
 *  its (multi-hundred-KB) body per keystroke, yet the button still copies the
 *  CURRENT body because the walk reads the live tree. `openFrom` is the widget's
 *  eq key, recomputed on every rebuild ({@link buildCopyButtons}), so it is always
 *  the live open-line offset: a body edit leaves it fixed (DOM reused), an edit
 *  above the block shifts it (DOM rebuilt). Scopes the walk to the single open
 *  line, matching {@link buildCopyButtons}'s own anchor rule
 *  (`doc.lineAt(node.from).from`) so a blockquote-/list-nested fence still resolves. */
export function fencedCodeBodyAt(state: EditorState, openFrom: OpenLineOffset): string | null {
  const doc = state.doc;
  if (openFrom < 0 || openFrom > doc.length) {
    return null;
  }
  const openLine = doc.lineAt(openFrom);
  let body: string | null = null;
  syntaxTree(state).iterate({
    from: openLine.from,
    to: openLine.to,
    enter: (node) => {
      if (body !== null) {
        return false;
      }
      const fenced = asFencedCodeNode(node);
      if (fenced !== null && doc.lineAt(fenced.from).from === openLine.from) {
        body = fencedCodeBody(state, fenced);
        return false;
      }
      return undefined;
    },
  });
  return body;
}

/** Emit one copy button per fenced code block whose open line is in a visible
 *  range — top-level AND blockquote-/list-NESTED. Read-only surfaces get nothing
 *  (the affordance is interactive, and the read-only editor is a dimmed,
 *  hands-off surface). A nested fence's body carries a `> ` / list-indent
 *  continuation prefix, but {@link fencedCodeBody} strips it (via the parser's
 *  CodeText boundaries), so the copied payload is the code, not the structure. */
export function buildCopyButtons(ctx: BuildContext): DecorationSet {
  if (ctx.state.readOnly) {
    return Decoration.none;
  }
  // The visible-range walk + open-line anchor + de-dup + ordering live in the
  // shared enumerator; here we only inject each button. Inject the click-time
  // body resolver (a stable module-level fn) + the open-line offset key rather
  // than the materialised body: the body is resolved LAZILY at click against the
  // live state (see fencedCodeBodyAt), so a per-keystroke edit inside a large
  // block allocates no body here.
  return buildVisibleFencedCodeWidgets(
    ctx,
    (_node, openFrom) => new CopyButtonWidget(openFrom, fencedCodeBodyAt)
  );
}

/** Selection-INDEPENDENT ViewPlugin holding the copy-button widgets. Parallel to
 *  blockquoteRule (line-only, selection-independent). Rebuild triggers: doc / viewport
 *  / parsed-tree change, plus a readOnly flip (the editableComp reconfigure that
 *  toggles read-only) so the buttons appear/disappear with write capability. An
 *  INLINE point widget is legal from a ViewPlugin — only BLOCK replaces are not.
 *  Module-level const (stable identity) so `view.plugin(fencedCodeCopyButton)`
 *  resolves in tests — mirrors blockquoteRule. */
export const fencedCodeCopyButton = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildCopyButtons(toCtx(view));
    }
    update(u: ViewUpdate): void {
      if (
        u.docChanged ||
        u.viewportChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state) ||
        u.startState.readOnly !== u.state.readOnly
      ) {
        this.decorations = buildCopyButtons(toCtx(u.view));
      }
    }
  },
  { decorations: (v) => v.decorations }
);
