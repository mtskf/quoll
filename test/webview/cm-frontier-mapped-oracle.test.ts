// @vitest-environment happy-dom
//
// Differential oracle for the mapped-frontier half of `frontierIncomplete`
// (src/webview/cm/structural-guard.ts). While the published syntax-tree snapshot is PARTIAL,
// a bounded field may keep its records when the frontier only mapped through the edit
// (`new length === mapPos(old length)`). That rests on how the upstream parser places its
// stop, with no proof — this file is the evidence. A failure here is a counterexample: the
// fix is the redesign named in the docblock (rebuild from the top-level blocks straddling
// the frontier), not a patch to the comparison and not a weaker oracle.
//
// What "full rebuild" means here: the SAME published snapshot, walked by freshly created
// fields. The fields sit in a Compartment; reconfiguring it to [] and back re-creates them
// while `LanguageState.apply` keeps the tree object (a non-docChanged transaction with
// `tree == context.tree` returns `this`). Tree identity is asserted at every comparison, so
// a CodeMirror change that re-parses there goes red instead of comparing two parses. The
// re-create must run BEFORE any `ensureSyntaxTree` on that state: after a context-only
// advance the reconfigure would publish the newer tree.
//
// Every parse runs on a controlled clock (./helpers/parse-clock.ts): frozen = each parse
// reaches the stop CodeMirror asks for, fuel = the budget expires after a fixed amount of
// work (a deterministic stand-in for a descheduled process — this is what regresses a
// frontier). Nothing here reads the wall clock, so a seed replays exactly and the
// non-vacuity counters are stable under load.
import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import {
  ChangeDesc,
  type ChangeSpec,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Text,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { calloutMarkerConcealField } from "../../src/webview/cm/decorations/callout-marker-conceal.js";
import {
  fencedCodeCollapseField,
  fencedCodeCollapseFieldFullRecompute,
} from "../../src/webview/cm/fenced-code/fenced-code-collapse.js";
import { setFencedCollapseEffect } from "../../src/webview/cm/fenced-code/fenced-code-collapse-state.js";
import {
  headingFoldGutterLineClass,
  headingRhythmFoldGutterLineClass,
  listFoldGutterLineClass,
  quollFolding,
} from "../../src/webview/cm/fold/index.js";
import { imageBlockField } from "../../src/webview/cm/image/image-field.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { isLocalEdit } from "../../src/webview/cm/reparsed-span.js";
import { __blankRunSteps, boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { tableBlockField } from "../../src/webview/cm/table/table-field.js";
import {
  boundedFieldSnapshot,
  fencedMismatches,
  serializeGutter,
} from "./helpers/bounded-field-snapshot.js";
import { FROZEN, type ParseClock, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";

const FIELDS: Extension[] = [
  quollFolding(), // already contains the three fold gutter fields — do not mount them twice
  tableBlockField,
  imageBlockField,
  calloutMarkerConcealField,
  fencedCodeCollapseField,
  fencedCodeCollapseFieldFullRecompute,
];

/** `CodeMirror`'s init stop in a bare EditorState: `min(3000, doc.length)`. */
const INIT_STOP = 3000;

function makeState(doc: string, fields: Compartment, extensions: Extension = FIELDS): EditorState {
  return withParseClock(FROZEN, () =>
    EditorState.create({ doc, extensions: [quollMarkdownLanguage(), fields.of(extensions)] })
  );
}

/** Runs `make` under `clock` and evaluates the lazy `tr.state` inside it. */
function under(clock: ParseClock, make: () => Transaction): Transaction {
  return withParseClock(clock, () => {
    const tr = make();
    void tr.state;
    return tr;
  });
}

interface Frontiers {
  readonly old: number;
  readonly mapped: number;
  readonly next: number;
}

function frontiers(tr: Transaction): Frontiers {
  const old = syntaxTree(tr.startState).length;
  return { old, mapped: tr.changes.mapPos(old), next: syntaxTree(tr.state).length };
}

function recreateFields(
  state: EditorState,
  fields: Compartment,
  extensions: Extension = FIELDS
): EditorState {
  return withParseClock(
    FROZEN,
    () =>
      state
        .update({ effects: fields.reconfigure([]) })
        .state.update({ effects: fields.reconfigure(extensions) }).state
  );
}

/** Compares `state`'s bounded fields with fields re-created over the same snapshot, plus
 *  the fenced history check. Returns a failure description, or null. */
function compareWithRecreated(
  state: EditorState,
  fields: Compartment,
  extensions: Extension = FIELDS
): string | null {
  const oracle = recreateFields(state, fields, extensions);
  if (syntaxTree(oracle) !== syntaxTree(state)) {
    return "re-created oracle does not hold the same tree object (CodeMirror re-parsed)";
  }
  return diff(boundedFieldSnapshot(state), boundedFieldSnapshot(oracle), state);
}

function diff(
  got: Record<string, string>,
  want: Record<string, string>,
  state: EditorState
): string | null {
  const bad = Object.keys(want).filter((k) => got[k] !== want[k]);
  bad.push(...fencedMismatches(state));
  if (bad.length === 0) {
    return null;
  }
  return bad
    .map((k) => `${k}\n  got:  ${got[k] ?? "(fenced history)"}\n  want: ${want[k] ?? ""}`)
    .join("\n");
}

function excerpt(doc: string, at: number): string {
  return JSON.stringify(doc.slice(Math.max(0, at - 80), at + 80));
}

// ---------------------------------------------------------------------------------------
// Geometry suite: the init stop placed inside each block kind.

const TAIL = Array.from(
  { length: 2000 },
  (_, i) => `Tail paragraph ${i} of plain prose after the target block.\n`
).join("\n");

interface Geometry {
  readonly kind: string;
  /** The node whose complete-parse range the stop is placed inside. */
  readonly node: string;
  readonly block: string;
  /** Text inside the block where edit (b) lands. */
  readonly inside: string;
}

const FENCE = ["```txt", ...Array.from({ length: 30 }, (_, i) => `code line ${i}`), "```"].join(
  "\n"
);

const GEOMETRIES: Geometry[] = [
  {
    kind: "table",
    node: "Table",
    block: [
      "| head a | head b | head c |",
      "| --- | :-: | --: |",
      ...Array.from({ length: 8 }, (_, i) => `| r${i}a | r${i}b | r${i}c |`),
    ].join("\n"),
    inside: "r3b",
  },
  {
    kind: "image",
    node: "Image",
    block: `![${Array.from({ length: 12 }, (_, i) => `word${i}`).join(" ")}](https://example.com/p.png "a title")`,
    inside: "word5",
  },
  {
    kind: "fence",
    node: "FencedCode",
    block: FENCE,
    inside: "code line 7",
  },
  {
    kind: "list",
    node: "BulletList",
    block: [
      "- first item text",
      "  - nested item text",
      "  - nested again",
      "- second item text",
      "- third item text",
    ].join("\n"),
    inside: "nested again",
  },
  {
    kind: "callout",
    node: "Blockquote",
    block: ["> [!NOTE]", "> callout body line one", "> callout body line two"].join("\n"),
    inside: "body line two",
  },
  {
    kind: "heading",
    node: "SetextHeading1",
    block: [
      "Setext heading title text",
      "=========================",
      "",
      "## ATX heading text",
    ].join("\n"),
    inside: "title text",
  },
];

/** Prose paragraphs totalling exactly `n` characters, ending in a blank line. */
function padding(n: number): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; n - used > 120; i++) {
    const p = `Paragraph ${i} of plain prose before the target block.\n\n`;
    parts.push(p);
    used += p.length;
  }
  const rest = n - used;
  parts.push(`${"z".repeat(rest - 2)}\n\n`);
  return parts.join("");
}

function completeRange(doc: string, node: string): [number, number] {
  const state = withParseClock(FROZEN, () =>
    settledState(EditorState.create({ doc, extensions: [quollMarkdownLanguage()] }))
  );
  let found: [number, number] | null = null;
  syntaxTree(state).iterate({
    enter: (n) => {
      if (found === null && n.name === node) {
        found = [n.from, n.to];
      }
      return found === null;
    },
  });
  if (found === null) {
    throw new Error(`fixture has no ${node}`);
  }
  return found;
}

/** A doc whose complete-parse `node` range holds the init stop at `pick(from, to)`. */
function docWithStopInside(g: Geometry, pick: (from: number, to: number) => number): string {
  let pad = 2000;
  for (let attempt = 0; attempt < 4; attempt++) {
    const doc = `${padding(pad)}${g.block}\n\n${TAIL}`;
    const [from, to] = completeRange(doc, g.node);
    const shift = INIT_STOP - pick(from, to);
    if (shift === 0) {
      return doc;
    }
    pad += shift;
  }
  throw new Error(`could not place the init stop inside the ${g.kind}`);
}

const PLACEMENTS: Array<[string, (from: number, to: number) => number]> = [
  ["start + 1", (from) => from + 1],
  ["middle", (from, to) => Math.floor((from + to) / 2)],
  ["end - 1", (_from, to) => to - 1],
];

function blankFreeHeadings(count: number): string {
  return `First prose line\n${"## h\n".repeat(count)}Final prose line`;
}

describe("mapped-frontier admission — geometry", () => {
  it.each(GEOMETRIES)("is sound when the frontier is requested inside a $kind", (g) => {
    for (const [where, pick] of PLACEMENTS) {
      const doc = docWithStopInside(g, pick);
      const fields = new Compartment();
      const state = makeState(doc, fields);
      const [, blockTo] = completeRange(doc, g.node);
      const frontier = syntaxTree(state).length;
      expect(frontier).toBeLessThan(doc.length); // the snapshot is partial
      const nextLine = doc.indexOf("Tail paragraph 0");
      const edits: Array<[string, number]> = [
        ["(a) prose above", 5],
        ["(b) inside the block", doc.indexOf(g.inside) + 2],
        ["(c) line after the block", Math.max(nextLine, blockTo)],
        ["(d) beyond the published end", Math.min(doc.length, frontier + 5000)],
        ["(d') exactly at the published end", frontier],
      ];
      let mappedEqualBounded = 0;
      const unexpectedFull: string[] = [];
      for (const [label, at] of edits) {
        const tr = under(FROZEN, () => state.update({ changes: { from: at, insert: "x" } }));
        const f = frontiers(tr);
        const verdictFull = boundedRebuildPlan(tr) === "full";
        if (f.next === f.mapped) {
          if (verdictFull) {
            unexpectedFull.push(label);
          } else {
            mappedEqualBounded++;
          }
        }
        const failure = compareWithRecreated(tr.state, fields);
        expect(
          failure,
          `${g.kind} ${where} ${label} frontier ${f.old}/${f.mapped}/${f.next} full=${verdictFull}\n` +
            excerpt(tr.state.doc.toString(), f.next)
        ).toBeNull();
      }
      // Non-vacuity: this geometry exercised the mapped-equal bounded arm and compared it.
      expect(mappedEqualBounded, `${g.kind} ${where} mappedEqualBounded`).toBeGreaterThan(0);
      expect(unexpectedFull, `${g.kind} ${where} mapped-equal edits`).toEqual([]);
    }
  });

  it("matches a full rebuild when the frontier stops inside a blank-free ATX run", () => {
    const fields = new Compartment();
    const state = makeState(blankFreeHeadings(4000), fields);
    const tr = under(FROZEN, () => state.update({ changes: { from: 5, insert: "x" } }));
    const f = frontiers(tr);
    expect(state.doc.lineAt(f.old).text).toBe("## h");
    expect(f.next).toBeLessThan(tr.state.doc.length);
    expect(f.next).toBe(f.mapped);
    expect(boundedRebuildPlan(tr)).not.toBe("full");
    expect(compareWithRecreated(tr.state, fields)).toBeNull();
  });

  it("admits a mapped-equal insert exactly at the published end", () => {
    // Start the fence one character before the init stop. Lezer finishes the fence and
    // publishes up to the start of the next line. Keep that line nonblank so inserting
    // a letter there preserves blankness as well as the published length.
    const doc = `${padding(INIT_STOP - 1)}${FENCE}\n${TAIL}`;
    const fields = new Compartment();
    const state = makeState(doc, fields);
    const at = syntaxTree(state).length;
    expect(at).toBe(doc.indexOf("Tail paragraph 0"));
    expect(at).toBeLessThan(doc.length);

    const tr = under(FROZEN, () => state.update({ changes: { from: at, insert: "x" } }));
    const f = frontiers(tr);
    expect(f.mapped).toBe(f.old);
    expect(f.next).toBe(f.mapped);
    expect(compareWithRecreated(tr.state, fields)).toBeNull();
    expect(boundedRebuildPlan(tr)).not.toBe("full");
  });
});

const FOLD_GUTTER_FIELDS = [
  headingFoldGutterLineClass,
  listFoldGutterLineClass,
  headingRhythmFoldGutterLineClass,
];

describe.each([
  {
    consumer: "fold gutters",
    extensions: FOLD_GUTTER_FIELDS,
    snapshot: (state: EditorState) =>
      FOLD_GUTTER_FIELDS.map((field) => serializeGutter(state.field(field))),
  },
  {
    consumer: "callout concealment",
    extensions: calloutMarkerConcealField,
    snapshot: (state: EditorState) => {
      const { records, markers, zones } = state.field(calloutMarkerConcealField);
      return { records, markers, zones };
    },
  },
])("mapped-frontier line reads — $consumer", ({ extensions, snapshot }) => {
  it.each([
    { edit: "first prose line above the frontier", pastFrontier: false },
    { edit: "final prose line past the frontier", pastFrontier: true },
  ])("bounds the update on the $edit", ({ pastFrontier }) => {
    function inspect(count: number) {
      const fields = new Compartment();
      const run = blankFreeHeadings(count);
      // Give the tail edit a parsed callout to retain before the blank-free run.
      const doc = pastFrontier ? `> [!NOTE]\n> Parsed callout body.\n\n${run}` : run;
      const state = makeState(doc, fields, extensions);
      const frontier = syntaxTree(state).length;
      const lastLine = state.doc.line(state.doc.lines);
      expect(lastLine.from).toBeGreaterThan(frontier);
      expect(state.doc.lineAt(frontier).text).toBe("## h");
      const at = (pastFrontier ? lastLine.from : 0) + 5;

      // Multi-chunk docs are TextNodes, which inherit lineAt from Text. This
      // counts position-based line reads on both doc versions during the update.
      let tr: Transaction;
      let lineReads: number;
      const lineAt = vi.spyOn(Text.prototype, "lineAt");
      try {
        tr = under(FROZEN, () => state.update({ changes: { from: at, insert: "x" } }));
        lineReads = lineAt.mock.calls.length;
      } finally {
        lineAt.mockRestore();
      }

      const f = frontiers(tr);
      expect(f.next).toBe(f.mapped);
      expect(f.next).toBeLessThan(tr.state.doc.length);
      expect(boundedRebuildPlan(tr)).not.toBe("full");
      const oracle = recreateFields(tr.state, fields, extensions);
      expect(syntaxTree(oracle)).toBe(syntaxTree(tr.state));
      expect(snapshot(tr.state)).toEqual(snapshot(oracle));
      return { frontier, lineReads };
    }

    expect(inspect(8000)).toEqual(inspect(4000));
  });
});

// ---------------------------------------------------------------------------------------
// Partial-snapshot admission (PERF-01). On a partial snapshot `boundedRebuildPlan` admits an
// edit only when `frontierIncomplete` passes AND `isLocalEdit` holds — structural characters
// and newlines included. Each row names its frontier case and its verdict up front (no
// branching on what happened), and compares records with a full rebuild over the same
// snapshot BEFORE asserting the verdict, so a span that is too narrow goes red on a RECORD,
// not only on a verdict. The convergence row then publishes the rest of the document after
// every bounded row and compares with a fresh settled state.

const SPILL_TAIL = TAIL.slice(0, 6000);

interface PartialRow {
  readonly name: string;
  readonly doc: string;
  /** The edit, given the state and its published end. */
  readonly edit: (state: EditorState, published: number) => TransactionSpec;
  /** `mapped`: the published end only mapped through the edit (the admission under test
   *  is `isLocalEdit`); `moved`: it did not (`frontierIncomplete` answers first). */
  readonly frontier: "mapped" | "moved";
  readonly verdict: "bounded" | "full";
}

const LIST_DOC = `# heading text\n\n- item one alpha\n  - nested item\n- item two beta\n\npara\n\n${SPILL_TAIL}`;

/** Every block kind a consumer records, between a fence and a second (```js) fence. A
 *  closer cannot carry an info string, so breaking the first opener makes the old closer
 *  open a fence that swallows all of them and closes after `more`: a spill that re-syncs
 *  before the frontier. */
const SPILL_DOC = [
  "intro",
  "",
  "```",
  "code",
  "```",
  "",
  "## heading",
  "",
  "- item",
  "  - nested",
  "",
  "> [!NOTE]",
  "> callout body",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "![alt](https://example.com/a.png)",
  "",
  "```js",
  "more",
  "```",
  "",
  SPILL_TAIL,
].join("\n");

const SECTION =
  "## Section heading\n\n- item one\n  - nested item\n- item two\n\n> [!NOTE]\n> callout body text\n\n" +
  "| a | b |\n| - | - |\n| 1 | 2 |\n\n![alt](https://example.com/a.png)\n\nPlain prose paragraph.\n\n";
/** Blank-separated mixed blocks: the published end falls between two blocks. */
const MIXED_DOC = SECTION.repeat(60);
const PROSE_TAIL_DOC = `# top\n\n${SPILL_TAIL}`;

function looseListDoc(): string {
  let doc = "intro\n\n";
  for (let i = 0; doc.length < 9000; i++) {
    doc += `- item ${i} words here\n\n`;
  }
  return doc;
}

/** A tight list whose items run past the published end: the parser stops inside it. */
function containerDoc(): string {
  let doc = "intro\n\n";
  for (let i = 0; doc.length < 9000; i++) {
    doc += `- item ${i} words here\n  continued line\n`;
  }
  return doc;
}

const at = (doc: string, needle: string, offset = 0) => {
  const i = doc.indexOf(needle);
  if (i < 0) {
    throw new Error(`fixture has no ${JSON.stringify(needle)}`);
  }
  return i + offset;
};

const PARTIAL_ROWS: PartialRow[] = [
  {
    name: "list-body keystroke",
    doc: LIST_DOC,
    edit: () => ({ changes: { from: at(LIST_DOC, "alpha", 2), insert: "x" } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "heading-body keystroke",
    doc: LIST_DOC,
    edit: () => ({ changes: { from: at(LIST_DOC, "text"), insert: "x" } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "fence-opener break that spills over every block kind",
    doc: SPILL_DOC,
    edit: () => ({
      changes: { from: at(SPILL_DOC, "```\ncode"), to: at(SPILL_DOC, "```\ncode", 1) },
    }),
    frontier: "mapped",
    verdict: "full",
  },
  {
    name: "fence-opener break that stays local (```` → ```, still closed by ````)",
    doc: `intro\n\n\`\`\`\`\ncode\n\`\`\`\`\n\npara\n\n${SPILL_TAIL}`,
    edit: (s) => ({
      changes: { from: at(s.doc.toString(), "````"), to: at(s.doc.toString(), "````", 1) },
    }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "list unmark that spills (- a → -a: the item becomes a paragraph)",
    doc: `intro\n\n- a\n- b\n\npara\n\n${SPILL_TAIL}`,
    edit: (s) => ({
      changes: { from: at(s.doc.toString(), "- a", 1), to: at(s.doc.toString(), "- a", 2) },
    }),
    frontier: "mapped",
    verdict: "full",
  },
  {
    name: "list unmark that stays local (a nested - b → -b)",
    doc: `intro\n\n- a\n  - b\n\npara\n\n${SPILL_TAIL}`,
    edit: (s) => ({
      changes: { from: at(s.doc.toString(), "- b", 1), to: at(s.doc.toString(), "- b", 2) },
    }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "`# ` inserted on a lazy list line that spills (the heading ends the list)",
    doc: `intro\n\n- a\nlazy\n\npara\n\n${SPILL_TAIL}`,
    edit: (s) => ({ changes: { from: at(s.doc.toString(), "lazy"), insert: "# " } }),
    frontier: "mapped",
    verdict: "full",
  },
  {
    name: "`# ` inserted into a list body that stays local",
    doc: LIST_DOC,
    edit: () => ({ changes: { from: at(LIST_DOC, "item one"), insert: "# " } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    // The insert touches no byte of the quote, but its tab now ends one column nearer, so
    // `#     h` moves from indented code into a heading inside the item: the quote is the
    // edit's own block, recomputed whole.
    name: "insert before a quote's first-line indent re-shapes it through a tab stop",
    doc: ` > -\titem\n>\n>     # h\n\npara\n\n${SPILL_TAIL}`,
    edit: () => ({ changes: { from: 0, insert: " " } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "edit inside the last published block (no forward witness; the parser stopped inside a container)",
    doc: containerDoc(),
    edit: (_s, published) => ({ changes: { from: published - 3, insert: "x" } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "structural character inserted exactly at the published end: a fence run",
    doc: MIXED_DOC,
    edit: (_s, published) => ({ changes: { from: published, insert: "```" } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "structural character inserted exactly at the published end: #",
    doc: MIXED_DOC,
    edit: (_s, published) => ({ changes: { from: published, insert: "#" } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    name: "structural character inserted exactly at the published end: - on a loose list",
    doc: looseListDoc(),
    edit: (_s, published) => ({ changes: { from: published, insert: "- " } }),
    frontier: "mapped",
    verdict: "bounded",
  },
  {
    // The other order: the insert makes a list line out of the prose after the frontier,
    // the parse runs on, and `frontierIncomplete` answers before `isLocalEdit` is asked.
    name: "structural character inserted exactly at the published end: - on a prose tail",
    doc: PROSE_TAIL_DOC,
    edit: (_s, published) => ({ changes: { from: published, insert: "- " } }),
    frontier: "moved",
    verdict: "full",
  },
  {
    // A container ending exactly at the frontier: the insert advances it instead.
    name: "structural character inserted exactly at the published end: # after a container",
    doc: containerDoc(),
    edit: (_s, published) => ({ changes: { from: published, insert: "#" } }),
    frontier: "moved",
    verdict: "full",
  },
  {
    name: "multi-cursor: two carets in one list's body",
    doc: LIST_DOC,
    edit: (s) =>
      s
        .update({
          selection: EditorSelection.create([
            EditorSelection.cursor(at(LIST_DOC, "alpha")),
            EditorSelection.cursor(at(LIST_DOC, "beta")),
          ]),
        })
        .state.replaceSelection("x"),
    frontier: "mapped",
    verdict: "bounded",
  },
];

const PARTIAL_FIELDS: Extension[] = [...FIELDS, EditorState.allowMultipleSelections.of(true)];

/** Runs a partial row: returns the edited state and its fields' compartment. Asserts the
 *  records first, then the frontier case, then the verdict. */
function runPartialRow(row: PartialRow): { state: EditorState; fields: Compartment } {
  const fields = new Compartment();
  const state = makeState(row.doc, fields, PARTIAL_FIELDS);
  const published = syntaxTree(state).length;
  expect(published, `${row.name}: the snapshot is partial`).toBeLessThan(row.doc.length);
  const tr = under(FROZEN, () => {
    const spec = row.edit(state, published);
    return state.update(spec);
  });
  const f = frontiers(tr);
  const failure = compareWithRecreated(tr.state, fields, PARTIAL_FIELDS);
  expect(failure, `${row.name} frontier ${f.old}/${f.mapped}/${f.next}`).toBeNull();
  if (row.frontier === "mapped") {
    expect(f.next, `${row.name}: frontier case`).toBe(f.mapped);
  } else {
    expect(f.next, `${row.name}: frontier case`).not.toBe(f.mapped);
  }
  const plan = boundedRebuildPlan(tr);
  expect(plan === "full" ? "full" : "bounded", `${row.name}: verdict`).toBe(row.verdict);
  return { state: tr.state, fields };
}

describe("partial-snapshot admission — locality", () => {
  it.each(PARTIAL_ROWS)("$name", (row) => {
    runPartialRow(row);
  });

  it("full-length published tree, parse context not done: a non-local edit stays bounded", () => {
    // A doc ending in an open fence: the published tree reaches EOF while the parse context
    // still waits for a closer. The partial-snapshot test reads the PUBLISHED lengths, so this
    // is a complete snapshot and `isLocalEdit` is not consulted.
    const doc = `# h\n\n- a\n- b\n\npara\n\n\`\`\`js\n${"const a = 1; // body line\n".repeat(200)}`;
    const fields = new Compartment();
    const state = makeState(doc, fields);
    expect(syntaxTreeAvailable(state, doc.length)).toBe(false);
    expect(syntaxTree(state).length).toBe(doc.length);
    const tr = under(FROZEN, () =>
      state.update({ changes: { from: at(doc, "- a", 1), to: at(doc, "- a", 2) } })
    );
    expect(compareWithRecreated(tr.state, fields)).toBeNull();
    expect(isLocalEdit(tr)).toBe(false); // the type flip is not local …
    expect(boundedRebuildPlan(tr)).not.toBe("full"); // … and still bounded: the snapshot is complete
  });

  it("converges after a later publication for every bounded row", () => {
    let compared = 0;
    for (const row of PARTIAL_ROWS.filter((r) => r.verdict === "bounded")) {
      const { state: edited, fields } = runPartialRow(row);
      expect(syntaxTree(edited).length, `${row.name}: edited state is partial`).toBeLessThan(
        edited.doc.length
      );
      // settledState publishes the rest of the doc (a tree-identity change, no doc change)
      // and asserts the published snapshot reaches EOF.
      const settled = withParseClock(FROZEN, () => settledState(edited));
      const fresh = withParseClock(FROZEN, () =>
        settledState(
          EditorState.create({
            doc: settled.doc,
            selection: settled.selection,
            extensions: [quollMarkdownLanguage(), fields.of(PARTIAL_FIELDS)],
          })
        )
      );
      expect(
        diff(boundedFieldSnapshot(settled), boundedFieldSnapshot(fresh), settled),
        row.name
      ).toBeNull();
      compared++;
    }
    expect(compared).toBe(PARTIAL_ROWS.filter((r) => r.verdict === "bounded").length);
  });
});

// ---------------------------------------------------------------------------------------
// Random chains.

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
];

const UNITS: string[] = [
  "Plain prose paragraph with a few words in it.\n\nAnother paragraph of prose follows here.",
  "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |",
  "![alt text](https://example.com/a.png)",
  ["```js", ...Array.from({ length: 14 }, (_, i) => `const v${i} = ${i};`), "```"].join("\n"),
  "## Section heading\n\nSetext title\n============",
  "- item one\n  - nested item\n- item two",
  "> [!NOTE]\n> callout body text",
];

/** ≈ `size` characters of rotating units; `rotate` shifts the unit order per chain. Every
 *  chain starts with the fence unit inside the first 3 KB, so an expanded fence can sit
 *  inside the init snapshot and cross a regression. */
function chainDoc(size: number, rotate: number): string {
  const order = UNITS.map((_, i) => UNITS[(i + rotate) % UNITS.length] as string);
  const parts = [UNITS[3] as string];
  let len = parts[0].length;
  for (let i = 0; len < size; i++) {
    const u = order[i % order.length] as string;
    parts.push(u);
    len += u.length + 2;
  }
  return parts.join("\n\n");
}

const CHAINS = 40;
const STEPS = 25;
const DOC_SIZE = 400_000;

describe("mapped-frontier admission — differential chains", () => {
  it("restores the same expanded fence after it leaves and re-enters the published tree", () => {
    const fields = new Compartment();
    const prefix = padding(1800);
    const key = prefix.length;
    const state = makeState(`${prefix}${FENCE}\n\n${padding(6000)}`, fields);
    const initialEnd = syntaxTree(state).length;
    expect(initialEnd).toBeGreaterThan(key + FENCE.length);
    expect(initialEnd).toBeLessThan(state.doc.length);
    expect(state.field(fencedCodeCollapseField).blocks).toMatchObject([{ key, expanded: false }]);
    expect(compareWithRecreated(state, fields)).toBeNull();

    const expandedState = under(FROZEN, () =>
      state.update({
        selection: { anchor: 1 },
        effects: setFencedCollapseEffect.of({ key, expanded: true }),
      })
    ).state;
    expect(expandedState.field(fencedCodeCollapseField).blocks).toMatchObject([
      { key, expanded: true },
    ]);
    expect(compareWithRecreated(expandedState, fields)).toBeNull();

    const regressed = under({ kind: "fuel", calls: 1 }, () =>
      expandedState.update({ changes: { from: 5, insert: "x" } })
    );
    const hiddenKey = regressed.changes.mapPos(key, 1);
    expect(hiddenKey).toBe(key + 1);
    expect(syntaxTree(regressed.state).length).toBeLessThan(hiddenKey);
    for (const field of [fencedCodeCollapseField, fencedCodeCollapseFieldFullRecompute]) {
      const { blocks, expanded } = regressed.state.field(field);
      expect(blocks).toEqual([]);
      expect([...expanded]).toEqual([hiddenKey]);
    }
    expect(compareWithRecreated(regressed.state, fields)).toBeNull();

    const readvanced = under(FROZEN, () =>
      regressed.state.update({ changes: { from: 5, insert: "x" } })
    );
    const restoredKey = readvanced.changes.mapPos(hiddenKey, 1);
    expect(restoredKey).toBe(hiddenKey + 1);
    expect(syntaxTree(readvanced.state).length).toBeGreaterThan(restoredKey + FENCE.length);
    for (const field of [fencedCodeCollapseField, fencedCodeCollapseFieldFullRecompute]) {
      const { blocks, expanded } = readvanced.state.field(field);
      expect(blocks).toMatchObject([{ key: restoredKey, expanded: true }]);
      expect([...expanded]).toEqual([restoredKey]);
    }
    expect(compareWithRecreated(readvanced.state, fields)).toBeNull();
  });

  it("bounded fields equal a full rebuild over the same partial snapshot, and converge once EOF is published", () => {
    const rng = mulberry32(0x0f40_7731);
    const pick = (n: number) => Math.floor(rng() * n);
    const counts = {
      boundedOnPartial: 0,
      regressions: 0,
      advances: 0,
      pastFrontierEdits: 0,
      ensureSteps: 0,
      expansionSteps: 0,
      settledCompared: 0,
    };
    const failures: string[] = [];

    for (let chain = 0; chain < CHAINS && failures.length === 0; chain++) {
      const fields = new Compartment();
      let state = makeState(chainDoc(DOC_SIZE, chain), fields);

      for (let step = 0; step < STEPS && failures.length === 0; step++) {
        const frontier = syntaxTree(state).length;
        const len = state.doc.length;
        let tr: Transaction;
        let label: string;

        const fenced = state.field(fencedCodeCollapseField);
        if (rng() < 0.1 && fenced.blocks.length > 0) {
          // Expansion step: toggle the fence nearest the frontier, caret moved away.
          const b = fenced.blocks.reduce((best, x) =>
            Math.abs(x.blockTo - frontier) < Math.abs(best.blockTo - frontier) ? x : best
          );
          const caret = b.blockFrom > 0 ? 0 : Math.min(len, b.blockTo + 1);
          tr = under(FROZEN, () =>
            state.update({
              selection: { anchor: caret },
              effects: setFencedCollapseEffect.of({ key: b.key, expanded: !b.expanded }),
            })
          );
          label = `expand ${b.key}=${!b.expanded}`;
          counts.expansionSteps++;
        } else {
          const past = rng() < 0.3 && frontier < len;
          const pos = past ? frontier + 1 + pick(len - frontier) : pick(frontier + 1);
          if (past) {
            counts.pastFrontierEdits++;
          }
          const roll = rng();
          const ch = ALPHABET[pick(ALPHABET.length)] as string;
          const to = Math.min(len, pos + 1);
          const changes =
            roll < 0.55
              ? { from: pos, insert: ch }
              : roll < 0.8
                ? { from: pos, to, insert: "" }
                : { from: pos, to, insert: ch };
          if (changes.insert === "" && to === pos) {
            continue;
          }
          const mode = rng();
          let clock: ParseClock = FROZEN;
          if (mode < 0.15) {
            // Context-only advance, then the edit. The previous step was already compared,
            // so advancing this state's context cannot taint an oracle.
            const reach = Math.min(len, frontier + pick(40_000));
            withParseClock(FROZEN, () => ensureSyntaxTree(state, reach, 1e4));
            counts.ensureSteps++;
          } else if (mode < 0.5) {
            clock = { kind: "fuel", calls: pick(9) };
          }
          tr = under(clock, () => state.update({ changes }));
          label = `edit ${JSON.stringify(changes)} clock=${clock.kind === "fuel" ? clock.calls : clock.kind}`;
        }

        const f = frontiers(tr);
        let verdictFull: boolean | null = null;
        if (tr.docChanged) {
          verdictFull = boundedRebuildPlan(tr) === "full";
          if (f.old < tr.startState.doc.length && !verdictFull) {
            counts.boundedOnPartial++;
          }
          if (f.next < f.mapped) {
            counts.regressions++;
          } else if (f.next > f.mapped) {
            counts.advances++;
          }
        }

        const failure = compareWithRecreated(tr.state, fields);
        if (failure !== null) {
          failures.push(
            `chain ${chain} step ${step} ${label} frontier ${f.old}/${f.mapped}/${f.next} full=${verdictFull}\n` +
              `${excerpt(tr.state.doc.toString(), f.next)}\n${failure}`
          );
        }
        state = tr.state;
      }
      if (failures.length > 0) {
        break;
      }

      // Convergence: publish the complete tree (tree-identity arm), compare with a settled
      // fresh state, then keep editing on the complete snapshot.
      const extensions = [quollMarkdownLanguage(), fields.of(FIELDS)];
      state = withParseClock(FROZEN, () => settledState(state));
      for (let extra = 0; extra <= 5 && failures.length === 0; extra++) {
        if (extra > 0) {
          const at = pick(state.doc.length + 1);
          state = under(FROZEN, () => state.update({ changes: { from: at, insert: "x" } })).state;
        }
        const settled = state;
        const fresh = withParseClock(FROZEN, () =>
          settledState(
            EditorState.create({ doc: settled.doc, selection: settled.selection, extensions })
          )
        );
        const failure = diff(boundedFieldSnapshot(settled), boundedFieldSnapshot(fresh), settled);
        counts.settledCompared++;
        if (failure !== null) {
          failures.push(`chain ${chain} settled extra ${extra}\n${failure}`);
        }
      }
    }

    expect(failures).toEqual([]);
    // First green run (fixed seed and controlled clock): 1,000 chain comparisons,
    // 150 bounded on partial, 464 regressions, 203 advances, 270 past-frontier edits,
    // 152 ensure steps, 87 expansion steps, and 240 settled comparisons.
    // Floors retain at least 30% coverage.
    expect(counts.boundedOnPartial).toBeGreaterThan(44);
    expect(counts.regressions).toBeGreaterThan(139);
    expect(counts.advances).toBeGreaterThan(60);
    expect(counts.pastFrontierEdits).toBeGreaterThan(80);
    expect(counts.ensureSteps).toBeGreaterThan(45);
    expect(counts.expansionSteps).toBeGreaterThan(26);
    expect(counts.settledCompared).toBe(CHAINS * 6);
  }, 300_000);
});

// Multi-range edits on a MAPPED PARTIAL snapshot: per-field work must stay O(N + published
// run), with no per-caret rescans of the published prefix or of the earlier changes.
describe("partial-snapshot admission — multi-range cost", () => {
  /** Line-start offsets of every `## h` heading in `doc`. */
  const headingLines = (doc: string): number[] => {
    const out: number[] = [];
    for (let i = doc.indexOf("## h\n"); i >= 0; i = doc.indexOf("## h\n", i + 1)) {
      out.push(i);
    }
    return out;
  };

  it("N carets past a frontier inside a blank-free run walk the published run once per field", () => {
    const stepsFor = (n: number): number => {
      const fields = new Compartment();
      const state = makeState(blankFreeHeadings(4000), fields);
      const doc = state.doc.toString();
      const frontier = syntaxTree(state).length;
      const beyond = headingLines(doc).filter((p) => p > frontier + 50);
      const changes: ChangeSpec[] = beyond
        .slice(0, n * 3)
        .filter((_, i) => i % 3 === 0)
        .map((p) => ({ from: p + 4, insert: "x" }));
      expect(changes).toHaveLength(n);
      const before = __blankRunSteps;
      const tr = under(FROZEN, () => state.update({ changes }));
      const steps = __blankRunSteps - before;
      const f = frontiers(tr);
      expect(state.doc.lineAt(f.old).text).toBe("## h"); // the frontier is inside the run
      expect(f.next).toBe(f.mapped);
      expect(boundedRebuildPlan(tr)).not.toBe("full");
      expect(compareWithRecreated(tr.state, fields)).toBeNull();
      return steps;
    };
    const small = stepsFor(20);
    const large = stepsFor(200);
    expect(small).toBeGreaterThan(0); // the fields did walk the published run
    expect(large).toBe(small);
  });

  it("N edited published headings before the frontier: boundary mapping stays linear", () => {
    // Weighted mapping work: every ChangeDesc.mapPos call costs the number of changed
    // ranges ending before its position (what CodeMirror scans from 0 on each call).
    const workFor = (n: number): number => {
      const doc = blankFreeHeadings(4000);
      const bare = withParseClock(FROZEN, () =>
        EditorState.create({ doc, extensions: [quollMarkdownLanguage()] })
      );
      const frontier = syntaxTree(bare).length;
      const changes: ChangeSpec[] = headingLines(doc)
        .filter((p) => p + 5 < frontier)
        .slice(0, n)
        .map((p) => ({ from: p + 4, insert: "x" }));
      expect(changes).toHaveLength(n);
      const tr = under(FROZEN, () => bare.update({ changes }));
      expect(frontiers(tr).next).toBe(frontiers(tr).mapped);
      const original = ChangeDesc.prototype.mapPos;
      let work = 0;
      const spy = vi.spyOn(ChangeDesc.prototype, "mapPos").mockImplementation(function (
        this: ChangeDesc,
        ...args: Parameters<ChangeDesc["mapPos"]>
      ) {
        const [pos] = args;
        this.iterChangedRanges((fromA, toA) => {
          if (toA < pos || (toA === pos && fromA < pos)) {
            work++;
          }
        }, true);
        return original.apply(this, args) as number;
      });
      let local: boolean;
      try {
        local = isLocalEdit(tr);
        const firstWork = work;
        // Memoised per transaction: the six consumers share one verdict.
        expect(isLocalEdit(tr)).toBe(local);
        expect(work).toBe(firstWork);
        // The spy is live: a mapPos past every change weighs all n sections.
        tr.changes.mapPos(tr.changes.length);
        expect(work - firstWork).toBe(n);
        work = firstWork;
      } finally {
        spy.mockRestore();
      }
      expect(local).toBe(true);
      // Record equality on the same edit with the fields mounted.
      const fields = new Compartment();
      const state = makeState(doc, fields);
      const withFields = under(FROZEN, () => state.update({ changes }));
      expect(boundedRebuildPlan(withFields)).not.toBe("full");
      expect(compareWithRecreated(withFields.state, fields)).toBeNull();
      return work;
    };
    // Linear: at most a constant number of section visits per caret (per-block mapPos cost
    // 40,800 at n = 200 before the ordered pass). Since the witness mapper (cycle 4) maps
    // outside the changes by offset, the work may be 0.
    expect(workFor(20)).toBeLessThanOrEqual(20 * 20);
    expect(workFor(200)).toBeLessThanOrEqual(20 * 200);
  });
});
