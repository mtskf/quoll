// The heading model: what counts as a heading, and the text each consumer reads
// from one. `headingAt` is the only place that reads heading node names. Every
// heading carries its `kind`, and each consumer states which kinds it takes, so
// that adding a kind for one never widens another by accident:
//
//   - fragment links (link-resolve.ts): every kind, because GitHub gives each an
//     anchor.
//   - outline, section folds, rhythm padding: every kind except "setext-nascent".
//   - heading-increment / duplicate-heading-text (lint/heading-scan.ts) and the
//     `#` reveal: "atx".
//
// The text differs per consumer too: headingDisplayText (the source text without
// the heading syntax) for the outline, headingSlugSource + slugifyHeadingText for
// anchors, and atxHeadingText plus the rule's own whitespace collapsing for lint.
// The intended differences are pinned row by row in
// test/webview/helpers/heading-corpus.ts.
//
// The Tree type is derived from syntaxTree's return type per repo convention
// (avoids widening the @lezer/common direct-dep import surface; see
// decorations/types.ts).

import type { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { gfmParser } from "../../markdown/gfm-parser.js";
import { decodeNumericEntity } from "../../markdown/numeric-entity.js";
import { leadingFrontmatterEnd } from "./frontmatter/detect.js";
import { decodeNamedEntity } from "./named-entity.js";

type Tree = ReturnType<typeof syntaxTree>;

/** Lezer's heading node names, capturing the syntax and the level digit. */
const HEADING_NODE = /^(ATX|Setext)Heading([1-6])$/;

/** "setext-nascent" is a Setext heading whose underline is a SINGLE `-`/`=`: the
 *  shape a user types en route to a bullet list, NOT an intentional multi-char
 *  `---`/`===` heading. Quoll shows it as a paragraph; see
 *  decorations/setext-nascent-reveal.ts for the full rationale. */
type HeadingKind = "atx" | "setext" | "setext-nascent";

export type Heading = { kind: HeadingKind; level: number; from: number; to: number };

/** The heading `node` is, or null when it is not a heading. */
export function headingAt(node: SyntaxNodeRef): Heading | null {
  const m = HEADING_NODE.exec(node.name);
  if (!m) {
    return null;
  }
  const kind = m[1] === "ATX" ? "atx" : setextKind(node.node);
  return { kind, level: Number(m[2]), from: node.from, to: node.to };
}

/** The underline is a Setext heading's last child and its only HeaderMark. The
 *  mark excludes trailing whitespace, so a mid-typing `Foo\n- ` is still nascent. */
function setextKind(node: SyntaxNode): HeadingKind {
  const mark = node.lastChild;
  return mark?.name === "HeaderMark" && mark.to - mark.from === 1 ? "setext-nascent" : "setext";
}

/** Walk `tree` for the headings of `state`'s document, in document order.
 *  Descends into every block so headings nested in blockquotes / list items are
 *  included. Leading frontmatter is skipped: Lezer does not know it, so its last
 *  key and closing fence (`title: x` / `---`) parse as a Setext heading, and a
 *  `# comment` line as an ATX one. */
export function collectHeadings(state: EditorState, tree: Tree): Heading[] {
  const bodyStart = leadingFrontmatterEnd(state);
  const headings: Heading[] = [];
  tree.iterate({
    enter: (node) => {
      const heading = headingAt(node);
      if (heading && heading.from >= bodyStart) {
        headings.push(heading);
      }
    },
  });
  return headings;
}

/** The text of an ATX heading's node span: the closing `#` run and the opener
 *  removed, then trimmed. Inline markup and internal whitespace stay as typed.
 *
 *  Closing run first: in an empty heading like `# #` the single space is what makes
 *  the trailing hash a closing sequence, so stripping the opener first would
 *  consume it and leave a stray `#`. CommonMark needs whitespace before a closing
 *  run, so "C#" keeps its hash. The lookbehind keeps a long whitespace run linear:
 *  without it the match is retried from every space in the run. Total. */
export function atxHeadingText(raw: string): string {
  return raw
    .replace(/(?<![ \t])[ \t]+#+[ \t]*$/, "")
    .replace(/^#{1,6}(?:[ \t]+|$)/, "")
    .trim();
}

/** The lines of a Setext heading as typed, without its underline and the `QuoteMark`
 *  that each continuation line carries within the span inside a blockquote. */
function setextLines(state: EditorState, tree: Tree, { from, to }: Heading): string {
  let text = "";
  let cursor = from;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      // `>= cursor`: iterate also visits a node that only touches `from`, such as
      // the QuoteMark of `>Alpha`.
      if ((node.name === "HeaderMark" || node.name === "QuoteMark") && node.from >= cursor) {
        text += state.doc.sliceString(cursor, node.from);
        cursor = node.to;
      }
    },
  });
  return text + state.doc.sliceString(cursor, to);
}

