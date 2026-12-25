// Classify a Markdown document with the shared GFM parser into byte-untouched
// protected ranges, Table node ranges, multi-line literal inline spans, and
// list marker groups, in ONE tree.iterate walk (enter returns false to skip
// descent; a manual cursor walk
// leaks adjacent protected blocks). Frontmatter is detected by its opening/closing --- fences. Tables
// are the parser's Table nodes (filtered against protected ranges), NOT the
// line-based parseAllTables (which absorbs interrupters / includes list
// markers — see Decision Log).
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { FENCE_LINE } from "../frontmatter.js";
import { gfmParser } from "../gfm-parser.js";

const PROTECTED_NODES: ReadonlySet<string> = new Set([
  "FencedCode",
  "CodeBlock",
  "HTMLBlock",
  "CommentBlock",
  "ProcessingInstructionBlock",
]);

// Inline nodes whose bytes reach the output verbatim, so whitespace at a line
// end inside them is content, not trailing whitespace.
const LITERAL_INLINE_NODES: ReadonlySet<string> = new Set([
  "InlineCode",
  "HTMLTag",
  "Comment",
  "ProcessingInstruction",
  "LinkTitle",
]);

export type Range = { from: number; to: number };
export type ListMarkInfo = { from: number; to: number; text: string };
export type OrderedList = { marks: ListMarkInfo[] };
export type BulletList = { marks: ListMarkInfo[]; adjacencySafe: boolean };
export type UntouchedRanges = {
  protectedRanges: Range[];
  // Literal inline spans that cross a line break (single-line spans can never
  // contain a line end, so they are not collected).
  literalSpans: Range[];
};
export type DocClassification = UntouchedRanges & {
  tableRanges: Range[];
  orderedLists: OrderedList[];
  bulletLists: BulletList[];
};

// Exported for tests.
export function rangesIntersect(ranges: readonly Range[], from: number, to: number): boolean {
  return ranges.some((r) => r.from < to && from < r.to);
}

/** Record `node` in `out` when its bytes reach the output verbatim. True for
 *  every such node, recorded or not: nothing inside it is of interest, so the
 *  caller must not descend. The one definition of "untouched", shared with the
 *  no-trailing-spaces lint rule. */
export function collectUntouched(
  node: SyntaxNodeRef,
  source: string,
  out: UntouchedRanges
): boolean {
  if (PROTECTED_NODES.has(node.name)) {
    out.protectedRanges.push({ from: node.from, to: node.to });
    return true;
  }
  if (LITERAL_INLINE_NODES.has(node.name)) {
    if (source.slice(node.from, node.to).includes("\n")) {
      out.literalSpans.push({ from: node.from, to: node.to });
    }
    return true;
  }
  return false;
}

// The nearest sibling that is a real block, skipping syntactic *Mark nodes
// (e.g. QuoteMark, which @lezer/markdown interleaves between a blockquote's
// block children). Direction is "prevSibling" | "nextSibling".
function nearestBlockSibling(
  node: SyntaxNode,
  dir: "prevSibling" | "nextSibling"
): SyntaxNode | null {
  let s = node[dir];
  while (s?.name.endsWith("Mark")) {
    s = s[dir];
  }
  return s;
}

// Collects the ListMark of each direct ListItem child of a list node. Any
// non-ListItem child is skipped defensively — the configured @lezer/markdown
// grammar interleaves no gap/blank-line nodes between items, so this guard is
// simply robustness against any non-item child the tree might contain. Shared
// by the ordered- and bullet-list branches below.
function collectListMarks(list: SyntaxNode, source: string): ListMarkInfo[] {
  const marks: ListMarkInfo[] = [];
  for (let item = list.firstChild; item; item = item.nextSibling) {
    if (item.name !== "ListItem") {
      continue;
    }
    const mark = item.firstChild;
    if (mark && mark.name === "ListMark") {
      marks.push({ from: mark.from, to: mark.to, text: source.slice(mark.from, mark.to) });
    }
  }
  return marks;
}

function frontmatterRange(source: string): Range | null {
  const lines = source.split(/(?<=\n)/); // keep terminators
  if (lines.length === 0 || !FENCE_LINE.test(lines[0].replace(/\n$/, ""))) {
    return null;
  }
  let end = lines[0].length;
  for (let i = 1; i < lines.length; i++) {
    end += lines[i].length;
    if (FENCE_LINE.test(lines[i].replace(/\n$/, ""))) {
      return { from: 0, to: end }; // closing fence found
    }
  }
  return null; // no closing fence -> not frontmatter
}

// Options for a caller that classifies a slice — the lint engine's
// frontmatter-free body. `detectFrontmatter: false` stops a body that merely opens
// with a `---` line from reading as frontmatter. @lezer/markdown splits lines on
// "\n" only, so a lone-CR source parses as one line (see the no-trailing-spaces
// lint rule for the normalise-and-map-back pattern).
export type ClassifyOptions = { detectFrontmatter?: boolean };

export function classifyDocument(
  source: string,
  { detectFrontmatter = true }: ClassifyOptions = {}
): DocClassification {
  const protectedRanges: Range[] = [];
  const tableRanges: Range[] = [];
  const literalSpans: Range[] = [];
  const orderedLists: OrderedList[] = [];
  const bulletLists: BulletList[] = [];

  const fm = detectFrontmatter ? frontmatterRange(source) : null;
  if (fm) {
    protectedRanges.push(fm);
  }

  gfmParser.parse(source).iterate({
    enter: (node) => {
      if (collectUntouched(node, source, { protectedRanges, literalSpans })) {
        return false;
      }
      if (node.name === "Table") {
        // Parser is the authority for table extent/membership. Exclude a table
        // that intersects a protected range (frontmatter is pushed above before
        // the walk, so a pipe-table inside YAML is filtered here).
        if (!rangesIntersect(protectedRanges, node.from, node.to)) {
          tableRanges.push({ from: node.from, to: node.to });
        }
        return false; // GFM tables don't nest; cells not needed
      }
      if (node.name === "OrderedList") {
        const marks = collectListMarks(node.node, source);
        if (marks.length > 0 && !rangesIntersect(protectedRanges, node.from, node.to)) {
          orderedLists.push({ marks });
        }
        return true; // descend so nested ordered lists are visited
      }
      if (node.name === "BulletList") {
        if (rangesIntersect(protectedRanges, node.from, node.to)) {
          return true; // still descend for nested lists outside the protected span
        }
        const marks = collectListMarks(node.node, source);
        // A marker-char change is a CommonMark list boundary: a rewrite is
        // adjacency-safe ONLY when no adjacent BLOCK sibling is another bullet
        // list (else the two lists would merge / flip tight<->loose). Scan past
        // *Mark nodes (QuoteMark inside a blockquote) so "> * a\n> - b" is
        // correctly flagged unsafe. Non-bullet block neighbours (heading/
        // paragraph/ordered list/none) can never merge with a bullet list. This
        // is only the fast filter; per-list + combined structure-oracle gates in
        // bulletUnifyEdits catch thematic-break self-collisions and blind spots.
        const prev = nearestBlockSibling(node.node, "prevSibling");
        const next = nearestBlockSibling(node.node, "nextSibling");
        const adjacencySafe = prev?.name !== "BulletList" && next?.name !== "BulletList";
        if (marks.length > 0) {
          bulletLists.push({ marks, adjacencySafe });
        }
        return true; // descend so nested bullet lists are visited as their own groups
      }
      return undefined;
    },
  });

  return { protectedRanges, tableRanges, literalSpans, orderedLists, bulletLists };
}
