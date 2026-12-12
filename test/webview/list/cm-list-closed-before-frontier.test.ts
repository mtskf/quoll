// @vitest-environment happy-dom
// List Tab / Shift-Tab / Enter on a document whose parse has not reached EOF.
// A list the parser has already moved past (a node follows it or an ancestor in
// the tree) is complete, so the edit — renumber included — lands on the first
// key press without waiting on an EOF parse. A list that runs into the parse
// frontier is not proven complete (Lezer closes it at the frontier, so its `to`
// looks final), and keeps failing closed.
//
// `ensureSyntaxTree` is mocked (module-wide, hence this dedicated file): every
// request that reaches EOF misses, the way a large document's 50 ms EOF parse
// does; every other request delegates with a generous budget.

import type * as Language from "@codemirror/language";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { continueListOnEnter } from "../../../src/webview/cm/list/list-continuation-keymap.js";
import {
  indentListItem,
  outdentListItem,
} from "../../../src/webview/cm/list/list-indent-keymap.js";
import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";

let eofRequests = 0;
/** Requests short of EOF that reach past `missPast` (and miss). EOF requests are
 *  counted in `eofRequests` first, so an EOF request in place of a bounded one
 *  cannot pass as one. */
let farRequests = 0;
/** When set, every request past `missPast` misses too. */
let missPast: number | null = null;
/** Successful requests short of EOF that reach past `countPast`. */
let boundedRequests = 0;
let countPast = Number.POSITIVE_INFINITY;

vi.mock("@codemirror/language", async (importOriginal) => {
  const orig = await importOriginal<typeof Language>();
  return {
    ...orig,
    ensureSyntaxTree: (state: EditorState, upto: number, _timeout?: number) => {
      if (upto >= state.doc.length) {
        eofRequests++;
        return null;
      }
      if (missPast !== null && upto > missPast) {
        farRequests++;
        return null;
      }
      if (upto > countPast) {
        boundedRequests++;
      }
      return orig.ensureSyntaxTree(state, upto, 10_000);
    },
  };
});

beforeEach(() => {
  eofRequests = 0;
  farRequests = 0;
  missPast = null;
  boundedRequests = 0;
  countPast = Number.POSITIVE_INFINITY;
});

afterEach(() => {
  document.body.replaceChildren();
});

/** Prose well past the bounded lookahead, so the tree never covers it. */
const TAIL = "para line of some text here\n\n".repeat(3000);

function run(
  doc: string,
  caret: number,
  command: (view: EditorView) => boolean
): { doc: string; treeShort: boolean; treeLength: number } {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({ doc, extensions: [quollMarkdownLanguage()] });
  const view = new EditorView({ parent, state });
  try {
    view.dispatch({ selection: EditorSelection.cursor(caret) });
    const treeLength = syntaxTree(view.state).length;
    const treeShort = treeLength < view.state.doc.length;
    command(view);
    return { doc: view.state.doc.toString(), treeShort, treeLength };
  } finally {
    view.destroy();
  }
}

function lineEnd(doc: string, n: number): number {
  let at = -1;
  for (let i = 0; i < n; i++) {
    at = doc.indexOf("\n", at + 1);
  }
  return at;
}

