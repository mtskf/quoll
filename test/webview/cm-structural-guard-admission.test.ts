// @vitest-environment happy-dom
//
// `requiresFullBoundedRebuild` is the admission test every changed-range-bounded StateField
// applies before it may reuse records. It ORs two terms that answer DIFFERENT questions —
// "could this edit re-shape a block boundary outside the recomputed window?" and "is the
// post-edit parse frontier complete?" — and neither implies the other. Two fields shipped
// with only the second, which is the bug this file's PR fixes; the point of pinning the
// helper directly is that an existing suite can stay green while a term is dropped, because
// no ordinary case discriminates on one term alone.
//
// The frontier term itself has two halves (`frontierIncomplete`): the legacy G2 test (is the
// post-edit parse — or the snapshot the records were built over — incomplete?) and, only when
// that says yes, the mapped-frontier comparison (did the published frontier move other than
// by mapping through the edit?). Bounded is admitted when the legacy test passes OR the
// frontier only mapped forward.
//
//   row | structural | legacy frontier complete | mapped frontier equal | expected
//   ----+------------+--------------------------+-----------------------+---------
//    1  | true       | true                     | —                     | true   <- the term the block-widget fields lacked
//    2a | false      | false                    | yes                   | false  <- a partial snapshot that only mapped forward
//    2b | false      | false                    | no (regressed)        | true   <- a starved parse published less
//    2c | false      | false                    | no (advanced)         | true   <- the parse reached blocks the records never saw
//    2d | false      | false                    | yes (0 / 0 / 0)       | false  <- a parser that never finishes and never moves
//    3  | false      | true                     | —                     | false  <- the bounded hot path
//    4  | false      | true (EOF append ×3)     | no (new > mapped)     | false  <- the legacy half alone admits it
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
// very state `requiresFullBoundedRebuild` reads its frontier term off — to the gate. A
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
import {
  requiresFullBoundedRebuild,
  touchesStructuralReparse,
} from "../../src/webview/cm/structural-guard.js";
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

const longState = () =>
  withParseClock(FROZEN, () => EditorState.create({ doc: LONG_DOC, extensions: exts() }));

describe("requiresFullBoundedRebuild", () => {
  it("row 1 — structural edit, complete frontier => true (the term block-widget fields lacked)", () => {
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
        expect(touchesStructuralReparse(tr)).toBe(true);
        expect(requiresFullBoundedRebuild(tr)).toBe(true);
        return tr.state;
      },
    });
  });

  it("row 2a — inert edit, partial snapshot, frontier only mapped forward => false (bounded)", () => {
    const tr = editUnder(FROZEN, longState());
    const { old, mapped, next } = frontiers(tr);
    expect(old).toBeLessThan(tr.startState.doc.length); // the records were built over a partial snapshot
    expect(syntaxTreeAvailable(tr.state, tr.state.doc.length)).toBe(false); // legacy G2 says "incomplete"
    expect(next).toBe(mapped);
    expect(old).toBeGreaterThan(0);
    expect(touchesStructuralReparse(tr)).toBe(false);
    expect(requiresFullBoundedRebuild(tr)).toBe(false);
  });

  it("row 2b — inert edit, the published frontier regressed => true", () => {
    const tr = editUnder({ kind: "fuel", calls: 1 }, longState());
    const { mapped, next } = frontiers(tr);
    expect(next).toBeLessThan(mapped);
    expect(touchesStructuralReparse(tr)).toBe(false);
    expect(requiresFullBoundedRebuild(tr)).toBe(true);
  });

  it("row 2c — inert edit, the published frontier advanced => true", () => {
    const regressed = editUnder({ kind: "fuel", calls: 1 }, longState()).state;
    const tr = editUnder(FROZEN, regressed);
    const { old, mapped, next } = frontiers(tr);
    expect(old).toBeLessThan(tr.startState.doc.length);
    expect(next).toBeGreaterThan(mapped);
    expect(touchesStructuralReparse(tr)).toBe(false);
    expect(requiresFullBoundedRebuild(tr)).toBe(true);
  });

  it("row 2d — a parser that never finishes stays bounded while its frontier does not move", () => {
    // Before the mapped-frontier half this row read `true` (G2 alone). The stub's tree is
    // length 0 on both sides — 0 maps to 0 — so the frontier "only mapped forward" and the
    // records built over it (none) cannot be stale outside the window.
    const state = EditorState.create({ doc: DOC, extensions: [neverFinishingLanguage()] });
    const tr = state.update({ changes: { from: 10, insert: "x" } });
    expect(touchesStructuralReparse(tr)).toBe(false);
    expect(syntaxTreeAvailable(tr.state, tr.state.doc.length)).toBe(false);
    expect(syntaxTree(tr.startState).length).toBe(0);
    expect(syntaxTree(tr.state).length).toBe(0);
    expect(requiresFullBoundedRebuild(tr)).toBe(false);
  });

  it("row 3 — inert edit, complete frontier => false (the bounded hot path)", () => {
    withUnstarvedFrontierState({
      what: "the admission verdict on a structurally inert edit",
      observe: (requireUnstarvedFrontier) => {
        const tr = settledState(EditorState.create({ doc: DOC, extensions: exts() })).update({
          changes: { from: 10, insert: "x" },
        });
        requireUnstarvedFrontier(tr.state);
        expect(touchesStructuralReparse(tr)).toBe(false);
        expect(requiresFullBoundedRebuild(tr)).toBe(false);
        return tr.state;
      },
    });
  });

  it("row 4 — complete document, typing at EOF stays bounded (the legacy half alone admits it)", () => {
    withUnstarvedFrontierState({
      what: "the admission verdict on EOF appends to a complete document",
      observe: (requireUnstarvedFrontier) => {
        // No trailing newline: appending to a blank last line would be a BLANK-flip, which the
        // structural half rightly sends to full.
        const doc = DOC.trimEnd();
        let state = settledState(EditorState.create({ doc, extensions: exts() }));
        for (let i = 0; i < 3; i++) {
          const tr = state.update({ changes: { from: state.doc.length, insert: "x" } });
          requireUnstarvedFrontier(tr.state);
          expect(touchesStructuralReparse(tr)).toBe(false);
          expect(requiresFullBoundedRebuild(tr)).toBe(false);
          state = tr.state;
        }
        return state;
      },
    });
  });
});