/** The heading's SOURCE text on one line, as an outline row shows it: without the
 *  heading syntax, but with inline markup as typed.
 *
 *  The lines of a Setext heading are joined with a single space. */
export function headingDisplayText(state: EditorState, tree: Tree, heading: Heading): string {
  if (heading.kind === "atx") {
    return atxHeadingText(state.doc.sliceString(heading.from, heading.to));
  }
  return setextLines(state, tree, heading)
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .trim();
}

/** Inline nodes dropped before slugging. The contract is GITHUB PARITY — the
 *  slug should match the anchor GitHub would mint for the same heading — NOT
 *  "whatever Quoll happens to hide". Those two rules agree almost everywhere and
 *  where they differ GitHub wins. In raw HTML, `HTMLTag` and `Comment` are
 *  dropped even though no Quoll decoration conceals them, because
 *  `# A <em>x</em> B` is `a-x-b` on GitHub and an anchor a reader copies from
 *  GitHub has to resolve here. Numeric references Quoll leaves visible as source
 *  are the other case (below).
 *
 *  Named and numeric references the parser sees as `Entity` nodes in retained
 *  content are decoded, as on GitHub — including the controls and bidi marks
 *  whose references Quoll leaves visible as source. Inline code stays literal,
 *  and so does a name that HTML does not define.
 *
 *  Membership measured against the real Lezer GFM tree: `LinkMark` covers `[`, `]`, `(`,
 *  `)` and an image's `![`, and `Comment` / `ProcessingInstruction` are the raw-HTML forms
 *  (`<!-- … -->`, `<? … ?>`) GitHub omits from an anchor. Content-bearing wrappers (`Link`,
 *  `Image`, `StrongEmphasis`, `Autolink`, …) are absent on purpose: excluding a wrapper
 *  would delete the text it wraps. So is `URL`, because a bare or `<…>` URL is visible
 *  text; a link's destination and title go with the tail that its `(` opens, in
 *  withoutMarkup. That also reads `HeaderMark`, `QuoteMark` and `InlineCode`, whose
 *  surrounding or inner whitespace needs care. `LinkLabel` is dropped by name only because
 *  headingSlugSource first sets apart every pair that is not a reference.
 *
 *  Known divergences: GitHub leaves an image's alt text and a character like `½` out of
 *  the anchor, and Quoll keeps them. The others come from how Lezer parses:
 *  - `Entity` stops at 30 characters after the `&`, which leaves one HTML name
 *    literal, `&CounterClockwiseContourIntegral;`.
 *  - Any `[a]` is a link, defined or not. A link cannot hold another, so in
 *    `[x [a] y][ref]` the `[ref]` is not paired and the slug keeps `ref`. Emphasis
 *    cannot cross its brackets, so `[_a] b_` keeps its underscores. Looking up a lone
 *    `[a]` would fix both, but then the slug of `## [1.2.0]` would hang on a
 *    definition, and a partial tree would end the index there (buildSlugIndex).
 *  - A title that starts on the line after its definition and spans lines is a
 *    paragraph, which takes in the definitions right after it, so those count as
 *    undefined. The definition itself is still read. */
const SLUG_EXCLUDED_NODES = new Set([
  "LinkMark",
  "LinkLabel",
  "EmphasisMark",
  "StrikethroughMark",
  "HTMLTag",
  "Comment",
  "ProcessingInstruction",
]);

/** The text of `[from, to)` within `node`, on one line. In a blockquote, a line after
 *  the first starts with a `QuoteMark` that is not part of the text. */
function innerText(state: EditorState, node: SyntaxNode, from: number, to: number): string {
  let text = "";
  let cursor = from;
  for (const mark of node.getChildren("QuoteMark")) {
    if (mark.from >= cursor && mark.to <= to) {
      text += `${state.doc.sliceString(cursor, mark.from)} `;
      cursor = mark.to;
    }
  }
  return (text + state.doc.sliceString(cursor, to)).replace(/\n/g, " ");
}

