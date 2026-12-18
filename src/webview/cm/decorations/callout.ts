// Pure callout knowledge — the `[!TYPE]` admonition grammar PLUS the marker-row
// conceal geometry, with NO @codemirror/view imports (mirrors fenced-code-body.ts).
// Both block-style.ts (per-line classes + the `-open` corner migration) and
// callout-marker-conceal.ts (the StateField that conceals the marker row) import
// from here; leaving the classification in block-style.ts would force a circular
// import once block-style depends on the conceal predicate — so this is the single
// source of truth both consumers call, and they can never disagree.

import type { syntaxTree } from "@codemirror/language";
import type { EditorSelection, Text } from "@codemirror/state";

import { intersectsAnySelection } from "./shared.js";

// `@lezer/common` is a direct dep as of PR #66 (for the lint incremental
// parser's `TreeFragment`); derive SyntaxNode from syntaxTree's return type
// rather than importing it to avoid widening the direct-dep import surface —
// the same strategy as fenced-code-body.ts / types.ts / block-style.ts.
type Tree = ReturnType<typeof syntaxTree>;
type SyntaxNode = Tree["topNode"];

/** Base class on EVERY line of a recognised callout blockquote (a Blockquote
 *  whose first line is a `[!TYPE]` admonition marker). It is the theme hook for
 *  the shared accent border + tint (cm/theme.ts `.cm-line.quoll-callout`), paired
 *  with the per-type `calloutClassForType` class that supplies the accent value. */
export const CALLOUT_CLASS = "quoll-callout";

/** Class on the FIRST line of a callout (the `[!TYPE]` marker line) whenever that
 *  row is visible: REVEALED (caret inside the block), or concealed down to its title
 *  text. Drives the header font-weight in cm/theme.ts. When an untitled marker row is
 *  concealed it is skipped by block-style and this class is not emitted — the
 *  StateField's zero-height class takes over. */
export const CALLOUT_MARKER_CLASS = "quoll-callout-marker";

/** Class on a CONCEALED UNTITLED marker line (caret OUTSIDE the callout block, and
 *  nothing but the marker on the row). Emitted by the callout-marker-conceal
 *  StateField, which replaces the whole marker row and collapses it to zero height
 *  via this class — the theme copies the five zero-height props of
 *  `.quoll-fenced-code-fence-hidden`. A titled row hides only its marker and stays
 *  visible, so it never carries this class. */
export const CALLOUT_MARKER_HIDDEN_CLASS = "quoll-callout-marker-hidden";

/** The five GitHub/Obsidian admonition types. A `[!TYPE]` first line inside a
 *  blockquote selects a per-type accent colour + icon; any other bracket token
 *  is NOT a callout and the block stays the generic Phase-1 panel. */
export type CalloutType = "note" | "tip" | "important" | "warning" | "caution";

/** Per-type theme hook class (`quoll-callout-note` … `-caution`). */
export function calloutClassForType(type: CalloutType): string {
  return `${CALLOUT_CLASS}-${type}`;
}

/** The `[!TYPE]` admonition token itself (case-insensitive), matched AFTER the
 *  CommonMark quote prefix and content indent have been stripped by
 *  `calloutTypeForLine`. Allows an OPTIONAL Obsidian fold suffix (`-`/`+`) and
 *  requires the closing `]` to be followed by whitespace or end-of-line — so bare
 *  `[!NOTE]` (GitHub), `[!NOTE] title` and `[!NOTE]-` (Obsidian) all match while
 *  `[!NOTEX]` / `[!FOO]` / `[!NOTE]x` do not. */
const CALLOUT_MARKER_RE = /^\[!(note|tip|important|warning|caution)\](?:[-+])?(?=\s|$)/i;

