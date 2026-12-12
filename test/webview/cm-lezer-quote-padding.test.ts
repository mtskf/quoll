// @vitest-environment node
//
// patches/@lezer__markdown@1.8.3.patch makes lezer take quote padding the way
// CommonMark does: a tab right after `>` gives one column of padding and the
// rest of its width stays indentation (stock lezer takes the whole tab on a
// continuation line and none of it on an opener). The IndentedCode hunk
// measures each line from its own base, which that change would otherwise
// expose. A separate IndentedCode hunk keeps a whitespace-only quote line
// (`>\t\t`) blank, where stock lezer opens empty indented code.
// Drop these hunks once upstream reads quotes like this; this file is
// the test to run against the unpatched candidate.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { type Tree, TreeFragment } from "@lezer/common";
import { InlineContext, Line } from "@lezer/markdown";
import { Parser as CmarkParser } from "commonmark";
import { describe, expect, it, vi } from "vitest";
import { gfmParser } from "../../src/markdown/gfm-parser.js";

import { codeLiterals } from "./helpers/list-structure.js";

const SHOWN = new Set([
  "Blockquote",
  "QuoteMark",
  "Paragraph",
  "ListItem",
  "FencedCode",
  "CodeBlock",
  "CodeMark",
  "CodeText",
]);

/** The block-structure nodes of `doc`, in document order, as `Name "slice"`. */
function nodes(doc: string): string[] {
  const out: string[] = [];
  gfmParser.parse(doc).iterate({
    enter(n) {
      if (SHOWN.has(n.name)) {
        out.push(`${n.name} ${JSON.stringify(doc.slice(n.from, n.to))}`);
      }
    },
  });
  return out;
}

/** `[name, firstLine, lastLine]` (1-based) for each code block of `tree`. */
function codeBlocks(doc: string, tree: Tree = gfmParser.parse(doc)): [string, number, number][] {
  const lineOf = (pos: number) => doc.slice(0, pos).split("\n").length;
  const out: [string, number, number][] = [];
  tree.iterate({
    enter(n) {
      if (n.name === "FencedCode" || n.name === "CodeBlock") {
        out.push([n.name, lineOf(n.from), lineOf(n.to)]);
      }
    },
  });
  return out;
}

