// @vitest-environment happy-dom
//
// `boundedRebuildPlan` is the admission test every changed-range-bounded StateField applies
// before it may reuse records. It answers "full", or "bounded, plus this reparsed top-level
// block span" (reparsed-span.ts). Its order is fixed: the frontier term (`frontierIncomplete`)
// first, then — on a PARTIAL snapshot only — the locality test (`isLocalEdit`), then the
// span. The rows below pin each term directly, because an existing suite can stay green
// while a term is dropped: no ordinary case discriminates on one term alone.
//
// The frontier term itself has two halves (`frontierIncomplete`): the legacy G2 test (is the
// post-edit parse — or the snapshot the records were built over — incomplete?) and, only when
// that says yes, the mapped-frontier comparison (did the published frontier move other than
// by mapping through the edit?). Bounded is admitted when the legacy test passes OR the
// frontier only mapped forward.
//
//   row | structural | legacy frontier complete | mapped frontier equal | expected
//   ----+------------+--------------------------+-----------------------+---------
//    1  | true       | true                     | —                     | bounded, span covers the re-shaped block
//    2a | false      | false                    | yes                   | bounded <- a partial snapshot that only mapped forward
//    2b | false      | false                    | no (regressed)        | full    <- a starved parse published less
//    2c | false      | false                    | no (advanced)         | full    <- the parse reached blocks the records never saw
//    2d | false      | false                    | yes (0 / 0 / 0)       | bounded <- a parser that never finishes and never moves
//    3  | false      | true                     | —                     | bounded <- the hot path, span = own paragraph
//    4  | false      | true (EOF append ×3)     | no (new > mapped)     | bounded <- the legacy half alone admits it
//
// Row 1 is where PERF-01 changed the verdict: it used to be "full" (the line-regex SHAPE
// term). Now the tree says which blocks re-parsed, and the field re-walks exactly those.
//
// Row 4 pins the rejected "comparison alone" form: a complete document's mapped frontier
// stops short of an EOF append (old 11 / mapped 11 / new 12), so dropping the legacy half
// would send every keystroke at the end of a small document to a full rebuild.
//
// ⚠️ Rows 1 and 3 need a COMPLETE frontier, and they read it AFTER an edit — CodeMirror
// gives that reparse a 20ms wall-clock budget, so under CPU starvation the window can
// elapse while this process is descheduled and the frontier comes back incomplete. A bare
// `expect(syntaxTreeAvailable(...)).toBe(true)` would then red on a fact about the machine,
// which is why `test/build/no-bare-unstarved-gate.test.ts` forbids that shape outright.
// Both rows go through `withUnstarvedFrontierState`, which abandons and retries a starved
// attempt and THROWS if every attempt is starved — so this can neither flake nor pass
// having observed nothing. Each row builds its Transaction FIRST and hands `tr.state` — the
// very state `boundedRebuildPlan` reads its frontier term off — to the gate. A
// second `EditorState.create(…)` would carry its own ParseContext and its own 20ms budget,
// so gating one state would say nothing about the other.
//
// Rows 2a–2c need a PARTIAL frontier at a chosen place, so they run on a controlled clock
// (`withParseClock`, ./helpers/parse-clock.ts) instead: frozen = every parse reaches the stop
// CodeMirror asks for, fuel = the budget expires after a fixed amount of work. Neither reads
// the wall clock, so these rows cannot flake under load. Row 2d keeps the real clock because
// its never-finishing fixture relies on the budget expiring; its tree is length 0 on both
// sides under any load. Their `syntaxTreeAvailable(...).toBe(false)` gates are the shape the
// guard explicitly does not flag — starvation can only make a frontier less complete.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { EditorState, type Extension, type Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { FROZEN, type ParseClock, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";
import { neverFinishingLanguage } from "./helpers/stub-parsers.js";
import { withUnstarvedFrontierState } from "./helpers/unstarved-frontier.js";

const DOC = "prose paragraph here\n\nmore text\n";
const exts = (): Extension[] => [markdown({ base: markdownLanguage })];

/** ≈115 KB of plain prose: the init parse stops near 3 000, so the snapshot is partial. */
const LONG_DOC = Array.from(
  { length: 3000 },
  (_, i) => `Paragraph ${i} of plain prose text here.\n`
).join("\n");

/** Applies a one-letter inert edit at `from` and evaluates the post-edit state under `clock`
 *  (`tr.state` is lazy, so it must be read inside the clock). */
function editUnder(clock: ParseClock, state: EditorState, from = 5): Transaction {
  return withParseClock(clock, () => {
    const tr = state.update({ changes: { from, insert: "x" } });
    void tr.state;
    return tr;
  });
}

function frontiers(tr: Transaction) {
  const old = syntaxTree(tr.startState).length;
  return { old, mapped: tr.changes.mapPos(old), next: syntaxTree(tr.state).length };
}

