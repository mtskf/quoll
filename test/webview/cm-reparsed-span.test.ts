// @vitest-environment happy-dom
//
// `reparsedBlockSpan` derives, per transaction, the span of top-level blocks in the new tree
// that were NOT reused at their mapped position, by walking outward from the outermost
// changed positions (backward from the lowest, forward from the highest) until a STRUCTURAL
// witness stops it on each side (src/webview/cm/reparsed-span.ts).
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
import { ChangeSet, type ChangeSpec, EditorState, type Transaction } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import {
  __reparsedSpanSteps,
  isLocalEdit,
  mapPositionsInOrder,
  mapperOf,
  narrowedReparsedSpan,
  type ReparsedSpan,
  reparsedBlockSpan,
} from "../../src/webview/cm/reparsed-span.js";
import { boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { FROZEN, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";
import {
  forEachSingleCharEdit,
  forEachSingleCharEditAt,
  lazyQuoteShape,
  looseListShape,
  nestedListShape,
  SHAPE_CORPUS,
} from "./helpers/table-shape-corpus.js";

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
  it("the witness mapper answers exactly as mapPos, invertedDesc.mapPos and touchesRange", () => {
    // Seeded LCG over random multi-range edits; every position and both assocs, plus every
    // [from, to] pair, so the before / after / at-boundary branches are all compared.
    let seed = 777;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    let compared = 0;
    for (let round = 0; round < 600; round++) {
      const len = 1 + rand(30);
      const doc = "abcdefghij".repeat(3).slice(0, len);
      const specs: ChangeSpec[] = [];
      for (let pos = rand(4); pos <= len; ) {
        const to = Math.min(len, pos + rand(3));
        specs.push({ from: pos, to, insert: "xy".slice(0, rand(3)) });
        pos = to + 1 + rand(5);
      }
      const tr = EditorState.create({ doc }).update({ changes: specs });
      const m = mapperOf(tr);
      const inverse = tr.changes.invertedDesc;
      for (let p = 0; p <= len; p++) {
        for (const a of [-1, 1] as const) {
          expect(m.fwd(p, a), `fwd ${p} ${a} ${JSON.stringify(specs)}`).toBe(
            tr.changes.mapPos(p, a)
          );
          compared++;
        }
        for (let q = p; q <= len; q++) {
          expect(m.touches(p, q)).toBe(tr.changes.touchesRange(p, q) !== false);
          compared++;
        }
      }
      for (let p = 0; p <= tr.changes.newLength; p++) {
        for (const a of [-1, 1] as const) {
          expect(m.inv(p, a), `inv ${p} ${a} ${JSON.stringify(specs)}`).toBe(inverse.mapPos(p, a));
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(100_000);
  });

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
  it("maps own-block boundaries in one ordered pass exactly as ChangeDesc.mapPos", () => {
    // Seeded LCG: random multi-range change sets (inserts, deletes, replaces, adjacent and
    // same-position changes) and random queries, including every section boundary.
    let seed = 12345;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    let compared = 0;
    for (let round = 0; round < 2000; round++) {
      const len = 1 + rand(40);
      const specs: ChangeSpec[] = [];
      for (let pos = 0; pos <= len; ) {
        const from = pos + rand(4);
        if (from > len) {
          break;
        }
        const to = Math.min(len, from + rand(3));
        specs.push({ from, to, insert: "ab".slice(0, rand(3)) });
        pos = to + rand(2);
      }
      const changes = ChangeSet.of(specs, len);
      const queries: Array<[number, -1 | 1]> = [];
      for (let q = 0; q < 12; q++) {
        queries.push([rand(len + 1), rand(2) === 0 ? -1 : 1]);
      }
      changes.iterChangedRanges((fromA, toA) => {
        for (const p of [fromA, toA]) {
          queries.push([p, -1], [p, 1]);
        }
      }, true);
      const got = mapPositionsInOrder(changes, queries);
      const want = queries.map(([p, a]) => changes.mapPos(p, a));
      expect(got, JSON.stringify({ specs, queries })).toEqual(want);
      compared += queries.length;
    }
    expect(compared).toBeGreaterThan(30_000);
  });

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

// ---------------------------------------------------------------------------------------
// `narrowedReparsedSpan` (PERF-01 Task 5): on a complete snapshot, the span narrows inside a
// top-level container whose type, mapped extent and first line are unchanged, by running the
// same witness walk over its children.
//
// Two kinds of check. The exactness rows compare against `narrowedReference`, which applies
// the same descent rule (rules 1–4) to both whole trees and takes the line-aligned union of
// every child that differs; it shares the descent rule with the code under test. The
// coverage assertion (`outsideUnchanged`) and the consumer oracle
// (cm-reparsed-span-consumer-oracle.test.ts) are the checks independent of that rule: every
// node strictly outside the narrowed span must be an old node, mapped, and vice versa.

const CONTAINERS = new Set(["BulletList", "OrderedList", "ListItem", "Blockquote"]);

function kids(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const c = node.cursor();
  if (c.firstChild()) {
    do {
      out.push(c.node);
    } while (c.nextSibling());
  }
  return out;
}

/** The narrowed span by definition: rules 1–4 on whole trees, and at the deepest level the
 *  line-aligned union of the changed ranges, every child that is not type-, extent-, touch-
 *  and serialised-subtree-equal to the old child at its mapped start, and every old child
 *  that vanished or was touched. */
function narrowedReference(
  tr: Transaction,
  oldTops: readonly SerialisedBlock[]
): { span: ReparsedSpan; depth: number } {
  const ch = tr.changes;
  const inverse = ch.invertedDesc;
  const oldDoc = tr.startState.doc;
  const top = structuralReference(tr, oldTops);
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  ch.iterChangedRanges((_fa, _ta, fromB, toB) => {
    first = Math.min(first, fromB);
    last = Math.max(last, toB);
  });
  const touched = (b: SyntaxNode) => ch.touchesRange(oldDoc.lineAt(b.from).from, b.to);
  const counterpart = (n: SyntaxNode, oldParent: SyntaxNode) => {
    const o = inverse.mapPos(n.from, -1);
    return kids(oldParent).find((k) => k.from === o);
  };
  const admits = (n: SyntaxNode, o: SyntaxNode | undefined): o is SyntaxNode => {
    if (o === undefined || !CONTAINERS.has(n.name) || o.name !== n.name) {
      return false;
    }
    if (ch.mapPos(o.from, -1) !== n.from || ch.mapPos(o.from, 1) !== n.from) {
      return false;
    }
    if (ch.mapPos(o.to, 1) !== n.to) {
      return false;
    }
    const line = oldDoc.lineAt(o.from);
    return !ch.touchesRange(line.from, line.to);
  };
  const owners = kids(syntaxTree(tr.state).topNode).filter((b) => b.from <= first && last <= b.to);
  let n = owners.length === 1 ? owners[0] : undefined;
  if (n === undefined) {
    return { span: top, depth: 0 };
  }
  const nAligned = lineAligned(tr.state, n.from, n.to);
  if (nAligned.from !== top.from || nAligned.to !== top.to) {
    return { span: top, depth: 0 };
  }
  let o = counterpart(n, syntaxTree(tr.startState).topNode);
  let span = top;
  let depth = 0;
  while (admits(n, o)) {
    depth++;
    const newKids = kids(n);
    const oldKids = kids(o);
    const oldByStart = new Map(oldKids.map((k) => [k.from, k]));
    let lo = first;
    let hi = last;
    const differing: SyntaxNode[] = [];
    for (const k of newKids) {
      const at = inverse.mapPos(k.from, -1);
      const ok = oldByStart.get(at);
      const equal =
        ok !== undefined &&
        ok.name === k.name &&
        ch.mapPos(at, -1) === k.from &&
        ch.mapPos(at, 1) === k.from &&
        ch.mapPos(ok.to, -1) === k.to &&
        ch.mapPos(ok.to, 1) === k.to &&
        !touched(ok) &&
        serialise(ok) === serialise(k);
      if (!equal) {
        differing.push(k);
        lo = Math.min(lo, k.from);
        hi = Math.max(hi, k.to);
      }
    }
    const newStarts = new Set(newKids.map((k) => k.from));
    for (const ok of oldKids) {
      if (!newStarts.has(ch.mapPos(ok.from, 1)) || touched(ok)) {
        const endsWithNewline = ok.to > ok.from && oldDoc.sliceString(ok.to - 1, ok.to) === "\n";
        const to = endsWithNewline ? Math.max(ok.from, ok.to - 1) : ok.to;
        lo = Math.min(lo, ch.mapPos(ok.from, -1));
        hi = Math.max(hi, ch.mapPos(to, 1));
      }
    }
    span = lineAligned(tr.state, lo, hi);
    const only = differing.length === 1 ? differing[0] : undefined;
    if (only === undefined || lo !== only.from || hi !== only.to) {
      break;
    }
    const next = counterpart(only, o);
    if (!admits(only, next)) {
      break;
    }
    n = only;
    o = next;
  }
  return { span, depth };
}

/** Coverage, independent of the descent rule: the nodes strictly outside the span in the new
 *  tree are exactly the old nodes strictly outside its inverse image, mapped. Returns the
 *  first difference, or null. */
function outsideUnchanged(tr: Transaction, span: ReparsedSpan): string | null {
  const ch = tr.changes;
  const oldFrom = ch.invertedDesc.mapPos(span.from, -1);
  const oldTo = ch.invertedDesc.mapPos(span.to, 1);
  const collect = (tree: Tree, from: number, to: number, map: (p: number, a: -1 | 1) => number) => {
    const out: string[] = [];
    tree.iterate({
      enter: (n) => {
        if (n.to < from || n.from > to) {
          out.push(`${n.name}@${map(n.from, 1)}-${map(n.to, -1)}`);
        }
      },
    });
    return out.sort();
  };
  const now = collect(syntaxTree(tr.state), span.from, span.to, (p) => p);
  const before = collect(syntaxTree(tr.startState), oldFrom, oldTo, (p, a) => ch.mapPos(p, a));
  if (now.length !== before.length) {
    return `outside count ${now.length} vs mapped old ${before.length}`;
  }
  const i = now.findIndex((x, k) => x !== before[k]);
  return i < 0 ? null : `outside ${now[i]} vs mapped old ${before[i]}`;
}

/** One edit checked against the reference and the coverage assertion. */
function checkNarrowed(
  base: EditorState,
  oldTops: readonly SerialisedBlock[],
  e: { pos: number; deleted: string; inserted: string },
  label: string
): { failure: string | null; depth: number } {
  const tr = base.update({
    changes: { from: e.pos, to: e.pos + e.deleted.length, insert: e.inserted },
  });
  if (syntaxTree(tr.state).length !== tr.state.doc.length) {
    return { failure: `incomplete tree ${label}`, depth: 0 };
  }
  const got = narrowedReparsedSpan(tr);
  const want = narrowedReference(tr, oldTops);
  const what = `${label} edit=${JSON.stringify(e.deleted)}->${JSON.stringify(e.inserted)}@${e.pos}`;
  if (got.from !== want.span.from || got.to !== want.span.to || got.depth !== want.depth) {
    return {
      failure: `${what} span ${got.from}-${got.to}/${got.depth} ref ${want.span.from}-${want.span.to}/${want.depth}`,
      depth: got.depth,
    };
  }
  const outside = outsideUnchanged(tr, got);
  return { failure: outside === null ? null : `${what} ${outside}`, depth: got.depth };
}

const lineOf = (doc: string, needle: string, from = 0) => {
  const i = doc.indexOf(needle, from);
  if (i < 0) {
    throw new Error(`no ${JSON.stringify(needle)}`);
  }
  return i;
};

/** The line-aligned extent of the lines from the one holding `start` to the one holding `end`. */
function linesSpan(state: EditorState, start: number, end: number): ReparsedSpan {
  return { from: state.doc.lineAt(start).from, to: state.doc.lineAt(end).to };
}

const BIG = 220;

describe("narrowedReparsedSpan", () => {
  it("loose list: a continuation-line edit narrows to that item; the top-level span is the list", () => {
    const doc = looseListShape(BIG);
    const state = settled(doc);
    const at = lineOf(doc, "continued line 100") + 4;
    const tr = edit(state, { from: at, insert: "x" });
    const list = topBlock(tr.state, "BulletList");
    expect(reparsedBlockSpan(tr)).toEqual(lineAligned(tr.state, list.from, list.to));
    const item = lineOf(tr.state.doc.toString(), "- item 100\n");
    expect(narrowedReparsedSpan(tr)).toMatchObject({ ...linesSpan(tr.state, item, at), depth: 2 });
  });

  it("lazy blockquote: a lazy-line edit narrows to the paragraph holding it", () => {
    const doc = lazyQuoteShape(BIG);
    const state = settled(doc);
    const at = lineOf(doc, "lazy 100\n") + 2;
    const tr = edit(state, { from: at, insert: "x" });
    const para = lineOf(tr.state.doc.toString(), "> a 100\n");
    expect(narrowedReparsedSpan(tr)).toMatchObject({ ...linesSpan(tr.state, para, at), depth: 1 });
  });

  it("nested list: a continuation edit narrows to the nested item", () => {
    const doc = nestedListShape(BIG);
    const state = settled(doc);
    const at = lineOf(doc, "cont 100\n") + 2;
    const tr = edit(state, { from: at, insert: "x" });
    const item = lineOf(tr.state.doc.toString(), "  - b 100\n");
    const got = narrowedReparsedSpan(tr);
    expect(got).toMatchObject(linesSpan(tr.state, item, at));
    expect(got.depth).toBeGreaterThanOrEqual(3);
  });

  it.each([
    {
      name: "last item's continuation line",
      doc: looseListShape(BIG),
      needle: `continued line ${BIG - 1}`,
      head: `- item ${BIG - 1}\n`,
    },
    {
      name: "last lazy line",
      doc: lazyQuoteShape(BIG),
      needle: `lazy ${BIG - 1}`,
      head: `> a ${BIG - 1}\n`,
    },
    {
      name: "last nested item",
      doc: nestedListShape(BIG),
      needle: `cont ${BIG - 1}`,
      head: `  - b ${BIG - 1}\n`,
    },
  ])(
    "end of container: a char appended to the $name narrows to the last child",
    ({ doc, needle, head }) => {
      const state = settled(doc);
      const at = lineOf(doc, needle) + needle.length;
      const tr = edit(state, { from: at, insert: "x" });
      const got = narrowedReparsedSpan(tr);
      expect(got.depth).toBeGreaterThan(0);
      expect(got).toMatchObject(linesSpan(tr.state, lineOf(tr.state.doc.toString(), head), at));
    }
  );

  it("witness checks of a descending edit do not grow with doc size", () => {
    const steps = [100_000, 1_000_000].map((size) => {
      const doc = looseListShape(Math.ceil(size / 34));
      expect(doc.length).toBeGreaterThanOrEqual(size);
      const state = settled(doc);
      const at = doc.indexOf("  continued line", doc.length >> 1) + 6;
      const tr = edit(state, { from: at, insert: "x" });
      expect(narrowedReparsedSpan(tr).depth).toBe(2);
      return __reparsedSpanSteps;
    });
    expect(steps[0]).toBe(steps[1]);
    expect(steps[0]).toBeLessThanOrEqual(16);
  }, 120_000);

  describe("no descent", () => {
    it("an edit on the container's first line (its marker line)", () => {
      const doc = looseListShape(20);
      const tr = edit(settled(doc), { from: lineOf(doc, "- item 0") + 3, insert: "x" });
      expect(narrowedReparsedSpan(tr)).toEqual({ ...reparsedBlockSpan(tr), depth: 0 });
    });

    it("an edit that changes the container's extent (the blank before a paragraph removed)", () => {
      const doc = looseListShape(20);
      const blank = lineOf(doc, "\n\ntail") + 1;
      const tr = edit(settled(doc), { from: blank, to: blank + 1 });
      expect(narrowedReparsedSpan(tr)).toEqual({ ...reparsedBlockSpan(tr), depth: 0 });
    });

    it("a two-block multi-cursor edit", () => {
      const doc = looseListShape(20);
      const tr = edit(settled(doc), [
        { from: lineOf(doc, "intro") + 2, insert: "x" },
        { from: lineOf(doc, "continued line 5") + 2, insert: "x" },
      ]);
      expect(narrowedReparsedSpan(tr)).toEqual({ ...reparsedBlockSpan(tr), depth: 0 });
    });

    it("a partial snapshot: boundedRebuildPlan keeps the top-level span", () => {
      const tail = Array.from({ length: 400 }, (_, i) => `Tail paragraph ${i} of prose.\n`).join(
        "\n"
      );
      const doc = `${looseListShape(20)}\n${tail}`;
      const state = withParseClock(FROZEN, () => EditorState.create({ doc, extensions: [lang] }));
      expect(syntaxTree(state).length).toBeLessThan(doc.length);
      expect(syntaxTree(state).length).toBeGreaterThan(lineOf(doc, "tail\n"));
      const tr = withParseClock(FROZEN, () => {
        const t = state.update({
          changes: { from: lineOf(doc, "continued line 5") + 2, insert: "x" },
        });
        void t.state;
        return t;
      });
      const plan = boundedRebuildPlan(tr);
      expect(plan).toEqual({ reparsed: reparsedBlockSpan(tr), descended: false });
    });
  });

  it("narrowed exactness: equals the reference on every single-char edit of SHAPE_CORPUS", () => {
    let checked = 0;
    let descended = 0;
    const failures: string[] = [];
    withParseClock(FROZEN, () => {
      for (const doc of SHAPE_CORPUS) {
        const base = settledState(EditorState.create({ doc, extensions: [lang] }));
        const oldTops = serialisedTops(syntaxTree(base));
        forEachSingleCharEdit(doc, (e) => {
          checked++;
          const r = checkNarrowed(base, oldTops, e, `doc=${JSON.stringify(doc)}`);
          if (r.depth > 0) {
            descended++;
          }
          if (r.failure !== null) {
            failures.push(r.failure);
          }
        });
      }
    });
    expect(failures.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(100_000);
    expect(descended).toBeGreaterThan(1000);
  }, 900_000);

  it.each([
    { name: "loose list", doc: looseListShape(BIG), sites: ["continued line", "- item", "\n\n"] },
    { name: "lazy blockquote", doc: lazyQuoteShape(BIG), sites: ["lazy", "> a", "\n>\n"] },
    { name: "nested list", doc: nestedListShape(BIG), sites: ["    cont", "  - b", "\n\n"] },
  ])(
    "narrowed exactness, sampled, on a document-sized $name",
    ({ doc, sites }) => {
      // Interior children, the separator lines, the first and last child, and the container's
      // last position; every edit kind of the exhaustive loop at each.
      const positions = new Set<number>();
      for (const site of sites) {
        let found = 0;
        for (let i = doc.indexOf(site); i >= 0 && found < 12; i = doc.indexOf(site, i + 1)) {
          if (i < 40 || (i > doc.length / 2 - 300 && i < doc.length / 2) || i > doc.length - 120) {
            positions.add(i);
            positions.add(i + Math.min(site.length, 3));
            found++;
          }
        }
      }
      const containerEnd = syntaxTree(settled(doc)).topNode.lastChild?.prevSibling?.to ?? -1;
      positions.add(containerEnd);
      expect(positions.size).toBeGreaterThanOrEqual(40);
      let checked = 0;
      let descended = 0;
      const failures: string[] = [];
      withParseClock(FROZEN, () => {
        const base = settledState(EditorState.create({ doc, extensions: [lang] }));
        const oldTops = serialisedTops(syntaxTree(base));
        forEachSingleCharEditAt(
          doc,
          [...positions].sort((a, b) => a - b),
          (e) => {
            checked++;
            const r = checkNarrowed(base, oldTops, e, "");
            if (r.depth > 0) {
              descended++;
            }
            if (r.failure !== null) {
              failures.push(r.failure);
            }
          }
        );
      });
      expect(failures.slice(0, 5)).toEqual([]);
      expect(checked).toBeGreaterThan(1500);
      expect(descended).toBeGreaterThanOrEqual(400);
    },
    600_000
  );
});
