// @vitest-environment node
//
// patches/@lezer__markdown@1.8.3.patch adds one line to `FragmentCursor.moveTo`: at position 0
// a fragment with `openStart` (one that `TreeFragment.applyChanges` cut at a change) is not
// reused. Stock lezer reuses fragments starting at or before `pos - 1`, except at 0, where it
// takes any fragment starting at 0 — and a deletion `[0, k)` leaves exactly that: a fragment at
// 0 whose blocks began at old offset k, reused without the context the deleted text gave them.
// A whitespace deletion at the doc start then keeps a stale subtree (` > -\titem\n>\n>     # h`
// keeps an indented CodeBlock where a fresh parse has a heading inside the list item), which a
// later re-parse silently corrects under an unchanged outer node. Drop the hunk once upstream
// ships an equivalent fix; this file is the test to run against the unpatched candidate.
import { type Tree, TreeFragment } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { gfmParser } from "../../src/markdown/gfm-parser.js";

function serialise(tree: Tree): string {
  let out = "";
  tree.iterate({
    enter: (n) => {
      out += `${n.name}@${n.from}-${n.to} `;
    },
  });
  return out;
}

/** The incremental parse of `doc` with `[from, to)` deleted, reusing `doc`'s tree. */
function incrementalAfterDelete(doc: string, from: number, to: number): Tree {
  const old = gfmParser.parse(doc);
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [
    { fromA: from, toA: to, fromB: from, toB: from },
  ]);
  return gfmParser.parse(doc.slice(0, from) + doc.slice(to), fragments);
}

describe("@lezer/markdown fragment reuse at the document start (Quoll patch)", () => {
  it("deleting the space before a doc-start quote re-parses it with its new indentation", () => {
    const doc = " > -\titem\n>\n>     # h\n\n## tail";
    const next = doc.slice(1);
    const incremental = serialise(incrementalAfterDelete(doc, 0, 1));
    expect(incremental).toContain("ATXHeading1@17-20");
    expect(incremental).toBe(serialise(gfmParser.parse(next)));
  });

  it("incremental equals fresh for every whitespace deletion at offset 0 (seeded fuzz)", () => {
    let seed = 7;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const ALPHABET = [">", " ", " ", "-", "\t", "#", "\n", "\n", "a", "1.", "`", "*", "|"];
    let compared = 0;
    const diverged: string[] = [];
    for (let i = 0; i < 8000; i++) {
      // Every doc opens with whitespace, so each deletion below is a whitespace deletion.
      let doc = [" ", "  ", "\t", " \t"][rand(4)] as string;
      const len = 4 + rand(36);
      for (let j = 0; j < len; j++) {
        doc += ALPHABET[rand(ALPHABET.length)];
      }
      for (let k = 1; k <= doc.length && /[ \t]/.test(doc[k - 1] as string); k++) {
        compared++;
        const got = serialise(incrementalAfterDelete(doc, 0, k));
        const want = serialise(gfmParser.parse(doc.slice(k)));
        if (got !== want && diverged.length < 5) {
          diverged.push(JSON.stringify([doc, k]));
        }
      }
    }
    expect(diverged).toEqual([]);
    expect(compared).toBeGreaterThan(8000);
  });
});