/** The callout type of a blockquote first line, or null when the line is not a
 *  recognised `[!TYPE]` marker (→ generic Phase-1 panel; the structural
 *  unknown-`[!FOO]` fallback).
 *
 *  Strips the CommonMark quote prefix the way Lezer parses it — walking the line
 *  left to right in COLUMNS so tab handling matches the syntax tree exactly, and
 *  classification can never disagree with the rendered blocks:
 *   - up to 3 spaces of initial indent (a 4th space is a top-level indented code
 *     block, never a blockquote);
 *   - one or more `>` markers. Each takes one column of padding: a space, or
 *     the first column of a tab, whose remaining width is content indent
 *     (CommonMark; patched into @lezer/markdown). A further `>` reached while
 *     the running indent is still below the 4-column code threshold opens a
 *     NESTED blockquote;
 *   - the remaining content indent, in columns with tabs advanced to the next
 *     4-column tab stop. 4+ columns is an indented code block, so the `[!TYPE]`
 *     inside it is code, not a marker.
 *
 *  Column-accurate tab handling is why `>\t[!NOTE]` and `   >\t[!NOTE]` are
 *  callouts (a 2- or 3-column indent → a Paragraph) while `>\t\t…` (6 columns)
 *  is an indented CodeBlock and is NOT, and why a tab
 *  BETWEEN markers (`  >\t> [!NOTE]`) still opens a nested callout — each verified
 *  against Lezer across a broad prefix battery. Pure — the sole input is the
 *  first line's text. */
// Exported for tests.
export function calloutTypeForLine(lineText: string): CalloutType | null {
  return matchCalloutMarker(lineText)?.type ?? null;
}

/** The `[!TYPE]` match of a blockquote first line (see `calloutTypeForLine` for the
 *  prefix grammar), with `quoteStart` = the offset of the first `>` (past the 0-3
 *  spaces of initial indent) and `markerEnd` = the offset just past the marker, its
 *  optional fold suffix and the whitespace after it — i.e. where the title text
 *  starts (`lineText.length` when there is no title). */
function matchCalloutMarker(
  lineText: string
): { type: CalloutType; quoteStart: number; markerEnd: number } | null {
  let i = 0;
  let column = 0;
  // Up to 3 spaces of initial indent (spaces only; a leading tab reaches column 4
  // → indented code, and the `>` guard below rejects it).
  for (; i < lineText.length && lineText[i] === " " && column < 3; i++) {
    column += 1;
  }
  if (lineText[i] !== ">") {
    return null;
  }
  const quoteStart = i;
  let contentIndent = 0;
  for (;;) {
    i += 1; // consume the `>` marker
    column += 1;
    let indentStart = column;
    if (lineText[i] === " ") {
      i += 1; // a space is the padding
      column += 1;
      indentStart = column;
    } else if (lineText[i] === "\t") {
      indentStart = column + 1; // a tab's first column is the padding; the loop counts the tab
    }
    for (; i < lineText.length && (lineText[i] === " " || lineText[i] === "\t"); i++) {
      column += lineText[i] === "\t" ? 4 - (column % 4) : 1;
    }
    contentIndent = column - indentStart;
    if (lineText[i] === ">" && contentIndent < 4) {
      continue; // a nested `>` reached before the code threshold
    }
    break;
  }
  if (contentIndent >= 4) {
    return null; // indented code block, not a marker
  }
  const m = CALLOUT_MARKER_RE.exec(lineText.slice(i));
  if (m === null) {
    return null;
  }
  // Skip the same whitespace class the marker's `(?=\s|$)` lookahead accepts, so a
  // marker followed only by e.g. a no-break space is untitled, not a blank title.
  let markerEnd = i + m[0].length;
  while (markerEnd < lineText.length && /\s/.test(lineText[markerEnd])) {
    markerEnd += 1;
  }
  return { type: m[1].toLowerCase() as CalloutType, quoteStart, markerEnd };
}