describe("list keys on a list closed before the parse frontier", () => {
  it("Tab nests an ordered item and renumbers the vacated run", () => {
    const doc = `1. a\n2. b\n3. c\n4. d\n\n${TAIL}`;
    const out = run(doc, lineEnd(doc, 2), indentListItem);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. a\n   1. b\n2. c\n3. d\n\n${TAIL}`);
    expect(eofRequests).toBe(0);
  });

  it("Shift-Tab promotes a nested ordered item and renumbers the destination run", () => {
    const doc = `1. a\n   1. b\n2. c\n3. d\n\n${TAIL}`;
    const out = run(doc, lineEnd(doc, 2), outdentListItem);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. a\n2. b\n3. c\n4. d\n\n${TAIL}`);
    expect(eofRequests).toBe(0);
  });

  it("ordered Enter inserts the next number and renumbers the followers", () => {
    const doc = `1. a\n2. b\n3. c\n\n${TAIL}`;
    const out = run(doc, lineEnd(doc, 1), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. a\n2. \n3. b\n4. c\n\n${TAIL}`);
    expect(eofRequests).toBe(0);
  });

  it("bullet Enter inserts a marker without an EOF request", () => {
    const doc = `- a\n- b\n\n${TAIL}`;
    const out = run(doc, lineEnd(doc, 1), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`- a\n- \n- b\n\n${TAIL}`);
    expect(eofRequests).toBe(0);
  });

  it("a nested list closed by its parent's paragraph proves the nested run only", () => {
    // The inner run is followed by a paragraph inside `1. a`, so Enter in it
    // renumbers it, while the outer list still runs into the frontier.
    const longOuter = `${"   more text of the outer item here\n".repeat(400)}`;
    const doc = `1. a\n   1. x\n   2. y\n\n   p\n${longOuter}2. b\n\n${TAIL}`;
    const out = run(doc, lineEnd(doc, 2), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. a\n   1. x\n   2. \n   3. y\n\n   p\n${longOuter}2. b\n\n${TAIL}`);
    expect(eofRequests).toBe(0);
  });

  it("ordered Enter renumbers a follower that only the bounded request shows", () => {
    // Item 1's body runs past the initial parse, so the state's tree holds
    // neither the follower nor the heading that closes the run; the bounded
    // request does. Splitting `1. ab` keeps the content column, so the only
    // renumber is `2. c` → `3. c`.
    const body = "   body\n\n".repeat(400);
    const doc = `1. ab\n\n${body}2. c\n\n# H\n\n${TAIL}`;
    countPast = lineEnd(doc, 1);
    const out = run(doc, "1. a".length, continueListOnEnter);
    expect(out.treeLength).toBeLessThan(doc.indexOf("2. c"));
    expect(out.doc).toBe(`1. a\n2. b\n\n${body}3. c\n\n# H\n\n${TAIL}`);
    expect(boundedRequests).toBe(1);
    expect(eofRequests).toBe(0);
  });

  it("uses the state's own tree when it already proves the run, with no request", () => {
    // The initial parse holds the list and the paragraph after it; a request
    // past the caret line would miss, so only the tree in hand can serve.
    const doc = `1. a\n2. b\n3. c\n\npara\n\n${TAIL}`;
    missPast = lineEnd(doc, 2);
    const out = run(doc, lineEnd(doc, 2), indentListItem);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. a\n   1. b\n2. c\n\npara\n\n${TAIL}`);
    expect(farRequests).toBe(0);
    expect(eofRequests).toBe(0);
  });
});

describe("list keys on a list that runs into the parse frontier", () => {
  // Longer than the bounded lookahead, with no node after it in the tree the
  // bounded request returns: its tail may be unparsed, so no renumber.
  const run10k = Array.from({ length: 2000 }, (_, i) => `${i + 1}. item ${i + 1}`).join("\n");
  const doc = `${run10k}\n\n${TAIL}`;

  it("Tab is a no-op", () => {
    const out = run(doc, lineEnd(doc, 2), indentListItem);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(doc);
  });

  it("Shift-Tab is a no-op", () => {
    const nested = doc.replace("2. item 2", "   1. item 2");
    const out = run(nested, lineEnd(nested, 2), outdentListItem);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(nested);
  });

  it("ordered Enter leaves the followers' numbers as they are", () => {
    const out = run(doc, lineEnd(doc, 1), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    // The item itself is closed (its sibling follows), so the insert lands; the
    // run's tail is unproven, so nothing is renumbered. One EOF request.
    expect(out.doc).toBe(`1. item 1\n2. \n${doc.slice(lineEnd(doc, 1) + 1)}`);
    expect(eofRequests).toBe(1);
  });

  it("ordered Enter after a bounded miss inserts from the state's tree, skipping EOF", () => {
    // The state's tree proves item 1 (its sibling follows) but not the run; the
    // bounded request misses, so EOF (further still) is not requested and the
    // insert lands without a renumber.
    missPast = lineEnd(doc, 1);
    const out = run(doc, lineEnd(doc, 1), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`1. item 1\n2. \n${doc.slice(lineEnd(doc, 1) + 1)}`);
    expect(farRequests).toBe(1);
    expect(eofRequests).toBe(0);
  });

  it("bullet Enter needs only the item, so it inserts with no EOF request", () => {
    const bullets = `${"- item\n".repeat(3000)}\n${TAIL}`;
    const out = run(bullets, lineEnd(bullets, 1), continueListOnEnter);
    expect(out.treeShort).toBe(true);
    expect(out.doc).toBe(`- item\n- \n${bullets.slice(lineEnd(bullets, 1) + 1)}`);
    expect(eofRequests).toBe(0);
  });
});