/** The label that a `LinkLabel` looks up: its own text, or in `[a][]` the link's. */
function lookupKey(state: EditorState, label: SyntaxNode): string {
  const link = label.parent;
  if (label.to - label.from > 2 || link === null) {
    return foldLabel(innerText(state, label, label.from + 1, label.to - 1));
  }
  const opener = link.name === "Image" ? 2 : 1;
  return foldLabel(innerText(state, link, link.from + opener, label.from - 1));
}

/** A label's text as CommonMark matches it. Only spaces and tabs are trimmed and
 *  collapsed: a no-break space is an ordinary character. Lower then upper case makes
 *  `ß` and `SS` meet; dotless `ı` is left alone, because its upper case is that of `i`. */
function foldLabel(text: string): string {
  const spaced = text.replace(/[ \t]+/g, " ").replace(/^ | $/g, "");
  return spaced.replace(/[^ı]+/g, (run) => run.toLowerCase().toUpperCase());
}

/** The link reference definitions that a tree shows. */
export type ReferenceLabels = {
  readonly defined: ReadonlySet<string>;
  /** False when the tree stops short of the document's end, so that a label not in
   *  `defined` may still be defined further down. */
  readonly complete: boolean;
};

/** Read them once per tree, for headingSlugSource. Leading frontmatter is skipped, as
 *  in collectHeadings. Definitions are blocks, so inline content is not walked.
 *  Total: `sliceString` clamps a stale tree's span. */
export function referenceLabels(state: EditorState, tree: Tree): ReferenceLabels {
  const bodyStart = leadingFrontmatterEnd(state);
  const defined = new Set<string>();
  tree.iterate({
    enter: (node) => {
      if (node.name === "LinkReference" && node.from >= bodyStart) {
        const label = node.node.getChild("LinkLabel");
        if (label) {
          defined.add(lookupKey(state, label));
        }
      }
      return node.type.isTop || node.type.is("BlockContext");
    },
  });
  return { defined, complete: tree.length >= state.doc.length };
}

/** Where the label of each reference in `[from, to)` starts that `defined` lacks. */
function undefinedLabelStarts(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number,
  defined: ReadonlySet<string>
): number[] {
  const starts: number[] = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === "LinkLabel" && !defined.has(lookupKey(state, node.node))) {
        starts.push(node.from);
      }
    },
  });
  return starts;
}

/** Put between the `]` and `[` of an undefined reference, so that Lezer does not pair
 *  them. WORD JOINER, because slugifyHeadingText drops it. */
const PAIR_BREAK = "\u2060";

/** How often a heading is parsed again to break undefined pairs. A chain needs two
 *  rounds. Only text built so that each break moves the code spans after it needs one
 *  per pair, and the limit keeps that from costing quadratic time on each edit. */
const MAX_BREAK_ROUNDS = 8;

/** `heading` with its inline MARKUP ranges removed, the gaps stitched back together
 *  and the `Entity` nodes in the retained content decoded (unknown names, and references inside inline code, remain literal) —
 *  the text to slug. This, not the raw source, is what the fragment-link
 *  resolver slugs, so `# A [link](b)` is addressable as `#a-link` (GitHub's
 *  answer, and also what a reader of a Quoll document sees once the syntax is
 *  hidden) instead of `#a-linkb`.
 *  headingDisplayText cannot do this job: it keeps the inline markup, because the
 *  outline shows the source text.
 *
 *  "Markup" means SLUG_EXCLUDED_NODES and the `(…)` tail of an inline link. The
 *  label of a reference is markup only when `labels` (referenceLabels) has its
 *  definition. Otherwise `[a][b]` is ordinary text on GitHub, but Lezer pairs it
 *  without looking `b` up, which hides the inline content of `b` and can take the
 *  `[b]` that belongs to `[b][ref]`. So the heading is parsed again with those pairs
 *  kept apart, until none is left. Breaking one pair can expose the next, and each
 *  round breaks every pair it sees. A heading that still has one after
 *  MAX_BREAK_ROUNDS loses that label, a divergence no real heading should reach.
 *  Read SLUG_EXCLUDED_NODES's contract before adding to it. It is GitHub parity,
 *  not "what Quoll conceals"; the two diverge on raw HTML and on numeric references
 *  Quoll leaves visible as source.
 *
 *  Returns null when a label is undefined in an incomplete tree: its definition may
 *  be further down, so the slug is not known yet.
 *
 *  Returns the stitched text unslugged. Its spaces are the ones GitHub counts,
 *  including those around a removed node (`A <!-- x --> B` keeps two). Whitespace that
 *  is in the source but not in the rendered text becomes a `\n`, which
 *  slugifyHeadingText drops and legacyHeadingSlug still reads as whitespace.
 *
 *  TOTAL BY CONTRACT — reachable from a decoration provider via link-resolve.ts.
 *  `sliceString` is the only primitive here that a bad span can make throw, so a
 *  span that is not fully inside `state.doc` (a stale tree over a shortened
 *  document — the same hazard link-resolve.ts's index guard exists for) returns ""
 *  rather than slicing. `tree.iterate` over an out-of-document range does not
 *  throw. Nor do the two parses of heading text: decodeNamedEntity's DOMParser
 *  (an HTML parse has no error result, and the webview always has the global; a
 *  test needs a DOM environment) and the Lezer parse of a heading with an
 *  undefined reference, which accepts any string. */