/** True when `node` sits inside another Blockquote (a nested `> >` inner node).
 *  Callout classification is scoped to the OUTERMOST quote so a line never
 *  receives two conflicting `quoll-callout-{type}` classes — the container's
 *  type wins by construction, not by CSS source-order accident. Also consumed by
 *  block-style.ts to gate the document-model outer-boundary flag (a nested inner
 *  quote / a fenced block inside a quote is never a panel's TRUE outer edge). */
export function hasBlockquoteAncestor(node: SyntaxNode): boolean {
  for (let p = node.parent; p !== null; p = p.parent) {
    if (p.name === "Blockquote") {
      return true;
    }
  }
  return false;
}

/** The callout type of the OUTERMOST blockquote `node`, or null when `node` is a
 *  nested inner quote (a `> >` child — the container's type wins) OR its first
 *  line is not a recognised `[!TYPE]` marker. The single classification entry both
 *  block-style.ts and the conceal StateField call. */
export function calloutTypeForOutermost(doc: Text, node: SyntaxNode): CalloutType | null {
  return hasBlockquoteAncestor(node) ? null : calloutTypeForLine(doc.lineAt(node.from).text);
}

/** True when any selection range intersects the callout `node`'s FULL line span —
 *  the BLOCK-SCOPED reveal predicate (parity with fencedCodeBlockRevealed). A caret
 *  ANYWHERE in the block (the marker row OR any body line) reveals the editable
 *  `[!TYPE]` source; leaving the block conceals it. `node.to - 1` resolves the last
 *  CONTENT line even if a future Lezer overshoots node.to onto a trailing line
 *  (quoll-lezer-table-to-overshoots-trailing-line); boundary-inclusive via
 *  intersectsAnySelection. */
function calloutBlockRevealed(doc: Text, selection: EditorSelection, node: SyntaxNode): boolean {
  return intersectsAnySelection(selection, doc.lineAt(node.from).from, doc.lineAt(node.to - 1).to);
}

/** The span a callout conceals while the caret is outside it, plus `hidesLine`.
 *  Untitled (nothing but whitespace after the marker): `hidesLine` is true and the
 *  span is the whole first line, which collapses to zero height. Titled: `hidesLine`
 *  is false and the span runs from the first `>` to where the title text starts (past
 *  the `[!TYPE]` match, its optional `+`/`-` fold suffix and the whitespace after it);
 *  the row stays visible as the callout's title row. The 0-3 spaces of indent before
 *  `>` stay visible, exactly as blockquote-reveal leaves them on the body rows, so the
 *  title lines up with the body. null when `node` is not an outermost callout, or the
 *  callout is marker-ONLY (no body line — concealing would leave nothing to show).
 *  Selection-INDEPENDENT; the ONE computation the conceal StateField's replace, its
 *  exclusion zone and block-style's corner migration all derive from. */
export function calloutConcealSpan(
  doc: Text,
  node: SyntaxNode
): { from: number; to: number; hidesLine: boolean } | null {
  if (hasBlockquoteAncestor(node)) {
    return null;
  }
  const firstLine = doc.lineAt(node.from);
  const match = matchCalloutMarker(firstLine.text);
  if (match === null || doc.lineAt(node.to - 1).number === firstLine.number) {
    return null; // not a callout, or marker-only: NEVER conceal a bodyless callout
  }
  const hidesLine = match.markerEnd === firstLine.length;
  return {
    from: hidesLine ? firstLine.from : firstLine.from + match.quoteStart,
    to: firstLine.from + match.markerEnd,
    hidesLine,
  };
}

/** {@link calloutConcealSpan} for the CURRENT selection: null when the block is
 *  revealed (a selection intersects it). The predicate block-style.ts calls, so the
 *  `-open` corner migration and the StateField's conceal can never disagree. */
export function calloutMarkerConceal(
  doc: Text,
  selection: EditorSelection,
  node: SyntaxNode
): { from: number; to: number; hidesLine: boolean } | null {
  const span = calloutConcealSpan(doc, node);
  if (span === null || calloutBlockRevealed(doc, selection, node)) {
    return null;
  }
  return span;
}