/** The plan's span, asserting the verdict is bounded. */
function spanOf(tr: Transaction): { from: number; to: number } {
  const plan = boundedRebuildPlan(tr);
  if (plan === "full") {
    throw new Error("expected a bounded plan, got full");
  }
  return plan.reparsed;
}

/** The first top-level node named `name` in the post-edit tree. */
function topLevel(tr: Transaction, name: string): { from: number; to: number } {
  const c = syntaxTree(tr.state).cursor();
  if (c.firstChild()) {
    do {
      if (c.name === name) {
        return { from: c.from, to: c.to };
      }
    } while (c.nextSibling());
  }
  throw new Error(`no top-level ${name}`);
}

const longState = () =>
  withParseClock(FROZEN, () => EditorState.create({ doc: LONG_DOC, extensions: exts() }));

describe("boundedRebuildPlan", () => {
  it("row 1 — structural edit, complete frontier => bounded, the span covers the re-shaped block", () => {
    withUnstarvedFrontierState({
      what: "the admission verdict on a structural edit",
      observe: (requireUnstarvedFrontier) => {
        // Build the transaction fresh inside the callback (the helper re-runs this from the
        // top on every retry), then gate the state it carries — the one the verdict below is
        // read off.
        const tr = settledState(EditorState.create({ doc: DOC, extensions: exts() })).update({
          changes: { from: 0, insert: "```" },
        });
        requireUnstarvedFrontier(tr.state);
        // The opener swallows the rest of the doc: one FencedCode from 0 to EOF.
        const fence = topLevel(tr, "FencedCode");
        const span = spanOf(tr);
        expect(span.from).toBeLessThanOrEqual(fence.from);
        expect(span.to).toBeGreaterThanOrEqual(fence.to);
        return tr.state;
      },
    });
  });

  it("row 2a — inert edit, partial snapshot, frontier only mapped forward => bounded", () => {
    const tr = editUnder(FROZEN, longState());
    const { old, mapped, next } = frontiers(tr);
    expect(old).toBeLessThan(tr.startState.doc.length); // the records were built over a partial snapshot
    expect(syntaxTreeAvailable(tr.state, tr.state.doc.length)).toBe(false); // legacy G2 says "incomplete"
    expect(next).toBe(mapped);
    expect(old).toBeGreaterThan(0);
    expect(boundedRebuildPlan(tr)).not.toBe("full");
  });

  it("row 2b — inert edit, the published frontier regressed => full", () => {
    const tr = editUnder({ kind: "fuel", calls: 1 }, longState());
    const { mapped, next } = frontiers(tr);
    expect(next).toBeLessThan(mapped);
    expect(boundedRebuildPlan(tr)).toBe("full");
  });

  it("row 2c — inert edit, the published frontier advanced => full", () => {
    const regressed = editUnder({ kind: "fuel", calls: 1 }, longState()).state;
    const tr = editUnder(FROZEN, regressed);
    const { old, mapped, next } = frontiers(tr);
    expect(old).toBeLessThan(tr.startState.doc.length);
    expect(next).toBeGreaterThan(mapped);
    expect(boundedRebuildPlan(tr)).toBe("full");
  });

  it("row 2d — a parser that never finishes stays bounded while its frontier does not move", () => {
    // Before the mapped-frontier half this row read `true` (G2 alone). The stub's tree is
    // length 0 on both sides — 0 maps to 0 — so the frontier "only mapped forward" and the
    // records built over it (none) cannot be stale outside the window.
    const state = EditorState.create({ doc: DOC, extensions: [neverFinishingLanguage()] });
    const tr = state.update({ changes: { from: 10, insert: "x" } });
    expect(syntaxTreeAvailable(tr.state, tr.state.doc.length)).toBe(false);
    expect(syntaxTree(tr.startState).length).toBe(0);
    expect(syntaxTree(tr.state).length).toBe(0);
    // No blocks on either side: the edit is local, and the span is its own line.
    expect(spanOf(tr)).toEqual({ from: 0, to: DOC.indexOf("\n") + 1 });
  });

  it("row 3 — inert edit, complete frontier => bounded, span = own paragraph (the hot path)", () => {
    withUnstarvedFrontierState({
      what: "the admission verdict on a structurally inert edit",
      observe: (requireUnstarvedFrontier) => {
        const tr = settledState(EditorState.create({ doc: DOC, extensions: exts() })).update({
          changes: { from: 10, insert: "x" },
        });
        requireUnstarvedFrontier(tr.state);
        expect(spanOf(tr)).toEqual(topLevel(tr, "Paragraph"));
        return tr.state;
      },
    });
  });

  it("row 4 — complete document, typing at EOF stays bounded (the legacy half alone admits it)", () => {
    withUnstarvedFrontierState({
      what: "the admission verdict on EOF appends to a complete document",
      observe: (requireUnstarvedFrontier) => {
        // No trailing newline: the append extends the last paragraph rather than starting one.
        const doc = DOC.trimEnd();
        let state = settledState(EditorState.create({ doc, extensions: exts() }));
        for (let i = 0; i < 3; i++) {
          const tr = state.update({ changes: { from: state.doc.length, insert: "x" } });
          requireUnstarvedFrontier(tr.state);
          expect(boundedRebuildPlan(tr)).not.toBe("full");
          state = tr.state;
        }
        return state;
      },
    });
  });
});

