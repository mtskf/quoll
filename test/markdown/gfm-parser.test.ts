import { type SyntaxNode, type Tree, TreeFragment } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { gfmParser } from "../../src/markdown/gfm-parser.js";

/** Every ListItem span, in document order. */
function listItems(tree: Tree): string[] {
  const out: string[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "ListItem") {
        out.push(`${n.from}-${n.to}`);
      }
    },
  });
  return out;
}

/** The ListItem holding offset `pos`, as `from-to`, or null outside any item. */
function itemAt(doc: string, pos: number): string | null {
  let n: SyntaxNode | null = gfmParser.parse(doc).resolveInner(pos, 1);
  while (n !== null && n.name !== "ListItem") {
    n = n.parent;
  }
  return n === null ? null : `${n.from}-${n.to}`;
}

describe("gfmParser", () => {
  it("parses a GFM table (GFM extension is configured)", () => {
    const tree = gfmParser.parse("| a | b |\n| - | - |\n| 1 | 2 |\n");
    let sawTable = false;
    tree.iterate({
      enter: (n) => {
        if (n.name === "Table") {
          sawTable = true;
        }
      },
    });
    expect(sawTable).toBe(true);
  });

  it("emits a HardBreak node for a two-space line break", () => {
    const tree = gfmParser.parse("a  \nb\n");
    let sawHardBreak = false;
    tree.iterate({
      enter: (n) => {
        if (n.name === "HardBreak") {
          sawHardBreak = true;
        }
      },
    });
    expect(sawHardBreak).toBe(true);
  });
});

// Bare-marker items under @lezer/markdown 1.8.3 + patches/@lezer__markdown@1.8.3.patch.
// CommonMark: a bare item may start with at most one blank line, so a blank right
// after the marker ends it; a blank between two body blocks does not. Stock 1.8.1
// ended the item at the later blank too, and its tree depended on edit history
// (fixed in 1.8.3). The patch's list hunk covers the marker-line cases below.
describe("gfmParser — bare-marker list items", () => {
  it.each([
    ["-\n\n  body", "0-1"],
    ["9.\n\n   body", "0-2"],
    ["9. \n\n   body", "0-3"],
    // Whitespace left after the one-column separator: stock 1.8.3 compares `basePos`
    // (just past the separator) with the line length and misses these. A lone tab
    // (`-\t`) is already fine there.
    ["-  \n\n  body", "0-3"],
    ["- \t\n\n  body", "0-3"],
    ["9.   \n\n   body", "0-5"],
  ])("ends the item at a blank line right after the marker (%j)", (doc, item) => {
    expect(listItems(gfmParser.parse(doc))).toEqual([item]);
    expect(itemAt(doc, doc.indexOf("body"))).toBeNull();
  });

  it.each([["-\n  first\n\n  second"], ["9. \n   first\n\n   second"]])(
    "keeps a later blank line inside the item (%j)",
    (doc) => {
      expect(itemAt(doc, doc.indexOf("first"))).toBe(`0-${doc.length}`);
      expect(itemAt(doc, doc.indexOf("second"))).toBe(`0-${doc.length}`);
    }
  );

  it("gives an incrementally reparsed item the same tree as a fresh parse", () => {
    const tail = Array.from({ length: 40 }, (_, i) => `para ${i}`).join("\n\n");
    const body = "\n  first line of the item body\n\n  second paragraph of the item\n\n";
    const before = `-${body}${tail}`;
    const after = `- ${body}${tail}`;
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(gfmParser.parse(before)), [
      { fromA: 1, toA: 1, fromB: 1, toB: 2 },
    ]);
    const incremental = gfmParser.parse(after, fragments);
    expect(listItems(incremental)).toEqual(listItems(gfmParser.parse(after)));
    expect(listItems(incremental)).toEqual([`0-${after.indexOf("item\n\npara") + 4}`]);
  });
});

// The GFM table parser's endLeaf tests the line after a pipe-bearing paragraph line
// against delimiterLine. The 1.7.0–1.8.2 spelling backtracks quadratically on a
// long indent (about 1 s here); 1.8.3's is linear. Tabs, not spaces: a long
// space run also hits the inline HardBreak scan, a separate quadratic path that
// 1.6.4 already had (patched separately).
describe("gfmParser — long indented line after a table-like line", () => {
  it("parses a 40,000-tab indent in linear time", () => {
    // Pin the GROWTH, not a wall-clock bound: an absolute ms limit went red under
    // full-suite load (254 ms against 200), while load slows both sizes alike and
    // leaves their ratio alone. Same scheme as the <br>-run test in
    // cm-html-to-markdown.test.ts: fastest of five interleaved samples per size.
    // For 4x the indent the quadratic 1.8.1 spelling grows about 16x; 8 separates it
    // from a linear parse.
    const K = 10_000;
    const sampleMs = (k: number): number => {
      const doc = `intro\nx | y\n${"\t".repeat(k)}plain prose`;
      const t0 = performance.now();
      const tree = gfmParser.parse(doc);
      const ms = performance.now() - t0;
      expect(tree.toString()).toBe("Document(Paragraph)");
      return ms;
    };
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 5; i++) {
      small = Math.min(small, sampleMs(K));
      large = Math.min(large, sampleMs(4 * K));
    }
    expect(large / small).toBeLessThan(8);
  });
});

