// Pure view-state codec: capture → wire, wire → validated restore plan. The plan
// is applied by cm/view-state/persist.ts; here it is dispatched on a bare
// EditorState to prove the fold effects and selection land as planned.
import {
  codeFolding,
  foldable,
  foldEffect,
  foldedRanges,
  unfoldEffect,
} from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { MAX_LINT_COORDINATE, type ViewStateWire } from "../../src/shared/protocol.js";
import { fnv1aChunks } from "../../src/shared/view-state-hash.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import {
  captureViewState,
  hashDoc,
  NATIVE_TOP_SCROLL,
  planViewStateRestore,
} from "../../src/webview/cm/view-state/codec.js";
import { settledState } from "./helpers/settled-state.js";

const DOC = [
  "# One",
  "",
  "alpha text",
  "",
  "## Child",
  "",
  "child body",
  "",
  "# Two",
  "",
  "bravo text",
  "",
  "# Three",
  "",
  "charlie",
].join("\n");

function stateFor(doc: string, selection?: EditorSelection): EditorState {
  return settledState(
    EditorState.create({
      doc,
      selection,
      extensions: [quollMarkdownLanguage(), codeFolding()],
    })
  );
}

function headingFold(state: EditorState, heading: string): { from: number; to: number } {
  const pos = state.doc.toString().indexOf(heading);
  const line = state.doc.lineAt(pos);
  const range = foldable(state, line.from, line.to);
  if (range === null) {
    throw new Error(`not foldable: ${heading}`);
  }
  return range;
}

function folds(state: EditorState): [number, number][] {
  const out: [number, number][] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    out.push([from, to]);
  });
  return out;
}

function applyPlan(state: EditorState, plan: ReturnType<typeof planViewStateRestore>): EditorState {
  return state.update({
    selection: plan.selection ?? undefined,
    effects: plan.folds,
  }).state;
}

describe("hashDoc", () => {
  it("equals fnv1aChunks over the LF string", () => {
    const state = stateFor(DOC);
    expect(hashDoc(state.doc)).toBe(fnv1aChunks([DOC]));
  });

  it("is memoised per Text and changes with content", () => {
    const state = stateFor(DOC);
    expect(hashDoc(state.doc)).toBe(hashDoc(state.doc));
    const edited = state.update({ changes: { from: 0, insert: "x" } }).state;
    expect(hashDoc(edited.doc)).not.toBe(hashDoc(state.doc));
  });
});

