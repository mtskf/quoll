// @vitest-environment happy-dom
//
// `reparsedBlockSpan` derives, per transaction, the span of top-level blocks in the new tree
// that were NOT reused at their mapped position, by walking outward from each changed range
// until a STRUCTURAL witness stops it on each side (src/webview/cm/reparsed-span.ts).
// `isLocalEdit` is the partial-snapshot locality test built on it.
//
// The exactness row is the evidence for the walk's contiguity argument: on every single-char
// edit of SHAPE_CORPUS the span must EQUAL (not just cover) a structural reference computed
// from both whole trees — the changed lines, every new top-level block that touches a change
// or has no type-, extent- and serialised-subtree-equal old block at the mapped start, and
// every old block that vanished or was touched. A later lezer that re-diverges after a
// re-sync turns this red.
//
// Every row that measures spans or steps runs under a frozen parse clock, so a parse always
// reaches the stop CodeMirror asks for, and first asserts that the tree it reads is complete.
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Transaction } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import {
  __reparsedSpanSteps,
  isLocalEdit,
  type ReparsedSpan,
  reparsedBlockSpan,
} from "../../src/webview/cm/reparsed-span.js";
import { FROZEN, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";
import { forEachSingleCharEdit, SHAPE_CORPUS } from "./helpers/table-shape-corpus.js";

const lang = quollMarkdownLanguage();

function settled(doc: string): EditorState {
  return withParseClock(FROZEN, () => {
    const state = settledState(EditorState.create({ doc, extensions: [lang] }));
    expect(syntaxTree(state).length).toBe(doc.length);
    return state;
  });
}

interface Edit {
  from: number;
  to?: number;
  insert?: string;
}

/** Applies `changes` under the frozen clock and asserts the new tree is complete. */
function edit(state: EditorState, changes: Edit | Edit[]): Transaction {
  return withParseClock(FROZEN, () => {
    const tr = state.update({ changes });
    expect(syntaxTree(tr.state).length).toBe(tr.state.doc.length);
    return tr;
  });
}

interface Block {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

function topBlocks(tree: Tree): Block[] {
  const out: Block[] = [];
  const c = tree.cursor();
  if (!c.firstChild()) {
    return out;
  }
  do {
    out.push({ name: c.name, from: c.from, to: c.to });
  } while (c.nextSibling());
  return out;
}

function topBlock(state: EditorState, name: string, nth = 0): Block {
  const found = topBlocks(syntaxTree(state)).filter((b) => b.name === name)[nth];
  if (found === undefined) {
    throw new Error(`no top-level ${name} #${nth}`);
  }
  return found;
}

function lineAligned(state: EditorState, from: number, to: number): ReparsedSpan {
  const doc = state.doc;
  return { from: doc.lineAt(from).from, to: doc.lineAt(Math.min(to, doc.length)).to };
}

/** Top-level blocks whose `[type, line range]` differ between the old tree (mapped) and a
 *  fresh parse of the new doc, as new-doc intervals. */
function differingBlocks(tr: Transaction): Block[] {
  const doc = tr.state.doc;
  const fresh = settled(doc.toString());
  const line = (pos: number) => doc.lineAt(Math.min(Math.max(pos, 0), doc.length)).number;
  const key = (b: Block) => `${b.name}@${line(b.from)}-${line(Math.max(b.from, b.to - 1))}`;
  const oldMapped = topBlocks(syntaxTree(tr.startState)).map((b) => ({
    name: b.name,
    from: tr.changes.mapPos(b.from, 1),
    to: tr.changes.mapPos(b.to, -1),
  }));
  const oldKeys = new Set(oldMapped.map(key));
  const newBlocks = topBlocks(syntaxTree(fresh));
  const newKeys = new Set(newBlocks.map(key));
  return [
    ...newBlocks.filter((b) => !oldKeys.has(key(b))),
    ...oldMapped.filter((b) => !newKeys.has(key(b))),
  ];
}

/** The span covers each block's LINE range (a block that runs to EOF can end at the start of
 *  the empty last line; that line holds no block, so it is not part of the line range). */
function expectCovers(
  state: EditorState,
  span: ReparsedSpan,
  blocks: readonly Block[],
  label: string
): void {
  const doc = state.doc;
  for (const b of blocks) {
    const lines = lineAligned(state, b.from, Math.max(b.from, Math.min(b.to, doc.length) - 1));
    expect(span.from, `${label}: ${b.name}@${b.from}-${b.to}`).toBeLessThanOrEqual(lines.from);
    expect(span.to, `${label}: ${b.name}@${b.from}-${b.to}`).toBeGreaterThanOrEqual(lines.to);
  }
}

// ---------------------------------------------------------------------------------------
// Structural reference (ported from .claude/plans/assets/perf-01-bench/spike-structural-witness.ts).

/** Serialises a node's subtree with positions relative to its start. Walks the SyntaxNode
 *  cursor, because a small doc keeps blocks in a TreeBuffer where `.tree` is null. */
function serialise(node: SyntaxNode): string {
  const base = node.from;
  const c = node.cursor();
  let s = "";
  const walk = (): void => {
    s += `${c.name}@${c.from - base}-${c.to - base}(`;
    if (c.firstChild()) {
      do {
        walk();
      } while (c.nextSibling());
      c.parent();
    }
    s += ")";
  };
  walk();
  return s;
}

interface SerialisedBlock extends Block {
  readonly subtree: string;
}

function serialisedTops(tree: Tree): SerialisedBlock[] {
  const out: SerialisedBlock[] = [];
  const c = tree.cursor();
  if (!c.firstChild()) {
    return out;
  }
  do {
    out.push({ name: c.name, from: c.from, to: c.to, subtree: serialise(c.node) });
  } while (c.nextSibling());
  return out;
}

function structuralReference(tr: Transaction, oldTops: readonly SerialisedBlock[]): ReparsedSpan {
  const ch = tr.changes;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  ch.iterChangedRanges((_fa, _ta, fromB, toB) => {
    lo = Math.min(lo, fromB);
    hi = Math.max(hi, toB);
  });
  const byOldStart = new Map<number, SerialisedBlock>();
  for (const b of oldTops) {
    byOldStart.set(b.from, b);
  }
  const newTops = serialisedTops(syntaxTree(tr.state));
  const oldDoc = tr.startState.doc;
  // "Touched" counts from the start of the block's first line: a tab inside the block is
  // measured from column 0, so its leading indent is part of its input.
  const touched = (b: SerialisedBlock) => ch.touchesRange(oldDoc.lineAt(b.from).from, b.to);
  for (const n of newTops) {
    const o = ch.invertedDesc.mapPos(n.from, -1);
    const ob = byOldStart.get(o);
    const equal =
      ob !== undefined &&
      ob.name === n.name &&
      ch.mapPos(o, -1) === n.from &&
      ch.mapPos(o, 1) === n.from &&
      ch.mapPos(ob.to, -1) === n.to &&
      ch.mapPos(ob.to, 1) === n.to &&
      !touched(ob) &&
      ob.subtree === n.subtree;
    if (!equal) {
      lo = Math.min(lo, n.from);
      hi = Math.max(hi, n.to);
    }
  }
  const newStarts = new Set(newTops.map((b) => b.from));
  for (const ob of oldTops) {
    if (!newStarts.has(ch.mapPos(ob.from, 1)) || touched(ob)) {
      // Line range, not raw `to`: a CommentBlock running to EOF includes the final newline,
      // and the empty last line it reaches holds no block or record.
      const endsWithNewline = ob.to > ob.from && oldDoc.sliceString(ob.to - 1, ob.to) === "\n";
      const to = endsWithNewline ? Math.max(ob.from, ob.to - 1) : ob.to;
      lo = Math.min(lo, ch.mapPos(ob.from, -1));
      hi = Math.max(hi, ch.mapPos(to, 1));
    }
  }
  return lineAligned(tr.state, lo, hi);
}

// ---------------------------------------------------------------------------------------
// The bench fixture (.claude/plans/assets/perf-01-bench/entry2.ts), for the step-count row.

const PARA = "The quick brown fox jumps over the lazy dog, then naps in the sun for a while. ";

function benchSection(i: number): string {
  return [
    `## Section ${i}`,
    "",
    PARA.repeat(3).trim(),
    "",
    `- list item one for section ${i}`,
    "- list item two with more words",
    "  - nested item under two",
    "- list item three",
    "",
    `### Sub heading ${i}`,
    "",
    `> a quoted line in section ${i} with some words`,
    "> and a second quoted line",
    "",
    `> [!note] Callout ${i}`,
    "> callout body text here",
    "",
    "| Col A | Col B | Col C |",
    "| --- | --- | --- |",
    `| a${i} | b | c |`,
    "| d | e | f |",
    "",
    `![image ${i}](img-${i}.png)`,
    "",
    PARA.repeat(2).trim(),
    "",
  ].join("\n");
}

function benchDoc(targetBytes: number): string {
  let out = "# Bench doc\n\n";
  for (let i = 0; out.length < targetBytes; i++) {
    out += `${benchSection(i)}\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------------------

describe("reparsedBlockSpan", () => {
  it("prose keystroke → span is the edited paragraph only", () => {
    const state = settled("# h\n\nfirst para\nsecond line\n\n- a\n- b\n");
    const para = topBlock(state, "Paragraph");
    const tr = edit(state, { from: para.from + 3, insert: "x" });
    const p = topBlock(tr.state, "Paragraph");
    expect(reparsedBlockSpan(tr)).toEqual({ from: p.from, to: p.to });
  });

  it("list-body keystroke → span is the enclosing top-level list", () => {
    const state = settled("# h\n\npara\n\n- one\n- two\n  - nested\n- three\n\ntail\n");
    const at = state.doc.toString().indexOf("nested") + 2;
    const tr = edit(state, { from: at, insert: "x" });
    const list = topBlock(tr.state, "BulletList");
    expect(reparsedBlockSpan(tr)).toEqual(lineAligned(tr.state, list.from, list.to));
  });

  // The PR #101 counterexamples: each re-shapes structure outside its own line.
  const COUNTEREXAMPLES: Array<{ name: string; doc: string; at: (d: string) => Edit }> = [
    {
      name: "- a → -a",
      doc: "text\n- a\n\n  # inner\n\nafter\n",
      at: (d) => ({ from: d.indexOf("- a") + 1, to: d.indexOf("- a") + 2 }),
    },
    {
      name: "--- → ---x",
      doc: "title\n---\n\npara\n",
      at: (d) => ({ from: d.indexOf("---") + 3, insert: "x" }),
    },
    {
      name: "<script → <scripx",
      doc: "<script>\n\nalert\n\n</script>\n\n# h\n",
      at: (d) => ({ from: d.indexOf("<script") + 6, to: d.indexOf("<script") + 7, insert: "x" }),
    },
    {
      name: "--x> → -->",
      doc: "<!-- c\n\n--x>\n\n# h\n",
      at: (d) => ({ from: d.indexOf("--x>") + 2, to: d.indexOf("--x>") + 3 }),
    },
    {
      name: "- x → - # x",
      doc: "- x\nlazy\n\n  ## inner\n\n  - nested\n\ntail\n",
      at: () => ({ from: 2, insert: "# " }),
    },
    {
      name: "delete x in # a--x>b",
      doc: "<!-- open\n# a--x>b\n\n# after\n",
      at: (d) => ({ from: d.indexOf("--x>") + 2, to: d.indexOf("--x>") + 3 }),
    },
    {
      name: "1. a → 1.  a",
      doc: "1. a\n   cont\n\n   # inner\n\npara\n",
      at: () => ({ from: 2, insert: " " }),
    },
    {
      name: "info appended to a fence closer",
      doc: "```\ncode\n```\n\n# h\n\n```\nmore\n```\n\ntail\n",
      at: () => ({ from: 12, insert: "x" }),
    },
  ];

  it.each(COUNTEREXAMPLES)("PR #101 counterexample: $name", ({ name, doc, at }) => {
    const state = settled(doc);
    const tr = edit(state, at(doc));
    const differing = differingBlocks(tr);
    expect(differing.length, `${name}: the edit re-shapes some top-level block`).toBeGreaterThan(0);
    expectCovers(tr.state, reparsedBlockSpan(tr), differing, name);
  });

  it("fence opener break swallows to next closer: span ends at the new FencedCode end", () => {
    // A closer cannot carry an info string, so "```js" stays an opener in the old doc and
    // is skipped by the new fence, which closes at the "```" after it and re-syncs.
    const doc = "# a\n\n```\ncode\n```\n\npara\n\n```js\nmore\n```\n\n# tail\n";
    const state = settled(doc);
    const tr = edit(state, { from: doc.indexOf("```"), to: doc.indexOf("```") + 1 });
    // "``" is no opener now; the old closer opens a fence that runs to the next closer.
    const fence = topBlock(tr.state, "FencedCode");
    expect(tr.state.doc.sliceString(fence.from, fence.to)).toBe("```\n\npara\n\n```js\nmore\n```");
    const span = reparsedBlockSpan(tr);
    expect(span.to).toBe(fence.to);
    expect(span.from).toBe(doc.indexOf("```"));
  });

  it("an insert before a block's first-line indent re-shapes it through a tab stop", () => {
    // The Blockquote starts after the leading space, so the insert touches no byte of it and
    // its ends still map; but the tab inside it now ends one column nearer, so the list
    // item's continuation indent shrinks and `#     h` turns from indented code into a
    // heading inside the item.
    const doc = " > -\titem\n>\n>     # h";
    const state = settled(doc);
    const tr = edit(state, { from: 0, insert: " " });
    const [oldQuote] = serialisedTops(syntaxTree(tr.startState));
    const [newQuote] = serialisedTops(syntaxTree(tr.state));
    expect(newQuote?.name).toBe("Blockquote");
    expect(newQuote?.subtree, "the insert re-shapes the quote's subtree").not.toBe(
      oldQuote?.subtree
    );
    const span = reparsedBlockSpan(tr);
    expect(span).toEqual(lineAligned(tr.state, newQuote?.from ?? -1, newQuote?.to ?? -1));
  });

  it("boundary insert with ambiguous mapping counts as non-reused", () => {
    const doc = "para\n\n# h\n\ntail\n";
    const state = settled(doc);
    const at = doc.indexOf("# h");
    const tr = edit(state, { from: at, insert: "\n" });
    const heading = topBlock(tr.state, "ATXHeading1");
    const span = reparsedBlockSpan(tr);
    expect(span.from).toBeLessThanOrEqual(heading.from);
    expect(span.to).toBeGreaterThanOrEqual(heading.to);
  });

  it("whole-doc replace → span is [0, doc.length]", () => {
    const state = settled("# a\n\npara\n\n- x\n");
    const tr = edit(state, { from: 0, to: state.doc.length, insert: "other\n\n> q\n\n## z\n" });
    expect(reparsedBlockSpan(tr)).toEqual({ from: 0, to: tr.state.doc.length });
  });

  it("is memoised per transaction", () => {
    const state = settled("para one\n\npara two\n");
    const tr = edit(state, { from: 2, insert: "x" });
    expect(reparsedBlockSpan(tr)).toBe(reparsedBlockSpan(tr));
  });

  it("doc ending in a list: a mid-doc keystroke spans only its own block", () => {
    // lezer's `NotLast` rollback re-parses the trailing list, so an identity witness would
    // walk to the end; the structural witness stops at the next block.
    let doc = "";
    while (doc.length < 20_000) {
      doc += "## S\n\npara para para\n\n- a\n- b\n\n> q\n\n";
    }
    doc += "- last a\n- last b\n";
    const state = settled(doc);
    const at = doc.indexOf("para", doc.length >> 1) + 2;
    const tr = edit(state, { from: at, insert: "x" });
    const para = tr.state.doc.lineAt(at);
    expect(reparsedBlockSpan(tr)).toEqual({ from: para.from, to: para.to });
  });

  it("blank-free doc: a mid-doc keystroke spans only its own block", () => {
    // lezer's `findBlankLine` cut re-parses a blank-free tail; the witness is structural.
    const doc = "## h\npara text here\n".repeat(1000);
    const state = settled(doc);
    const at = doc.indexOf("para", doc.length >> 1) + 2;
    const tr = edit(state, { from: at, insert: "x" });
    const para = tr.state.doc.lineAt(at);
    expect(reparsedBlockSpan(tr)).toEqual({ from: para.from, to: para.to });
  });

  it("witness checks do not grow with doc size on the bench fixture", () => {
    const steps = [100_000, 1_000_000].map((size) => {
      const doc = benchDoc(size);
      const state = settled(doc);
      const at = doc.indexOf("- list item two", doc.length >> 1) + 8;
      const tr = edit(state, { from: at, insert: "x" });
      const span = reparsedBlockSpan(tr);
      const list = tr.state.doc.sliceString(span.from, span.to);
      expect(list.startsWith("- list item one")).toBe(true);
      expect(list.endsWith("- list item three")).toBe(true);
      return __reparsedSpanSteps;
    });
    expect(steps[0]).toBe(steps[1]);
    expect(steps[0]).toBeLessThanOrEqual(8);
  }, 120_000);

  it("exactness: the span equals the structural reference on every single-char edit", () => {
    let checked = 0;
    const failures: string[] = [];
    withParseClock(FROZEN, () => {
      for (const doc of SHAPE_CORPUS) {
        const base = settledState(EditorState.create({ doc, extensions: [lang] }));
        const oldTops = serialisedTops(syntaxTree(base));
        forEachSingleCharEdit(doc, (e) => {
          const tr = base.update({
            changes: { from: e.pos, to: e.pos + e.deleted.length, insert: e.inserted },
          });
          checked++;
          if (syntaxTree(tr.state).length !== tr.state.doc.length) {
            failures.push(`incomplete tree doc=${JSON.stringify(doc)} ${JSON.stringify(e)}`);
            return;
          }
          const span = reparsedBlockSpan(tr);
          const want = structuralReference(tr, oldTops);
          if (span.from !== want.from || span.to !== want.to) {
            failures.push(
              `doc=${JSON.stringify(doc)} edit=${JSON.stringify(e.deleted)}->` +
                `${JSON.stringify(e.inserted)}@${e.pos} span ${span.from}-${span.to} ` +
                `ref ${want.from}-${want.to}`
            );
          }
        });
      }
    });
    console.log(`reparsed-span exactness: checked=${checked} failures=${failures.length}`);
    expect(failures.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(100_000);
  }, 600_000);
});

describe("isLocalEdit", () => {
  it("prose keystroke → true", () => {
    const state = settled("# h\n\npara one\n\n- a\n");
    const tr = edit(state, { from: state.doc.toString().indexOf("one"), insert: "x" });
    expect(isLocalEdit(tr)).toBe(true);
  });

  it("edit past the published end → true", () => {
    const doc = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} of prose.\n`).join("\n");
    const state = withParseClock(FROZEN, () => EditorState.create({ doc, extensions: [lang] }));
    const frontier = syntaxTree(state).length;
    expect(frontier).toBeLessThan(doc.length);
    const tr = withParseClock(FROZEN, () => {
      const t = state.update({ changes: { from: frontier + 2000, insert: "x" } });
      void t.state;
      return t;
    });
    expect(isLocalEdit(tr)).toBe(true);
  });

  it("fence-opener break spilling into the next block → false", () => {
    const doc = "```\ncode\n```\n\n# h\n";
    const tr = edit(settled(doc), { from: 0, to: 1 });
    expect(isLocalEdit(tr)).toBe(false);
  });

  it("- a → -a (type flip) → false", () => {
    const tr = edit(settled("- a\n- b\n"), { from: 1, to: 2 });
    expect(isLocalEdit(tr)).toBe(false);
  });

  it("pass 3 spill: a closer backtick deleted swallows two blocks → false", () => {
    const doc = "# before\n```\nbody\n```\n# swallowed\n```js\nmore\n```\n# after\n";
    const state = settled(doc);
    expect(topBlock(state, "FencedCode")).toMatchObject({ from: 9, to: 21 });
    const tr = edit(state, { from: 18, to: 19 });
    expect(topBlock(tr.state, "FencedCode")).toMatchObject({ from: 9, to: 47 });
    // The span alone is just the fence (both neighbours are witnesses); the 1:1 mapped-extent
    // pairing is what catches the spill.
    expect(reparsedBlockSpan(tr)).toEqual({ from: 9, to: 47 });
    expect(isLocalEdit(tr)).toBe(false);
  });

  it("an insert before a block's first-line indent makes that block its own → local", () => {
    const doc = " > -\titem\n>\n>     # h\n\npara\n";
    const tr = edit(settled(doc), { from: 0, insert: " " });
    const quote = topBlock(tr.state, "Blockquote");
    const span = reparsedBlockSpan(tr);
    expect(span.from).toBe(0);
    expect(span.to).toBeGreaterThanOrEqual(quote.to);
    expect(isLocalEdit(tr)).toBe(true);
  });

  it("multi-cursor edit in one block pairs that block once", () => {
    const doc = "para\n\n- one\n- two\n\ntail\n";
    const state = settled(doc);
    const tr = edit(state, [
      { from: doc.indexOf("one"), insert: "x" },
      { from: doc.indexOf("two"), insert: "y" },
    ]);
    expect(isLocalEdit(tr)).toBe(true);
  });
});
