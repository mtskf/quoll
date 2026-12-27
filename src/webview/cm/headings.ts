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
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { decodeNumericEntity } from "../../markdown/numeric-entity.js";
import { leadingFrontmatterEnd } from "./frontmatter/detect.js";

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
 *  run, so "C#" keeps its hash. Total. */
export function atxHeadingText(raw: string): string {
  return raw
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/^#{1,6}(?:[ \t]+|$)/, "")
    .trim();
}

/** The heading's SOURCE text on one line, as an outline row shows it: without the
 *  heading syntax, but with inline markup as typed.
 *
 *  A Setext heading needs the tree: its underline is a `HeaderMark`, and inside a
 *  blockquote each continuation line carries a `QuoteMark` within the heading's
 *  span. Its lines are joined with a single space. */
export function headingDisplayText(state: EditorState, tree: Tree, heading: Heading): string {
  const { kind, from, to } = heading;
  if (kind === "atx") {
    return atxHeadingText(state.doc.sliceString(from, to));
  }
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
  text += state.doc.sliceString(cursor, to);
  return text.replace(/[ \t]*\n[ \t]*/g, " ").trim();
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
 *  Parity is close, not exact: named entities are not decoded, so `# A &amp; B`
 *  slugs `a-amp-b` where GitHub resolves the entity first and drops the `&` as
 *  punctuation. Numeric references the parser sees as `Entity` nodes in retained
 *  content are decoded, as on GitHub — including the controls and bidi marks
 *  whose references Quoll leaves visible as source. Inline code stays literal.
 *
 *  Membership measured against the real Lezer GFM tree: `HeaderMark` covers the
 *  opener, the closing `#` run and a Setext underline (which is why
 *  headingSlugSource needs no heading regex), `LinkMark` covers `[`, `]`, `(`,
 *  `)` and an image's `![`, `LinkTitle` is the `"tooltip"` tail of `[x](u "tooltip")`, and `Comment` /
 *  `ProcessingInstruction` are the raw-HTML forms (`<!-- … -->`, `<? … ?>`)
 *  GitHub omits from an anchor. Content-bearing wrappers (`Link`, `Image`, `StrongEmphasis`,
 *  `InlineCode`, `Autolink`, …) are absent on purpose: excluding a wrapper would
 *  delete the text it wraps. `QuoteMark` (the `>` of a quoted Setext heading's
 *  continuation line) is absent because slugifyHeadingText drops it as punctuation.
 *
 *  `URL` is conditional and must NEVER be dropped by name alone — see the
 *  destination gate in headingSlugSource.
 *
 *  Known divergence: a reference link's label survives (`# [a][ref]` slugs
 *  `aref`, GitHub says `a`). Excluding `LinkLabel` would be wrong for an
 *  UNDEFINED reference, which GitHub renders — and slugs — literally, and
 *  telling the two apart means resolving the document's link definitions.
 *  Quoll shows the label either way, so the slug matches what is on screen. */
const SLUG_EXCLUDED_NODES = new Set([
  "HeaderMark",
  "LinkMark",
  "LinkTitle",
  "URL",
  "CodeMark",
  "EmphasisMark",
  "StrikethroughMark",
  "HTMLTag",
  "Comment",
  "ProcessingInstruction",
]);

/** The two node names under which a `URL` is a link/image DESTINATION. Anywhere
 *  else a `URL` node is rendered content, not markup — see the parent gate. */
const URL_DESTINATION_PARENTS = new Set(["Link", "Image"]);

