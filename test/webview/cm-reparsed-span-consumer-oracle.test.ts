// @vitest-environment happy-dom
//
// Bounded ≡ full at the consumers, over every single-character edit of SHAPE_CORPUS
// (PERF-01). Each edit is applied to a settled base state on the bounded path — the state is
// NOT re-settled, so every field keeps what its bounded update produced — and each bounded
// field's value is compared twice:
//   1. with the same fields re-created over the SAME published tree (a Compartment
//      reconfigure keeps the tree object; identity is asserted), which is what a full
//      rebuild would have produced, and
//   2. with a fresh settled state on the new doc, which is stricter: a difference there that
//      (1) does not show is an incremental-vs-fresh parse divergence upstream, not a span bug.
// The PR #101 counterexamples also get one named row each, so a failure names the case.
//
// cm-reparsed-span.test.ts proves the span against the tree; this proves that the span is
// enough for every consumer's records.
import { syntaxTree } from "@codemirror/language";
import {
  ChangeDesc,
  type ChangeSpec,
  Compartment,
  EditorState,
  type Extension,
} from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { describe, expect, it, vi } from "vitest";
import { calloutMarkerConcealField } from "../../src/webview/cm/decorations/callout-marker-conceal.js";
import { quollFolding } from "../../src/webview/cm/fold/index.js";
import { imageBlockField } from "../../src/webview/cm/image/image-field.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { __reparsedSpanSteps } from "../../src/webview/cm/reparsed-span.js";
import { __blankRunSteps, boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { tableBlockField } from "../../src/webview/cm/table/table-field.js";
import { boundedFieldSnapshot } from "./helpers/bounded-field-snapshot.js";
import { FROZEN, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";
import {
  forEachSingleCharEdit,
  lazyQuoteShape,
  looseListShape,
  nestedListShape,
  SHAPE_CORPUS,
} from "./helpers/table-shape-corpus.js";

// The five extensions cm-structural-guard-fuzz.test.ts mounts (the language plus four field
// groups); `quollFolding()` already holds the three fold gutter fields.
const FIELDS: Extension[] = [
  quollFolding(),
  imageBlockField,
  tableBlockField,
  calloutMarkerConcealField,
];

// cm-structural-guard-fuzz.test.ts's alphabet: the table-shape corpus alphabet without its
// non-ASCII whitespace (a table-delimiter class the line guard needed, not the tree), plus
// `\n`, so Enter is enumerated too.
const ALPHABET = [
  "|",
  "-",
  ":",
  "=",
  "#",
  ">",
  "`",
  "_",
  "*",
  "+",
  ".",
  "!",
  "[",
  "]",
  "(",
  ")",
  "\\",
  " ",
  "\t",
  "x",
  "0",
  "\n",
] as const;

function base(doc: string, fields: Compartment): EditorState {
  return withParseClock(FROZEN, () =>
    settledState(
      EditorState.create({ doc, extensions: [quollMarkdownLanguage(), fields.of(FIELDS)] })
    )
  );
}

function serialiseTree(tree: Tree): string {
  let out = "";
  tree.iterate({
    enter: (n) => {
      out += `${n.name}@${n.from}-${n.to} `;
    },
  });
  return out;
}

function differences(got: Record<string, string>, want: Record<string, string>): string[] {
  return Object.keys(want)
    .filter((k) => got[k] !== want[k])
    .map((k) => `${k}\n    got:  ${got[k]}\n    want: ${want[k]}`);
}

type CheckResult = {
  /** Every difference against either oracle, fresh-parse ones included. */
  failures: string[];
  /** The fresh-parse differences alone (a subset of `failures`). */
  freshFailures: string[];
  bounded: boolean;
  descended: boolean;
  /** The incremental tree differs from a fresh parse of the same text (`treesDiverge`),
   *  whatever the records say. */
  upstream: boolean;
};

/** The upstream census: lezer's incremental tree differs from a fresh parse of the same
 *  text. Computed for every edit on its own, not only when the records differ, so a stale
 *  subtree the consumers happen not to read still counts. */
function treesDiverge(incremental: Tree, fresh: Tree): boolean {
  return serialiseTree(incremental) !== serialiseTree(fresh);
}

/** One edit on the bounded path, compared against both oracles. Returns every difference
 *  unconditionally, and `upstream` for the tree census. */
function check(start: EditorState, fields: Compartment, changes: ChangeSpec): CheckResult {
  return withParseClock(FROZEN, () => {
    const tr = start.update({ changes });
    const next = tr.state;
    if (syntaxTree(next).length !== next.doc.length) {
      return {
        failures: ["the post-edit tree is incomplete under the frozen clock"],
        freshFailures: [],
        bounded: false,
        descended: false,
        upstream: false,
      };
    }
    const plan = boundedRebuildPlan(tr);
    const bounded = plan !== "full";
    const descended = plan !== "full" && plan.descended;
    const got = boundedFieldSnapshot(next);
    const failures: string[] = [];
    const sameTree = next
      .update({ effects: fields.reconfigure([]) })
      .state.update({ effects: fields.reconfigure(FIELDS) }).state;
    if (syntaxTree(sameTree) !== syntaxTree(next)) {
      failures.push("same-snapshot oracle re-parsed (tree identity changed)");
    } else {
      failures.push(
        ...differences(got, boundedFieldSnapshot(sameTree)).map((d) => `same-snapshot ${d}`)
      );
    }
    const fresh = settledState(
      EditorState.create({
        doc: next.doc,
        selection: next.selection,
        extensions: [quollMarkdownLanguage(), fields.of(FIELDS)],
      })
    );
    const freshFailures = differences(got, boundedFieldSnapshot(fresh)).map((d) => `fresh ${d}`);
    failures.push(...freshFailures);
    // Where lezer's own incremental parse differs from a fresh one, no window over the
    // published tree could match a fresh build. Never excused: the corpus asserts the census
    // is empty.
    const upstream = treesDiverge(syntaxTree(next), syntaxTree(fresh));
    return { failures, freshFailures, bounded, descended, upstream };
  });
}

/** Every single-character insert / delete / replace over `ALPHABET` at every offset. */
function forEachEdit(doc: string, visit: (changes: ChangeSpec, label: string) => void): void {
  forEachSingleCharEdit(doc, (e) => {
    // The corpus alphabet's non-ASCII whitespace is not in this alphabet: skip those.
    if (e.inserted !== "" && !(ALPHABET as readonly string[]).includes(e.inserted)) {
      return;
    }
    visit(
      { from: e.pos, to: e.pos + e.deleted.length, insert: e.inserted },
      `${JSON.stringify(e.deleted)}->${JSON.stringify(e.inserted)}@${e.pos}`
    );
  });
  // `\n` is not in the corpus enumerator's alphabet: add its inserts and replaces.
  for (let pos = 0; pos <= doc.length; pos++) {
    visit({ from: pos, insert: "\n" }, `""->"\\n"@${pos}`);
    if (pos < doc.length && doc[pos] !== "\n") {
      visit({ from: pos, to: pos + 1, insert: "\n" }, `${JSON.stringify(doc[pos])}->"\\n"@${pos}`);
    }
  }
}

describe("reparsed span — bounded ≡ full at every consumer", () => {
  it("every single-char edit of SHAPE_CORPUS leaves each consumer's records equal to a full build", () => {
    let checked = 0;
    let bounded = 0;
    const failures: string[] = [];
    const upstream: string[] = [];
    // The container shapes the narrowed span descends into: each must descend at least once,
    // so the run is not vacuous for them.
    const shapes = new Map(
      [looseListShape(10), lazyQuoteShape(10), nestedListShape(10)].map((d) => [d, 0])
    );
    for (const doc of SHAPE_CORPUS) {
      const fields = new Compartment();
      const start = base(doc, fields);
      forEachEdit(doc, (changes, label) => {
        if (failures.length >= 5) {
          return;
        }
        const r = check(start, fields, changes);
        const key = `${JSON.stringify(doc)} ${label}`;
        checked++;
        if (r.bounded) {
          bounded++;
        }
        if (r.descended && shapes.has(doc)) {
          shapes.set(doc, (shapes.get(doc) ?? 0) + 1);
        }
        if (r.upstream) {
          upstream.push(key);
        }
        if (r.failures.length > 0) {
          failures.push(`doc=${JSON.stringify(doc)} edit=${label}\n  ${r.failures.join("\n  ")}`);
        }
      });
    }
    // No edit leaves lezer's incremental tree different from a fresh parse, records or not.
    // The one case on stock 1.8.3 (a whitespace deletion at offset 0, `" > -\titem…"`) is
    // fixed by the FragmentCursor hunk of patches/@lezer__markdown@1.8.3.patch. Asserted
    // first, so a divergence reports as one even when records also differ.
    expect(upstream).toEqual([]);
    expect(failures).toEqual([]);
    // Non-vacuity: on a complete tree every edit takes the bounded path, so a span that is
    // too narrow cannot hide behind a full rebuild.
    expect(checked).toBeGreaterThan(100_000);
    expect(bounded).toBe(checked);
    for (const [doc, n] of shapes) {
      expect(n, `descending edits on ${JSON.stringify(doc.slice(0, 30))}`).toBeGreaterThan(0);
    }
  }, 1_200_000);

  it("the tree census counts differing trees even when every consumer's records agree", () => {
    // Same length, no block structure any consumer reads: Emphasis against InlineCode.
    const a = base("para *b*\n", new Compartment());
    const b = base("para `b`\n", new Compartment());
    expect(differences(boundedFieldSnapshot(a), boundedFieldSnapshot(b))).toEqual([]);
    expect(treesDiverge(syntaxTree(a), syntaxTree(b))).toBe(true);
    expect(treesDiverge(syntaxTree(a), syntaxTree(a))).toBe(false);
  });

  it.each(["## tail", "plain tail"])(
    "a doc-start whitespace deletion leaves no stale subtree for the next edit (%s)",
    (tail) => {
      // Two transactions, never settled. On stock @lezer/markdown 1.8.3, deleting the space
      // before the quote reused the old quote without its left context: the CodeBlock stayed
      // where a fresh parse has a heading inside the list item. The next edit, whose unchanged
      // prefix is under lezer's 128-char reuse gap, re-parsed the quote fresh under an
      // unchanged outer node, so a field that kept the quote's records missed the heading's
      // fold marker. Both tails: the retired ATX guard rebuilt only after a `#` line edit.
      const fields = new Compartment();
      const s0 = base(` > -\titem\n>\n>     # h\n\n${tail}`, fields);
      const sameSnapshot = (state: EditorState): string[] => {
        const re = state
          .update({ effects: fields.reconfigure([]) })
          .state.update({ effects: fields.reconfigure(FIELDS) }).state;
        expect(syntaxTree(re)).toBe(syntaxTree(state));
        return differences(boundedFieldSnapshot(state), boundedFieldSnapshot(re));
      };
      const headings = (state: EditorState): number => {
        let n = 0;
        syntaxTree(state).iterate({
          enter: (node) => {
            if (node.name === "ATXHeading1") {
              n++;
            }
          },
        });
        return n;
      };
      withParseClock(FROZEN, () => {
        const tr1 = s0.update({ changes: { from: 0, to: 1 } });
        expect(boundedRebuildPlan(tr1)).not.toBe("full");
        // The incremental tree already holds the heading a fresh parse has.
        expect(headings(tr1.state)).toBe(1);
        expect(sameSnapshot(tr1.state)).toEqual([]);
        const tr2 = tr1.state.update({ changes: { from: tr1.state.doc.length, insert: "x" } });
        expect(boundedRebuildPlan(tr2)).not.toBe("full");
        expect(headings(tr2.state)).toBe(1);
        expect(sameSnapshot(tr2.state)).toEqual([]);
      });
    }
  );

  const COUNTEREXAMPLES: Array<{ name: string; doc: string; changes: (d: string) => ChangeSpec }> =
    [
      {
        name: "- a → -a",
        doc: "text\n- a\n\n  # inner\n\nafter\n",
        changes: (d) => ({ from: d.indexOf("- a") + 1, to: d.indexOf("- a") + 2 }),
      },
      {
        name: "--- → ---x",
        doc: "title\n---\n\npara\n",
        changes: (d) => ({ from: d.indexOf("---") + 3, insert: "x" }),
      },
      {
        name: "<script → <scripx",
        doc: "<script>\n\nalert\n\n</script>\n\n# h\n",
        changes: (d) => ({
          from: d.indexOf("<script") + 6,
          to: d.indexOf("<script") + 7,
          insert: "x",
        }),
      },
      {
        name: "--x> → -->",
        doc: "<!-- c\n\n--x>\n\n# h\n",
        changes: (d) => ({ from: d.indexOf("--x>") + 2, to: d.indexOf("--x>") + 3 }),
      },
      {
        name: "- x → - # x",
        doc: "- x\nlazy\n\n  ## inner\n\n  - nested\n\ntail",
        changes: () => ({ from: 2, insert: "# " }),
      },
      {
        name: "delete x in # a--x>b",
        doc: "<!-- open\n# a--x>b\n\n# after\n",
        changes: (d) => ({ from: d.indexOf("--x>") + 2, to: d.indexOf("--x>") + 3 }),
      },
      {
        name: "1. a → 1.  a",
        doc: "1. a\n   cont\n\n   # inner\n\npara\n",
        changes: () => ({ from: 2, insert: " " }),
      },
      {
        name: "info appended to a fence closer",
        doc: "```\ncode\n```\n\n# h\n\n```\nmore\n```\n\ntail\n",
        changes: () => ({ from: 12, insert: "x" }),
      },
      {
        name: "fence-opener break (swallows to the next closer)",
        doc: "# a\n\n```\ncode\n```\n\n## swallowed\n\n- item\n\n```js\nmore\n```\n\n# tail\n",
        changes: (d) => ({ from: d.indexOf("```"), to: d.indexOf("```") + 1 }),
      },
    ];

  it("a fence opener typed inside a list item swallows the item's nested list and heading", () => {
    // One char: the third backtick completes "``" into an opener inside the item. The fence
    // runs to the item's end, so the nested list and heading after it vanish from the same
    // container; the list itself keeps its extent, so the span descends into it.
    const doc = "intro\n\n- item\n\n  ``\n\n  - nested\n\n  # heading\n\n- next\n\ntail\n";
    const fields = new Compartment();
    const r = check(base(doc, fields), fields, { from: doc.indexOf("``") + 2, insert: "`" });
    expect(r.failures).toEqual([]);
    expect(r.descended).toBe(true);
  });

  it.each(COUNTEREXAMPLES)("PR #101 counterexample: $name", ({ doc, changes }) => {
    const fields = new Compartment();
    const r = check(base(doc, fields), fields, changes(doc));
    expect(r.failures).toEqual([]);
    expect(r.bounded).toBe(true);
  });

  it("N carets in N consecutive heading bodies: witness checks and blank-run walks stay linear in N", () => {
    // Every heading is the edit's own block, so none is a witness. Walking outward from each
    // changed range would re-check the same headings for every caret (O(N²)); the span is
    // one enclosing interval, so only its outermost ranges are walked. The headings share one
    // blank-free run, so expanding every caret's range to its run would walk the same N lines
    // once per caret in each fold and callout field (O(N²) line visits); each run is walked
    // once per field instead.
    const stepsFor = (n: number): { witness: number; blankRun: number } => {
      const doc = `intro\n\n${Array.from({ length: n }, (_, i) => `## heading ${i} body\n`).join("")}\ntail\n`;
      const fields = new Compartment();
      const changes: ChangeSpec[] = [];
      for (let i = doc.indexOf(" body"); i >= 0; i = doc.indexOf(" body", i + 1)) {
        changes.push({ from: i, insert: "x" });
      }
      expect(changes).toHaveLength(n);
      const start = base(doc, fields);
      // The field updates alone: check() below also builds oracle states, whose full
      // builds never expand.
      const before = __blankRunSteps;
      withParseClock(FROZEN, () => start.update({ changes }).state);
      const blankRun = __blankRunSteps - before;
      const r = check(start, fields, changes);
      expect(r.failures).toEqual([]);
      expect(r.bounded).toBe(true);
      return { witness: __reparsedSpanSteps, blankRun };
    };
    const small = stepsFor(20);
    const large = stepsFor(200);
    expect(small.witness).toBeLessThanOrEqual(8);
    expect(large.witness).toBe(small.witness);
    // Non-vacuity: the fields do expand here (the plan does not descend).
    expect(small.blankRun).toBeGreaterThan(0);
    // Linear: 10× the headings may cost at most ~10× the line visits (quadratic is ~100×),
    // and each of the four expanding fields visits each line a bounded number of times.
    expect(large.blankRun).toBeLessThanOrEqual(small.blankRun * 12);
    expect(large.blankRun).toBeLessThanOrEqual(4 * 3 * (200 + 4));
  });

  it("N heading edits plus a fence-opener break exposing M headings: mapping work stays linear", () => {
    // The break exposes M new top-level headings with no old counterpart, so the forward
    // walk checks each one. Mapping their boundaries with ChangeDesc.mapPos / touchesRange
    // would rescan all N earlier change sections per heading (O(N × M)). Work is weighted
    // like CodeMirror's own scan: each call costs the change sections ending before it.
    const run = (n: number): number => {
      const doc =
        `intro\n\n${Array.from({ length: n }, (_, i) => `## heading ${i} body\n\n`).join("")}` +
        `\`\`\`\n${"## h\n".repeat(n)}\`\`\`\n\ntail\n`;
      const changes: ChangeSpec[] = [];
      for (let i = doc.indexOf(" body"); i >= 0; i = doc.indexOf(" body", i + 1)) {
        changes.push({ from: i, insert: "x" });
      }
      const fence = doc.indexOf("```");
      changes.push({ from: fence, to: fence + 1 });
      expect(changes).toHaveLength(n + 1);
      // The plan alone, on a state without the fields (whose own RangeSet mapping is
      // CodeMirror's cost, not the span's).
      const bare = withParseClock(FROZEN, () =>
        settledState(EditorState.create({ doc, extensions: [quollMarkdownLanguage()] }))
      );
      const tr = withParseClock(FROZEN, () => {
        const t = bare.update({ changes });
        void t.state;
        return t;
      });
      expect(syntaxTree(tr.state).length).toBe(tr.state.doc.length);
      let work = 0;
      const weigh = (desc: ChangeDesc, pos: number): void => {
        desc.iterChangedRanges((fromA, toA) => {
          if (toA < pos || (toA === pos && fromA < pos)) {
            work++;
          }
        }, true);
      };
      const mapPos = ChangeDesc.prototype.mapPos;
      const touchesRange = ChangeDesc.prototype.touchesRange;
      const spies = [
        vi.spyOn(ChangeDesc.prototype, "mapPos").mockImplementation(function (
          this: ChangeDesc,
          ...args: Parameters<ChangeDesc["mapPos"]>
        ) {
          weigh(this, args[0]);
          return mapPos.apply(this, args) as number;
        }),
        vi.spyOn(ChangeDesc.prototype, "touchesRange").mockImplementation(function (
          this: ChangeDesc,
          ...args: Parameters<ChangeDesc["touchesRange"]>
        ) {
          weigh(this, args[0]);
          return touchesRange.apply(this, args);
        }),
      ];
      let plan: ReturnType<typeof boundedRebuildPlan>;
      try {
        plan = boundedRebuildPlan(tr);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expect(plan).not.toBe("full");
      // Records equal a full build, same-snapshot and fresh.
      const fields = new Compartment();
      const r = check(base(doc, fields), fields, changes);
      expect(r.failures).toEqual([]);
      expect(r.bounded).toBe(true);
      return work;
    };
    const small = run(20);
    const large = run(200);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(small * 15);
  });
});