// Table edits at the shared admission test. Before PERF-01 a TABLE-DELIM line-regex arm sent
// a delimiter-row edit or a header cell-count change to full, and kept in-cell typing
// bounded. Now every one of them is bounded, and the reparsed span is what keeps the
// re-shaped block in the window: these pin that the span covers it.
const TABLE_DOC = "| alpha | beta |\n|-------|------|\n| one   | two  |\n";

describe("table edits", () => {
  function spanCovers(doc: string, from: number, to: number, insert: string, node: string) {
    withUnstarvedFrontierState({
      what: "the table-edit admission span",
      observe: (requireUnstarvedFrontier) => {
        const tr = settledState(EditorState.create({ doc, extensions: exts() })).update({
          changes: { from, to, insert },
        });
        requireUnstarvedFrontier(tr.state);
        const block = topLevel(tr, node);
        const span = spanOf(tr);
        expect(span.from).toBeLessThanOrEqual(block.from);
        expect(span.to).toBeGreaterThanOrEqual(block.to);
        return tr.state;
      },
    });
  }

  it("keeps an in-cell keystroke bounded; the span is the table", () => {
    const at = TABLE_DOC.indexOf("alpha") + 5;
    spanCovers(TABLE_DOC, at, at, "X", "Table");
  });

  it("a delimiter row break re-shapes the table into a paragraph inside the span", () => {
    const at = TABLE_DOC.indexOf("-------") + 2;
    spanCovers(TABLE_DOC, at, at + 1, "x", "Paragraph");
  });

  it("a header losing a cell re-shapes the table inside the span", () => {
    const at = TABLE_DOC.indexOf("| beta");
    spanCovers(TABLE_DOC, at, at + 1, " ", "Paragraph");
  });

  it("an escaped pipe re-shapes the table inside the span", () => {
    const at = TABLE_DOC.indexOf("| beta");
    spanCovers(TABLE_DOC, at, at, "\\", "Paragraph");
  });

  it("a whitespace-led delimiter flip re-shapes the table inside the span", () => {
    // ` :---|` → ` |:---|`: both sides are delimiter-shaped; the table re-parses.
    const doc = "- item\npara\nhead|\n :---|\n\n  cont\n";
    const at = doc.indexOf(" :---|") + 1;
    spanCovers(doc, at, at, "|", "Table");
  });
});

// PERF-01: a keystroke inside a list item or an ATX heading line used to trip SHAPE (its
// line starts with a marker) and full-rebuild every bounded field. With the reparsed span it
// stays bounded; the span covers the re-parsed top-level block.
describe("marker-line body keystrokes stay bounded", () => {
  const MARKED = "# Title here\n\npara\n\n- one item\n- two item\n\ntail\n";

  function keystroke(doc: string, at: number): Transaction {
    return withParseClock(FROZEN, () => {
      const state = settledState(
        EditorState.create({ doc, extensions: [quollMarkdownLanguage()] })
      );
      const tr = state.update({ changes: { from: at, insert: "x" } });
      expect(syntaxTree(tr.state).length).toBe(tr.state.doc.length);
      return tr;
    });
  }

  it("list-body keystroke stays bounded", () => {
    const tr = keystroke(MARKED, MARKED.indexOf("two") + 1);
    expect(boundedRebuildPlan(tr)).not.toBe("full");
  });

  it("ATX heading-body keystroke stays bounded", () => {
    const tr = keystroke(MARKED, MARKED.indexOf("Title") + 2);
    expect(boundedRebuildPlan(tr)).not.toBe("full");
  });
  it("a lazy-line keystroke in a blockquote descends: reparsed is that paragraph", () => {
    const doc = "intro\n\n> a 0\nlazy 0\n>\n> a 1\nlazy 1\n>\n> a 2\nlazy 2\n\ntail\n";
    const tr = keystroke(doc, doc.indexOf("lazy 1") + 2);
    const head = tr.state.doc.toString().indexOf("> a 1");
    const lazyEnd = tr.state.doc.lineAt(doc.indexOf("lazy 1") + 2).to;
    expect(boundedRebuildPlan(tr)).toEqual({
      reparsed: { from: head, to: lazyEnd },
      descended: true,
    });
  });
});