export function headingSlugSource(
  state: EditorState,
  tree: Tree,
  heading: Heading,
  labels: ReferenceLabels
): string | null {
  const { from, to } = heading;
  if (from < 0 || to > state.doc.length || from > to) {
    return "";
  }
  let breaks = undefinedLabelStarts(state, tree, from, to, labels.defined);
  if (breaks.length === 0) {
    return withoutMarkup(state, tree, from, to);
  }
  if (!labels.complete) {
    return null;
  }
  let doc = state.doc.sliceString(from, to);
  if (heading.kind !== "atx") {
    // The content lines stay byte for byte, because their breaks and whitespace can
    // decide how the text is read. The last line is only the underline's indentation,
    // which belongs to the container, so the underline is written anew.
    const lines = setextLines(state, tree, heading);
    doc = `${lines.slice(0, lines.lastIndexOf("\n"))}\n===`;
  }
  for (let round = 1; ; round += 1) {
    const line = EditorState.create({ doc });
    const lineTree = gfmParser.parse(doc);
    breaks = undefinedLabelStarts(line, lineTree, 0, doc.length, labels.defined);
    if (breaks.length === 0 || round > MAX_BREAK_ROUNDS) {
      return withoutMarkup(line, lineTree, 0, doc.length);
    }
    const text = doc;
    doc = [0, ...breaks].map((at, i) => text.slice(at, breaks[i])).join(PAIR_BREAK);
  }
}

/** The first position in `[pos, to)` that is not a space or tab, or `to`. */
function skipBlanks(state: EditorState, pos: number, to: number): number {
  let at = pos;
  while (at < to && /[ \t]/.test(state.doc.sliceString(at, at + 1))) {
    at += 1;
  }
  return at;
}

/** The text of an `InlineCode` node as CommonMark renders it: a line break is a space,
 *  and one space of padding goes when both ends have it and there is other content. The
 *  padding becomes a `\n` (see headingSlugSource). */
function inlineCodeText(state: EditorState, node: SyntaxNode): string {
  const end = node.lastChild?.from ?? node.to;
  let cursor = node.firstChild?.to ?? node.from;
  let text = "";
  for (const mark of node.getChildren("QuoteMark")) {
    text += state.doc.sliceString(cursor, mark.from);
    cursor = skipBlanks(state, mark.to, end);
  }
  text = (text + state.doc.sliceString(cursor, end)).replace(/\n[ \t]*/g, " ");
  return text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text)
    ? `\n${text.slice(1, -1)}\n`
    : text;
}

/** The text of `[from, to)`, a whole heading, without its markup. See headingSlugSource.
 *  The lookbehinds keep a long whitespace run linear, as in atxHeadingText. */