// Upstream 1.8.2 behaviour changes that Quoll now depends on (1.8.1 + its patch
// fails each of these). CodeMirror stops and resumes the parse at the viewport
// edge, and the editor reads QuoteMark and LinkReference nodes directly.
describe("gfmParser — 1.8.2+ behaviour", () => {
  /** Every node as `name@from-to`, in document order. */
  const nodes = (tree: Tree): string => {
    const out: string[] = [];
    tree.iterate({
      enter: (n) => {
        out.push(`${n.name}@${n.from}-${n.to}`);
      },
    });
    return out.join(" ");
  };

  it("resumes a parse stopped inside nested lists with the fresh tree", () => {
    // Ported from upstream's test-incremental.ts (1.8.3). 1.8.1 + patch: 74 of
    // these 398 stop points resume into a different tree.
    const body =
      "- Parent\n  - Bullet\n\n  99. Number\n  1000. Next\n        continuation\n\n  - Again\n  - [ ] Task";
    const docs = [
      "> - a\n>   - b\n> \n>   1. d\n>   - c\n\nz",
      ...["", "> ", "> > "].map(
        (prefix) =>
          `prefix\n\n${body
            .split("\n")
            .map((line) => prefix + line)
            .join("\n")}\n\nend`
      ),
    ];
    const mismatches: string[] = [];
    for (const doc of docs) {
      const fresh = nodes(gfmParser.parse(doc));
      for (let at = 1; at < doc.length; at++) {
        const partial = gfmParser.startParse(doc);
        partial.stopAt(at);
        let tree = partial.advance();
        while (tree === null) {
          tree = partial.advance();
        }
        const resumed = gfmParser.parse(doc, TreeFragment.addTree(tree, [], true));
        if (nodes(resumed) !== fresh) {
          mismatches.push(`${JSON.stringify(doc)} @${at}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("reuses no block that a later table line looked ahead into", () => {
    // Ported from upstream's test-incremental.ts (1.8.3). Deleting the `-` turns
    // the table back into a paragraph line. 1.8.1 + patch reuses the paragraph
    // before it and gives three Paragraphs; a fresh parse gives two.
    const before = `${"x".repeat(122)}\n\na\na|\n-|`;
    const at = before.indexOf("-");
    const after = before.slice(0, at) + before.slice(at + 1);
    expect(gfmParser.parse(before).toString()).toContain("Table");
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(gfmParser.parse(before)), [
      { fromA: at, toA: at + 1, fromB: at, toB: at },
    ]);
    const fresh = gfmParser.parse(after);
    expect(fresh.toString()).toBe("Document(Paragraph,Paragraph)");
    expect(nodes(gfmParser.parse(after, fragments))).toBe(nodes(fresh));
  });

  it("gives a quoted Setext underline its own QuoteMark", () => {
    const doc = "> Title\n> more\n> ---";
    const marks: number[] = [];
    gfmParser.parse(doc).iterate({
      enter: (n) => {
        if (n.name === "QuoteMark") {
          marks.push(n.from);
        }
      },
    });
    expect(marks).toEqual([0, 8, 15]);
  });

  it("accepts a 999-character link label and rejects a 1,000-character one", () => {
    const def = (n: number) => `[${"a".repeat(n)}]: /url`;
    expect(gfmParser.parse(def(999)).topNode.firstChild?.name).toBe("LinkReference");
    expect(gfmParser.parse(def(1000)).topNode.firstChild?.name).toBe("Paragraph");
  });

  it("applies the same bound to an explicit reference label", () => {
    const links = (n: number) => {
      const out: string[] = [];
      gfmParser.parse(`[name][${"a".repeat(n)}]`).iterate({
        enter: (node) => {
          if (node.name === "Link" || node.name === "LinkLabel") {
            out.push(`${node.name}@${node.from}-${node.to}`);
          }
        },
      });
      return out;
    };
    // 1.8.1 + patch: two separate Links at 999 as well.
    expect(links(999)).toEqual(["Link@0-1007", "LinkLabel@6-1007"]);
    expect(links(1000)).toEqual(["Link@0-6", "Link@6-1008"]);
  });
});
