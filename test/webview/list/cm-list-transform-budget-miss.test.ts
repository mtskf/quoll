// @vitest-environment happy-dom
//
// Isolated file: it mocks `@codemirror/language`'s `ensureSyntaxTree` to force
// every parse request to miss (return null), the branch the planner treats as a
// fail-closed no-op ("never throw, never corrupt"). The view is mounted without
// settling, so the only tree is the initial partial one, which ends inside the
// list: nothing proves the run complete. A rewrite that planned from that tree
// anyway would renumber only the visible prefix while the suite stayed green.
// The mock is scoped to THIS file (vitest module mocks are per-file); every
// other `@codemirror/language` export stays real.
//
// `settledState` / `fullTree` settle by calling THROUGH `ensureSyntaxTree` and
// would THROW here; `settledMount` would prove the run by settling. Use neither.

import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Override ONLY ensureSyntaxTree; keep syntaxTree / markdown parsing real.
vi.mock("@codemirror/language", async (importActual) => {
  const actual = await importActual<typeof import("@codemirror/language")>();
  return { ...actual, ensureSyntaxTree: vi.fn(() => null) };
});

import {
  indentListItem,
  outdentListItem,
} from "../../../src/webview/cm/list/list-indent-keymap.js";

/** Mounts WITHOUT settling: only the initial parse has run, so the tree ends
 *  inside the long list and the list's run is not proven complete. Every
 *  `ensureSyntaxTree` request misses, so no further parse can prove it. */
function mount(doc: string, headLine: number): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(0),
    extensions: [markdown({ base: markdownLanguage })],
  });
  const view = new EditorView({ state, parent });
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(headLine).to) });
  expect(syntaxTree(view.state).length).toBeLessThan(view.state.doc.length);
  return view;
}

describe("parse budget miss (ensureSyntaxTree null) fail-closed no-op", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("indentListItem is a doc-unchanged, no-throw no-op when the run is not proven", () => {
    // The renumber of the vacated run needs the whole run; without a tree that
    // holds it nothing is dispatched (not a nest without renumber).
    const tail = Array.from({ length: 5000 }, (_, i) => `${i + 3}. item ${i + 3}`).join("\n");
    const view = mount(`1. a\n2. b\n${tail}`, 2);
    const before = view.state.doc.toString();
    try {
      expect(() => indentListItem(view)).not.toThrow();
      expect(view.state.doc.toString()).toBe(before);
    } finally {
      view.destroy();
    }
  });

  it("outdentListItem is a doc-unchanged, no-throw no-op when the run is not proven", () => {
    // The destination (outer) run crosses the frontier: its followers may be
    // unparsed, so no promotion.
    const view = mount(`- a\n  - b\n${"  - x\n".repeat(6000)}- z`, 2);
    const before = view.state.doc.toString();
    try {
      expect(() => outdentListItem(view)).not.toThrow();
      expect(view.state.doc.toString()).toBe(before);
    } finally {
      view.destroy();
    }
  });
});