describe("captureViewState → planViewStateRestore", () => {
  it("round-trips a heading fold and the selection", () => {
    let state = stateFor(DOC, EditorSelection.single(2, 5));
    const two = headingFold(state, "# Two");
    state = state.update({ effects: foldEffect.of(two) }).state;
    const wire = captureViewState(state, { anchor: 13, offset: 4.5 });
    expect(wire).toEqual({
      docLength: DOC.length,
      docHash: fnv1aChunks([DOC]),
      anchor: 2,
      head: 5,
      scrollAnchor: 13,
      scrollOffset: 4.5,
      folds: [[two.from, two.to]],
    });

    const fresh = stateFor(DOC);
    const plan = planViewStateRestore(fresh, wire);
    expect(plan.scroll).toEqual({ anchor: 13, offset: 4.5 });
    const restored = applyPlan(fresh, plan);
    expect(folds(restored)).toEqual([[two.from, two.to]]);
    expect(restored.selection.main.anchor).toBe(2);
    expect(restored.selection.main.head).toBe(5);
  });

  it("keeps only in-bounds integer folds on a matching hash, independent of the wire validator", () => {
    const state = stateFor(DOC);
    const valid = headingFold(state, "# Two");
    const wire = {
      ...captureViewState(state, NATIVE_TOP_SCROLL),
      // Deliberately not wire-valid: the planner must filter on its own.
      folds: [
        [-3, 4],
        [1.5, 6],
        [7, 7],
        [9, 2],
        [DOC.length - 1, DOC.length + 5],
        [valid.from, valid.to],
      ],
    } as ViewStateWire;
    const plan = planViewStateRestore(state, wire);
    expect(plan.folds).toHaveLength(1);
    expect(folds(applyPlan(stateFor(DOC), plan))).toEqual([[valid.from, valid.to]]);
  });

  it("restores nested child + parent folds", () => {
    let state = stateFor(DOC);
    const child = headingFold(state, "## Child");
    const parent = headingFold(state, "# One");
    expect(parent.from < child.from && child.to <= parent.to).toBe(true);
    state = state.update({ effects: foldEffect.of(child) }).state;
    state = state.update({ effects: foldEffect.of(parent) }).state;
    const wire = captureViewState(state, NATIVE_TOP_SCROLL);
    expect(wire.folds).toHaveLength(2);

    const restored = applyPlan(stateFor(DOC), planViewStateRestore(stateFor(DOC), wire));
    expect(folds(restored).sort((a, b) => a[0] - b[0])).toEqual(
      [
        [parent.from, parent.to],
        [child.from, child.to],
      ].sort((a, b) => a[0] - b[0])
    );
  });

  it("descending fold order dispatches without throwing and restores both", () => {
    const state = stateFor(DOC);
    const two = headingFold(state, "# Two");
    const three = headingFold(state, "# Three");
    const wire: ViewStateWire = {
      ...captureViewState(state, NATIVE_TOP_SCROLL),
      folds: [
        [three.from, three.to],
        [two.from, two.to],
      ],
    };
    const plan = planViewStateRestore(state, wire);
    let restored: EditorState | null = null;
    expect(() => {
      restored = applyPlan(state, plan);
    }).not.toThrow();
    expect(folds(restored as unknown as EditorState)).toEqual([
      [two.from, two.to],
      [three.from, three.to],
    ]);
  });

  it("drops the selection when its head lies inside a kept fold, keeps the fold", () => {
    const state = stateFor(DOC);
    const two = headingFold(state, "# Two");
    const inside = two.from + 3;
    const wire: ViewStateWire = {
      ...captureViewState(state, NATIVE_TOP_SCROLL),
      anchor: inside,
      head: inside,
      folds: [[two.from, two.to]],
    };
    const plan = planViewStateRestore(state, wire);
    expect(plan.selection).toBeNull();
    expect(folds(applyPlan(state, plan))).toEqual([[two.from, two.to]]);
  });

  it("stale doc drops folds and selection", () => {
    let state = stateFor(DOC, EditorSelection.single(3));
    const two = headingFold(state, "# Two");
    state = state.update({ effects: foldEffect.of(two) }).state;
    const wire = captureViewState(state, { anchor: DOC.length - 2, offset: 7 });

    const shorter = stateFor("# One\n\nshort");
    const plan = planViewStateRestore(shorter, wire);
    expect(plan.folds).toEqual([]);
    expect(plan.selection).toBeNull();
    expect(plan.scroll).toEqual({ anchor: shorter.doc.length, offset: 0 });
  });

  it("same-length different content drops folds and selection", () => {
    let state = stateFor(DOC, EditorSelection.single(3));
    const two = headingFold(state, "# Two");
    state = state.update({ effects: foldEffect.of(two) }).state;
    const wire = captureViewState(state, { anchor: 10, offset: 7 });

    const sameLength = stateFor(DOC.replace("alpha", "ALPHA"));
    expect(sameLength.doc.length).toBe(DOC.length);
    const plan = planViewStateRestore(sameLength, wire);
    expect(plan.folds).toEqual([]);
    expect(plan.selection).toBeNull();
    expect(plan.scroll).toEqual({ anchor: 10, offset: 0 });
  });

  it("keeps a top-inset offset on mismatch", () => {
    const wire: ViewStateWire = {
      ...captureViewState(stateFor(DOC), { anchor: 0, offset: -12.5 }),
      docHash: "00000000",
    };
    expect(planViewStateRestore(stateFor(DOC), wire).scroll).toEqual({ anchor: 0, offset: -12.5 });
  });

  it("replays a non-foldable multiline range under a matching hash, and unfold recovers it", () => {
    const state = stateFor(DOC);
    // From inside "# One"'s line to inside "child body": no fold service yields it.
    const range: [number, number] = [2, DOC.indexOf("child body") + 3];
    expect(state.doc.lineAt(range[0]).number).toBeLessThan(state.doc.lineAt(range[1]).number);
    const line = state.doc.lineAt(range[0]);
    const native = foldable(state, line.from, line.to);
    expect(native === null || native.from !== range[0] || native.to !== range[1]).toBe(true);
    const wire: ViewStateWire = { ...captureViewState(state, NATIVE_TOP_SCROLL), folds: [range] };
    const plan = planViewStateRestore(state, wire);
    const folded = applyPlan(state, plan);
    expect(folds(folded)).toEqual([range]);
    const unfolded = folded.update({
      effects: unfoldEffect.of({ from: range[0], to: range[1] }),
    }).state;
    expect(folds(unfolded)).toEqual([]);
    expect(unfolded.doc.toString()).toBe(DOC);
  });

  it("reverse-ordered, nested and duplicate ranges dispatch without throwing, one fold each", () => {
    const state = stateFor(DOC);
    const one = headingFold(state, "# One");
    const child = headingFold(state, "## Child");
    const three = headingFold(state, "# Three");
    const wire: ViewStateWire = {
      ...captureViewState(state, NATIVE_TOP_SCROLL),
      folds: [
        [three.from, three.to],
        [child.from, child.to],
        [one.from, one.to],
        [three.from, three.to],
        [child.from, child.to],
      ],
    };
    const plan = planViewStateRestore(state, wire);
    expect(plan.folds).toHaveLength(3);
    let restored: EditorState | null = null;
    expect(() => {
      restored = applyPlan(state, plan);
    }).not.toThrow();
    // CodeMirror's fold field keeps the outer fold and the separate one.
    expect(folds(restored as unknown as EditorState)).toContainEqual([one.from, one.to]);
    expect(folds(restored as unknown as EditorState)).toContainEqual([three.from, three.to]);
  });

  it("keeps the selection when its head sits on a kept fold's edge", () => {
    const state = stateFor(DOC);
    const two = headingFold(state, "# Two");
    for (const edge of [two.from, two.to]) {
      const wire: ViewStateWire = {
        ...captureViewState(state, NATIVE_TOP_SCROLL),
        anchor: edge,
        head: edge,
        folds: [[two.from, two.to]],
      };
      const plan = planViewStateRestore(state, wire);
      expect(plan.selection?.main.head).toBe(edge);
      expect(folds(applyPlan(state, plan))).toEqual([[two.from, two.to]]);
    }
  });

  it("never throws on a hostile wire", () => {
    const state = stateFor(DOC);
    const wire = {
      ...captureViewState(state, NATIVE_TOP_SCROLL),
      folds: null,
    } as unknown as ViewStateWire;
    expect(planViewStateRestore(state, wire)).toEqual({
      selection: null,
      scroll: NATIVE_TOP_SCROLL,
      folds: [],
    });
  });

  it("capture caps folds at 500 in document order", () => {
    const doc = Array.from({ length: 520 }, (_, i) => `# H${i}\n\nbody ${i}`).join("\n\n");
    let state = stateFor(doc);
    const effects = [];
    for (let i = 1; i <= state.doc.lines; i++) {
      const line = state.doc.line(i);
      if (line.text.startsWith("# ")) {
        const range = foldable(state, line.from, line.to);
        if (range) {
          effects.push(foldEffect.of(range));
        }
      }
    }
    expect(effects.length).toBeGreaterThan(500);
    state = state.update({ effects }).state;
    const wire = captureViewState(state, NATIVE_TOP_SCROLL);
    expect(wire.folds).toHaveLength(500);
    const all = folds(state);
    expect(wire.folds).toEqual(all.slice(0, 500));
  });

  it("capture at the cap keeps an early nested child over a later fold", () => {
    // An early section with a nested child, then 500 sibling sections: 502
    // folds in all, two layers in the fold set.
    const doc = [
      "# A\n\nalpha\n\n## A1\n\nchild",
      ...Array.from({ length: 500 }, (_, i) => `# H${i}\n\nbody ${i}`),
    ].join("\n\n");
    let state = stateFor(doc);
    const a = headingFold(state, "# A\n");
    const child = headingFold(state, "## A1");
    expect(a.from < child.from && child.to <= a.to).toBe(true);
    const later = [];
    for (let i = 0; i < 500; i++) {
      later.push(headingFold(state, `# H${i}\n`));
    }
    state = state.update({ effects: [foldEffect.of(child)] }).state;
    state = state.update({
      effects: [foldEffect.of(a), ...later.map((r) => foldEffect.of(r))],
    }).state;
    const wire = captureViewState(state, NATIVE_TOP_SCROLL);
    expect(wire.folds).toHaveLength(500);
    expect(wire.folds.slice(0, 2)).toEqual([
      [a.from, a.to],
      [child.from, child.to],
    ]);
    expect(wire.folds).toContainEqual([later[497].from, later[497].to]);
    expect(wire.folds).not.toContainEqual([later[498].from, later[498].to]);
    expect(wire.folds).not.toContainEqual([later[499].from, later[499].to]);
  });

  it("NATIVE_TOP_SCROLL is anchor 0 at the negative coordinate cap", () => {
    expect(NATIVE_TOP_SCROLL).toEqual({ anchor: 0, offset: -MAX_LINT_COORDINATE });
  });
});