function withoutMarkup(state: EditorState, tree: Tree, from: number, to: number): string {
  let text = "";
  let cursor = from;
  // Spaces and tabs around a line break are not rendered.
  const textUpTo = (end: number) =>
    state.doc.sliceString(cursor, end).replace(/(?<![ \t])[ \t]*\n[ \t]*/g, "\n");
  // Nor are those before a block mark or the end of the heading.
  const lineUpTo = (end: number) => textUpTo(end).replace(/(?<![ \t])[ \t]+$/, "");
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === "HeaderMark" || node.name === "QuoteMark") {
        if (node.from >= cursor) {
          text += lineUpTo(node.from);
          cursor = skipBlanks(state, node.to, to);
        }
        return;
      }
      if (node.name === "InlineCode") {
        if (node.from >= cursor) {
          text += textUpTo(node.from) + inlineCodeText(state, node.node);
          cursor = node.to;
        }
        return false;
      }
      // Decode an `Entity` for GitHub parity, even a numeric one that
      // numeric-entity-reveal leaves visible as source (inline code has no
      // Entity nodes, so it stays literal). `node.from >= cursor` skips an
      // entity inside an already-dropped range (a link title or destination).
      if (node.name === "Entity") {
        if (node.from >= cursor && node.to <= to) {
          const raw = state.doc.sliceString(node.from, node.to);
          const decoded = decodeNumericEntity(raw) ?? decodeNamedEntity(raw);
          if (decoded !== null) {
            text += textUpTo(node.from) + decoded;
            cursor = node.to;
          }
        }
        return;
      }
      if (!SLUG_EXCLUDED_NODES.has(node.name)) {
        return;
      }
      if (node.from > cursor) {
        text += textUpTo(node.from);
      }
      // Math.max, not a bare assign: an excluded node can sit inside another
      // excluded node's range (the enter order is pre-order, so the parent is
      // consumed first), and a bare assign would rewind the cursor and re-emit
      // bytes already written.
      cursor = Math.max(cursor, node.to);
      // A `(` mark opens the tail of an inline link or image: destination, title and
      // the whitespace between them, up to the link's end. All of it is markup, but a gap
      // between the parts leaves its `\n` (see headingSlugSource).
      if (node.name === "LinkMark" && state.doc.sliceString(node.from, node.to) === "(") {
        for (let part = node.node.nextSibling; part !== null; part = part.nextSibling) {
          if (part.from > cursor) {
            text += "\n";
          }
          cursor = Math.max(cursor, part.to);
        }
      }
    },
  });
  return cursor < to ? text + lineUpTo(to) : text;
}

/** GitHub's anchor for a heading's text: lowercase, drop everything that is not a
 *  letter / number / combining mark / `_` / `-` / space, then turn EACH space into a
 *  hyphen, so `A & B` is `a--b`. Only U+0020 counts as a space: a tab, a no-break space
 *  and a line break are dropped. Nothing is trimmed, because GitHub gives `🚧 Work` the
 *  anchor `-work`. Unicode-aware (`\p{L}\p{N}\p{M}`) so a Japanese or accented heading
 *  slugs to itself rather than to the empty string.
 *
 *  It makes no claim about WHAT it is handed: it slugs whatever string arrives. Feeding
 *  it raw source would leak a link's destination (`A [link](b)` → `a-linkb` where GitHub
 *  says `a-link`); that is why the fragment-link resolver feeds it headingSlugSource
 *  (markup nodes removed) and not headingDisplayText.
 *
 *  The duplicate-heading counter is NOT here: it is positional, so it belongs
 *  to the index in link-resolve.ts, not to a per-string function.
 *
 *  NFC first, because both sides run through this one function and they can
 *  arrive in different normalisation forms: a heading pasted from macOS may be
 *  NFD (`e` + U+0301) while the fragment someone types is NFC (`é`). Without
 *  the normalise those are different strings and the link silently never
 *  matches. The output must also be NFC so re-slugifying an offered fragment
 *  yields the same key. `String.prototype.normalize` is total, so it costs no totality.
 *
 *  TOTAL BY CONTRACT — reachable from a decoration provider via
 *  link-resolve.ts. Regex + string methods only; nothing here can throw. */
export function slugifyHeadingText(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/ /g, "-")
    .normalize("NFC");
}

/** The slug that Quoll 0.2.0 and earlier gave the same text: trimmed, with every
 *  whitespace run as one hyphen (`A & B` was `a-b`). FROZEN: it exists so that links
 *  written for those versions keep working (link-resolve.ts), so it must not follow a
 *  change to slugifyHeadingText. Total, like it. */
export function legacyHeadingSlug(text: string): string {
  return text
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .normalize("NFC");
}