// The TABLE-DELIM arm's verdicts at the shared admission test. The exhaustive oracle proves
// the arm is SOUND; these pin that it is also NARROW — every proof above stays green if the
// arm is widened back to "any pipe", and PERF.md's two rows are claims about this boundary.
const TABLE_DOC = "| alpha | beta |\n|-------|------|\n| one   | two  |\n";

describe("TABLE-DELIM arm", () => {
  function verdictOf(doc: string, from: number, to: number, insert: string, expected: boolean) {
    withUnstarvedFrontierState({
      what: "the TABLE-DELIM admission verdict",
      observe: (requireUnstarvedFrontier) => {
        const tr = settledState(EditorState.create({ doc, extensions: exts() })).update({
          changes: { from, to, insert },
        });
        requireUnstarvedFrontier(tr.state);
        expect(touchesStructuralReparse(tr)).toBe(expected);
        return tr.state;
      },
    });
  }

  it("keeps an in-cell keystroke on the bounded path", () => {
    const at = TABLE_DOC.indexOf("alpha") + 5;
    verdictOf(TABLE_DOC, at, at, "X", false);
  });

  it("full-rebuilds when a delimiter row breaks", () => {
    const at = TABLE_DOC.indexOf("-------") + 2;
    verdictOf(TABLE_DOC, at, at + 1, "x", true);
  });

  it("full-rebuilds when the header loses a cell", () => {
    const at = TABLE_DOC.indexOf("| beta");
    verdictOf(TABLE_DOC, at, at + 1, " ", true);
  });

  it("full-rebuilds when a pipe is escaped", () => {
    const at = TABLE_DOC.indexOf("| beta");
    verdictOf(TABLE_DOC, at, at, "\\", true);
  });

  it("full-rebuilds on a whitespace-led delimiter flip", () => {
    // ` :---|` → ` |:---|` — both sides are delimiter-SHAPED, so the presence retreat fires.
    // ⚠️ NOT "raw-only": the stripped reading of ` :---|` is `:---|`, which also matches. It
    // was a raw-only flip under the pre-retreat four-fact delta, and the label outlived it.
    // What the case still pins is the CONSEQUENCE of missing it: the whole enclosing list's
    // extent moves across a blank line, far outside any changed-range window.
    const doc = "- item\npara\nhead|\n :---|\n\n  cont\n";
    const at = doc.indexOf(" :---|") + 1;
    verdictOf(doc, at, at, "|", true);
  });
});