/** The heading at `[from, to)` with its inline MARKUP ranges removed and the
 *  gaps stitched back together and numeric `Entity` nodes in the retained content
 *  decoded (named entities, and references inside inline code, remain literal) —
 *  the text to slug. This, not the raw source, is what the fragment-link
 *  resolver slugs, so `# A [link](b)` is addressable as `#a-link` (GitHub's
 *  answer, and also what a reader of a Quoll document sees once the syntax is
 *  hidden) instead of `#a-linkb`.
 *  headingDisplayText cannot do this job: it keeps the inline markup, because the
 *  outline shows the source text.
 *
 *  "Markup" means SLUG_EXCLUDED_NODES plus the parent gate below — read that
 *  set's contract before adding to it. It is GitHub parity, not "what Quoll
 *  conceals"; the two diverge on raw HTML and on numeric references Quoll leaves
 *  visible as source.
 *
 *  Returns the stitched text unslugged and untrimmed — the caller pipes it
 *  through slugifyHeadingText, which trims and collapses the whitespace the
 *  removed marks leave behind.
 *
 *  TOTAL BY CONTRACT — reachable from a decoration provider via link-resolve.ts.
 *  `sliceString` is the only throwing primitive here, so a span that is not
 *  fully inside `state.doc` (a stale tree over a shortened document — the same
 *  hazard link-resolve.ts's index guard exists for) returns "" rather than
 *  slicing. `tree.iterate` over an out-of-document range does not throw. */
export function headingSlugSource(
  state: EditorState,
  tree: Tree,
  from: number,
  to: number
): string {
  if (from < 0 || to > state.doc.length || from > to) {
    return "";
  }
  let text = "";
  let cursor = from;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      // Decode a numeric `Entity` for GitHub parity, even one that
      // numeric-entity-reveal leaves visible as source (inline code has no
      // Entity nodes, so it stays literal). `node.from >= cursor` skips an
      // entity inside an already-dropped range (a link title or destination).
      if (node.name === "Entity") {
        if (node.from >= cursor && node.to <= to) {
          const decoded = decodeNumericEntity(state.doc.sliceString(node.from, node.to));
          if (decoded !== null) {
            text += state.doc.sliceString(cursor, node.from) + decoded;
            cursor = node.to;
          }
        }
        return;
      }
      if (!SLUG_EXCLUDED_NODES.has(node.name)) {
        return;
      }
      // `URL` is markup ONLY as a link/image destination, and "destination" is
      // a POSITIONAL fact, not a parental one. GFM emits `URL` for four things:
      //   `[text](dest)`            destination  — parent Link,  prev `(`
      //   `[https://x](dest)`       LINK TEXT    — parent Link,  prev `[`
      //   `![https://x](u.png)`     ALT TEXT     — parent Image, prev `![`
      //   `<https://x>` / bare      content      — parent Autolink / the heading
      // Autolinking fires inside link text and alt text too, so the first two
      // share a parent and only the preceding LinkMark tells them apart. Gating
      // on the parent alone dropped the visible text of `# [https://x](dest)`
      // along with its destination, leaving the empty slug — a heading with no
      // anchor at all, which is precisely the regression this gate was added to
      // close. Match on the `(` instead: everything else is content.
      if (node.name === "URL") {
        const parent = node.node.parent;
        const prev = node.node.prevSibling;
        const isDestination =
          parent !== null &&
          URL_DESTINATION_PARENTS.has(parent.name) &&
          prev !== null &&
          prev.name === "LinkMark" &&
          state.doc.sliceString(prev.from, prev.to) === "(";
        if (!isDestination) {
          return;
        }
      }
      if (node.from > cursor) {
        text += state.doc.sliceString(cursor, node.from);
      }
      // Math.max, not a bare assign: an excluded node can sit inside another
      // excluded node's range (the enter order is pre-order, so the parent is
      // consumed first), and a bare assign would rewind the cursor and re-emit
      // bytes already written.
      cursor = Math.max(cursor, node.to);
    },
  });
  if (cursor < to) {
    text += state.doc.sliceString(cursor, to);
  }
  return text;
}

/** GitHub-STYLE anchor slug for a heading's text: lowercase, drop everything
 *  that is not a letter / number / combining mark / `_` / `-` / whitespace,
 *  then collapse whitespace runs to single hyphens. Unicode-aware
 *  (`\p{L}\p{N}\p{M}`) so a Japanese or accented heading slugs to itself rather
 *  than to the empty string, which is what GitHub does.
 *
 *  "STYLE", not "compatible", and the distinction is load-bearing. This is not
 *  a github-slugger port: no transliteration. It also makes no claim about WHAT
 *  it is handed — it slugs whatever string arrives. Feeding it raw source would
 *  leak a link's destination (`A [link](b)` → `a-linkb` where GitHub says
 *  `a-link`); that is why the fragment-link resolver feeds it headingSlugSource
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
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .normalize("NFC");
}