describe("lezer reads a tab after `>` as CommonMark does", () => {
  it("a continuation tab leaves 4 columns, so a fence-shaped line is code, not the close", () => {
    // `>` at column 3: the tab runs to column 8; one column is padding, so
    // `~~~` sits 4 columns into the quote content (5 to 9).
    expect(codeBlocks("> ~~~\n   >\t ~~~\n> \tx\n> ~~~")).toEqual([["FencedCode", 1, 4]]);
    expect(
      nodes("> ~~~\n   >\t ~~~\n> \tx\n> ~~~").filter((n) => n.startsWith("CodeMark"))
    ).toEqual(['CodeMark "~~~"', 'CodeMark "~~~"']);
  });

  it("a continuation tab can make an opener-shaped line indented code", () => {
    expect(codeBlocks(">\n   >\t  ~~~\n> \tx")).toEqual([["CodeBlock", 2, 2]]);
  });

  it("rejects a continuation quote marker indented four columns", () => {
    const doc = ">\n    >  >\t~~~";
    expect(codeLiterals(doc)).toEqual([">  >\t~~~\n"]);
    expect(codeBlocks(doc)).toEqual([["CodeBlock", 2, 2]]);
  });

  it("an opener tab gives one column of padding, so `~~~` 3 columns in opens a fence", () => {
    expect(codeBlocks("   >\t~~~\n   > x\n   > ~~~")).toEqual([["FencedCode", 1, 3]]);
  });

  it.each([
    ["  >\tx", ['Blockquote ">\\tx"', 'QuoteMark ">"', 'Paragraph "x"']],
    ["> \tx", ['Blockquote "> \\tx"', 'QuoteMark ">"', 'Paragraph "x"']],
    [
      ">\t> x",
      [
        'Blockquote ">\\t> x"',
        'QuoteMark ">"',
        'Blockquote "> x"',
        'QuoteMark ">"',
        'Paragraph "x"',
      ],
    ],
    [
      "> a\n  >\tb",
      ['Blockquote "> a\\n  >\\tb"', 'QuoteMark ">"', 'Paragraph "a\\n  >\\tb"', 'QuoteMark ">"'],
    ],
    [
      "> a\n> \tb",
      ['Blockquote "> a\\n> \\tb"', 'QuoteMark ">"', 'Paragraph "a\\n> \\tb"', 'QuoteMark ">"'],
    ],
    [
      "> a\n>\t> b",
      [
        'Blockquote "> a\\n>\\t> b"',
        'QuoteMark ">"',
        'Paragraph "a"',
        'QuoteMark ">"',
        'Blockquote "> b"',
        'QuoteMark ">"',
        'Paragraph "b"',
      ],
    ],
    [
      "> ~~~\n  >\t  x\n> ~~~",
      [
        'Blockquote "> ~~~\\n  >\\t  x\\n> ~~~"',
        'QuoteMark ">"',
        'FencedCode "~~~\\n  >\\t  x\\n> ~~~"',
        'CodeMark "~~~"',
        'QuoteMark ">"',
        'CodeText "  x"',
        'QuoteMark ">"',
        'CodeMark "~~~"',
      ],
    ],
  ])("keeps stock lezer's tree where the tab is 1 column or follows a space: %j", (doc, want) => {
    expect(nodes(doc)).toEqual(want);
  });

  // Indented code measures each line from that line's own quote content. With
  // the padding change and the opener's base kept instead, these split in two
  // or swallow the fence that follows.
  it.each([
    [" >\t\t~~~\n>\t  ~~~", [["CodeBlock", 1, 2]]],
    [
      " >\t\n>\t\t\t~~~\n >\t  ~~~\n   >\t ~~~",
      [
        ["CodeBlock", 2, 2],
        ["FencedCode", 3, 4],
      ],
    ],
  ])("indented code continues by each line's own base: %j", (doc, want) => {
    expect(codeBlocks(doc)).toEqual(want);
  });

  // A quote line holding only whitespace is blank to CommonMark, however wide
  // the whitespace: indented code cannot start on it.
  it.each([
    [">\t\t", ['Blockquote ">\\t\\t"', 'QuoteMark ">"']],
    [
      ">\t\t\n> b",
      ['Blockquote ">\\t\\t\\n> b"', 'QuoteMark ">"', 'QuoteMark ">"', 'Paragraph "b"'],
    ],
  ])("a whitespace-only quote line opens no code block: %j", (doc, want) => {
    expect(nodes(doc)).toEqual(want);
  });

  it("every fence lezer opens in a quote, or a list in a quote, is a fence to CommonMark", () => {
    const prefixes = [">", " >", "   >", "    >"];
    const paddings = ["", " ", "\t"];
    const bodies = ["~~~", "  ~~~", "\t~~~", "x", "- ~~~"];
    const shapes = prefixes.flatMap((p) => paddings.flatMap((s) => bodies.map((b) => p + s + b)));
    let docs = shapes.map((s) => [s]);
    const all: string[][] = [...docs];
    for (let n = 2; n <= 3; n++) {
      docs = docs.flatMap((d) => shapes.map((s) => [...d, s]));
      for (const doc of docs) {
        all.push(doc);
      }
    }
    let withFence = 0;
    let inListItem = 0;
    const mismatches: string[] = [];
    for (const lines of all) {
      const doc = lines.join("\n");
      const lineOf = (pos: number) => doc.slice(0, pos).split("\n").length;
      const lezer: number[] = [];
      gfmParser.parse(doc).iterate({
        enter(n) {
          if (n.name === "FencedCode") {
            lezer.push(lineOf(n.from));
            inListItem += n.node.parent?.name === "ListItem" ? 1 : 0;
          }
        },
      });
      if (lezer.length === 0) {
        continue;
      }
      withFence++;
      const fenced = new Set<number>();
      const walk = (node: ReturnType<CmarkParser["parse"]> | null): void => {
        for (let c = node; c !== null; c = c.next) {
          if (c.type === "code_block" && c.info !== null) {
            fenced.add(c.sourcepos[0][0]);
          }
          walk(c.firstChild);
        }
      };
      walk(new CmarkParser().parse(doc));
      if (lezer.some((l) => !fenced.has(l))) {
        mismatches.push(doc);
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(withFence).toBeGreaterThan(10_000);
    expect(inListItem).toBeGreaterThan(0);
  }, 30_000);

  it("never rescans a line for the column after a tab-padded `>`", () => {
    const spy = vi.spyOn(Line.prototype, "findColumn");
    try {
      gfmParser.parse(`${">\t".repeat(64)}x`);
      gfmParser.parse(`${"> ".repeat(64)}x\n${">\t".repeat(64)}y`);
      expect(spy).toHaveBeenCalledTimes(0);
      // Positive control: the spy sees the parser's own Line.
      gfmParser.parse("- a\n  b");
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("measures a lazy paragraph's space run in linear operations", () => {
    const spy = vi.spyOn(InlineContext.prototype, "char");
    try {
      const count = (n: number) => {
        spy.mockClear();
        gfmParser.parse(`> intro\n${" ".repeat(n)}> - item`);
        return spy.mock.calls.length;
      };
      const small = count(2000);
      const large = count(4000);
      expect(small).toBeGreaterThan(0);
      expect(large).toBeLessThan(3 * small);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["a  \nb", 1],
    ["a \nb", 0],
    ["a     b", 0],
    [`a${" ".repeat(5000)}\nb`, 1],
  ])("preserves HardBreak results: %j", (doc, expected) => {
    let breaks = 0;
    gfmParser.parse(doc).iterate({
      enter(node) {
        if (node.name === "HardBreak") {
          breaks++;
        }
      },
    });
    expect(breaks).toBe(expected);
  });

  it("an incremental reparse across the close threshold matches a fresh parse", () => {
    // The paragraph must stay long (about 200+ chars): only then does the
    // reparse reuse its tree, which is what makes this an incremental test.
    // Since 1.8.2 lezer reuses only up to the last blank line before the edit,
    // so a short block sits between the paragraph and the quote.
    const para = "Lorem ipsum ".repeat(40).trim();
    const before = `${para}\n\nmid\n\n> ~~~\n>\t   ~~~\n> x\n> ~~~`;
    const at = before.indexOf(">\t   ~~~") + 2;
    const after = before.slice(0, at) + before.slice(at + 2);
    const marks = (tree: Tree, doc: string) => {
      const out: string[] = [];
      tree.iterate({
        enter(n) {
          if (n.name === "CodeMark" || n.name === "CodeText") {
            out.push(`${n.name} ${n.from}-${n.to} ${JSON.stringify(doc.slice(n.from, n.to))}`);
          }
        },
      });
      return out;
    };
    const old = gfmParser.parse(before);
    const fresh = gfmParser.parse(after);
    // `>\t   ~~~` is 5 columns into the quote content (code); `>\t ~~~` is 3 (the close).
    expect(marks(old, before).filter((m) => m.startsWith("CodeMark"))).toHaveLength(2);
    expect(marks(fresh, after).filter((m) => m.startsWith("CodeMark"))).toHaveLength(3);
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [
      { fromA: at, toA: at + 2, fromB: at, toB: at },
    ]);
    const reparsed = gfmParser.parse(after, fragments);
    expect(reparsed.children[0]).toBe(old.children[0]);
    expect(marks(reparsed, after)).toEqual(marks(fresh, after));
  });
});

describe("@lezer/markdown quote-padding patch", () => {
  const require_ = createRequire(import.meta.url);
  const cjsPath = require_.resolve("@lezer/markdown");
  const builds = [
    ["dist/index.cjs", readFileSync(cjsPath, "utf8")],
    ["dist/index.js", readFileSync(join(dirname(cjsPath), "index.js"), "utf8")],
  ] as const;
  const count = (text: string, needle: string) => text.split(needle).length - 1;

  it.each(builds)("%s carries this patch's hunks and the earlier ones", (_, dist) => {
    expect(
      count(
        dist,
        "if (line.text.charCodeAt(line.pos + 1) == 9) { line.basePos = line.pos + 2; line.baseIndent = line.indent + 2; }"
      )
    ).toBe(2);
    expect(dist).toContain("else if (line.indent < line.baseIndent + 4) {");
    expect(dist).not.toContain("else if (line.indent < base) {");
    expect(dist).toContain("if (line.indent >= line.baseIndent + 4) return false;");
    expect(dist).toContain("if (line.next < 0 || line.indent < base)");
    expect(dist).toContain("if (next == 32 && cx.char(start - 1) == 32) return -1;");
    // The other hunk in the same patch (bare-marker list start), so a regenerated
    // patch cannot drop it silently.
    expect(count(dist, "cx.block.blank = line.skipSpace(line.basePos) == line.text.length;")).toBe(
      2
    );
  });
});
