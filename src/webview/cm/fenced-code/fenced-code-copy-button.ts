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

const TAB_STOP = 4;

/** A position on one line, in both bytes and columns. A tab can be partly
 *  consumed: `col` then sits inside the tab at `i`, which starts at `start`. */
interface Cursor {
  readonly text: string;
  i: number;
  start: number;
  col: number;
}

/** The column just past the character at `c.i`. */
function charEnd(c: Cursor): number {
  return c.text[c.i] === "\t" ? c.start + TAB_STOP - (c.start % TAB_STOP) : c.start + 1;
}

/** Consume up to `max` columns of spaces / tabs, splitting a tab when needed. */
function skipColumns(c: Cursor, max: number): void {
  let left = max;
  while (left > 0 && (c.text[c.i] === " " || c.text[c.i] === "\t")) {
    const end = charEnd(c);
    const take = Math.min(left, end - c.col);
    c.col += take;
    left -= take;
    if (c.col === end) {
      c.i++;
      c.start = end;
    }
  }
}

/** The rest of the line from the cursor; a partly consumed tab's later columns
 *  become spaces. */
function rest(c: Cursor): string {
  return c.col > c.start
    ? " ".repeat(charEnd(c) - c.col) + c.text.slice(c.i + 1)
    : c.text.slice(c.i);
}

/** Consume a quote marker: up to 3 columns of indent, `>`, one padding column. */
function skipQuoteMark(c: Cursor): void {
  skipColumns(c, 3);
  if (c.col === c.start && c.text[c.i] === ">") {
    c.i++;
    c.start = c.col = c.col + 1;
    skipColumns(c, 1);
  }
}

/** On a list item's opening row: its marker, then 1–4 columns of gap (only 1
 *  when the gap is wider or nothing follows it). An item opening on a blank row
 *  still takes that 1 column, even past the line's end, so its content margin
 *  is the marker's width + 1. */
function skipListMarker(c: Cursor, item: SyntaxNode, lineFrom: number): void {
  const marker = item.firstChild;
  if (marker === null) {
    return;
  }
  c.i = marker.to - lineFrom;
  c.start = c.col = countColumn(c.text, TAB_STOP, c.i);
  const after = { ...c };
  skipColumns(after, Number.POSITIVE_INFINITY);
  const gap = after.col - c.col;
  const content = c.col + (gap >= 1 && gap <= 4 && after.i < c.text.length ? gap : 1);
  skipColumns(c, content - c.col);
  if (c.i === c.text.length) {
    c.start = c.col = content;
  }
}

/** Move past the containers `chain` (outermost first) on document line `n`, the
 *  way CommonMark reads them: a quote consumes its marker; a list item consumes
 *  its marker and gap on its opening row, the whole of a blank row, and its
 *  content margin (`margins[depth]`, in columns) on any other row. */
function skipContainers(
  doc: Text,
  chain: readonly SyntaxNode[],
  margins: readonly number[],
  n: number
): Cursor {
  const line = doc.line(n);
  const c: Cursor = { text: line.text, i: 0, start: 0, col: 0 };
  chain.forEach((node, depth) => {
    if (node.name === "Blockquote") {
      skipQuoteMark(c);
    } else if (doc.lineAt(node.from).number === n) {
      skipListMarker(c, node, line.from);
    } else if (/^[ \t]*$/.test(c.text.slice(c.i))) {
      c.start = c.col = countColumn(c.text, TAB_STOP);
      c.i = c.text.length;
    } else {
      skipColumns(c, margins[depth]);
    }
  });
  return c;
}

/** Each list item's content margin: its content column on its opening row,
 *  past the containers outside it there. */
function listMargins(doc: Text, chain: readonly SyntaxNode[]): number[] {
  const margins: number[] = [];
  chain.forEach((node, depth) => {
    const n = doc.lineAt(node.from).number;
    margins.push(
      node.name === "ListItem"
        ? skipContainers(doc, chain.slice(0, depth + 1), margins, n).col -
            skipContainers(doc, chain.slice(0, depth), margins, n).col
        : 0
    );
  });
  return margins;
}

/** The code body of a `FencedCode` node — the code between the fences (fence and
 *  language-tag lines excluded), structural prefixes removed; "" when the block
 *  has no body. Works for both backtick (```` ``` ````) and tilde (`~~~`) fences.
 *
 *  Each body row is rebuilt from its document line rather than from lezer's
 *  CodeText, which cannot start inside a tab: the row's quote markers and list
 *  margins are consumed in columns ({@link skipContainers}), then up to the
 *  fence's own indent (its open-line column past those containers). A tab partly
 *  consumed leaves its later columns as spaces; untouched tabs stay literal.
 *  This is CommonMark's reading, and commonmark.js is the test oracle.
 *
 *  The closing CodeMark bounds the rows so an oversized node.to cannot include a
 *  trailing line (quoll-lezer-table-to-overshoots-trailing-line); an unclosed
 *  fence runs to node.to, less the synthetic empty line after a final newline. */
// Exported for tests.
export function fencedCodeBody(state: EditorState, node: FencedCodeNode): string {
  const doc = state.doc;
  const chain: SyntaxNode[] = [];
  for (let p = node.parent; p !== null; p = p.parent) {
    if (p.name === "Blockquote" || p.name === "ListItem") {
      chain.unshift(p);
    }
  }
  const margins = listMargins(doc, chain);
  const openLine = doc.lineAt(node.from);
  const fenceIndent =
    countColumn(openLine.text, TAB_STOP, node.from - openLine.from) -
    skipContainers(doc, chain, margins, openLine.number).col;
  const closeMark = node.getChildren("CodeMark")[1];
  let lastLine = closeMark ? doc.lineAt(closeMark.from).number - 1 : doc.lineAt(node.to).number;
  if (!closeMark && lastLine === doc.lines && doc.line(lastLine).length === 0) {
    lastLine--;
  }
  const rows: string[] = [];
  for (let n = openLine.number + 1; n <= lastLine; n++) {
    const c = skipContainers(doc, chain, margins, n);
    skipColumns(c, fenceIndent);
    rows.push(rest(c));
  }
  return rows.join("\n");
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
// Exported for tests.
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
 *  continuation prefix, but {@link fencedCodeBody} strips it per row, so the
 *  copied payload is the code, not the structure. */
// Exported for tests.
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
