// @vitest-environment happy-dom
// Budget-miss arms of continueListOnEnter, pinned as a decision table (which
// document each branch returns, and which parse requests it makes) without
// wall-clock: `ensureSyntaxTree` is mocked (module-wide, hence this dedicated
// file) to return null for chosen parse targets and to delegate the rest with a
// generous budget. Misses are injected independently per request, so not every
// row is a sequence the real editor reaches.

import { defaultKeymap } from "@codemirror/commands";
import type * as Language from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { listContinuationKeymap } from "../../../src/webview/cm/list/list-continuation-keymap.js";
import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";
import { blockOwner } from "../helpers/list-structure.js";
import { withUnstarvedFrontierState } from "../helpers/unstarved-frontier.js";

/** Parse targets (`upto`) that report a budget miss; null = no misses. */
let missWhen: ((state: EditorState, upto: number) => boolean) | null = null;

vi.mock("@codemirror/language", async (importOriginal) => {
  const orig = await importOriginal<typeof Language>();
  return {
    ...orig,
    ensureSyntaxTree: (state: EditorState, upto: number, _timeout?: number) =>
      missWhen?.(state, upto) ? null : orig.ensureSyntaxTree(state, upto, 10_000),
  };
});

afterEach(() => {
  missWhen = null;
});

function listState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [quollMarkdownLanguage(), listContinuationKeymap(), keymap.of(defaultKeymap)],
  });
}

function pressEnterAt(
  doc: string | EditorState,
  caret: number
): { handled: boolean; doc: string; head: number } {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({ parent, state: typeof doc === "string" ? listState(doc) : doc });
  try {
    view.dispatch({ selection: EditorSelection.cursor(caret) });
    const handled = runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key: "Enter" }),
      "editor"
    );
    return { handled, doc: view.state.doc.toString(), head: view.state.selection.main.head };
  } finally {
    view.destroy();
  }
}

function pressEnter(doc: string | EditorState, caret: number): string {
  return pressEnterAt(doc, caret).doc;
}

describe("continueListOnEnter — bare-marker empty check under a budget miss", () => {
  it("exits a truly empty `- ` in one Enter even when the parse never reaches EOF", () => {
    // Every EOF-bounded parse misses: the empty verdict must come from a parse
    // bounded near the caret, however large the unparsed tail below it.
    missWhen = (state, upto) => upto >= state.doc.length;
    const tail = "para line of some text here\n\n".repeat(1000);
    const doc = `- a\n- \n\n${tail}`;
    expect(pressEnter(doc, "- a\n- ".length)).toBe(`- a\n\n\n${tail}`);
  });

  it("exits a bare marker on the last line with no further request", () => {
    // No line below, so the caret-bounded item is complete: judged as is.
    withUnstarvedFrontierState({
      what: "the last-line bare marker with EOF requests mocked to miss",
      observe: (requireUnstarvedFrontier) => {
        const state = listState("- a\n- ");
        // The caret-line probes also target EOF here, so Enter falls back to the
        // initial snapshot. Require it to cover the marker before pressing Enter.
        requireUnstarvedFrontier(state);
        const requests: number[] = [];
        missWhen = (requestState, upto) => {
          requests.push(upto);
          return upto >= requestState.doc.length;
        };
        expect(pressEnter(state, state.doc.length)).toBe("- a\n");
        // Item, code, and blockquote probes all target the caret line's end.
        expect(requests).toEqual([state.doc.length, state.doc.length, state.doc.length]);
        return state;
      },
    });
  });

  // Emptiness unknown: neither exit (could orphan a body) nor continue (could
  // add a marker under an empty item), and nothing more is requested.
  it.each([
    ["a body-owning marker", "-\n  text\n\npara", 1],
    ["an empty marker", "- \n\npara", 2],
  ])("makes no edit when the judging parse misses (%s)", (_label, doc, caret) => {
    let eofRequests = 0;
    missWhen = (state, upto) => {
      if (upto >= state.doc.length) {
        eofRequests++;
      }
      return upto === state.doc.line(2).to;
    };
    expect(pressEnter(doc, caret)).toBe(doc);
    expect(eofRequests).toBe(0);
  });
});

describe("continueListOnEnter — marker-line decisions request no EOF parse", () => {
  // Only an edit that lands needs the tree past the caret line. Every EOF request
  // misses here, so a request would also turn the expected edit into a no-op.
  it.each([
    ["exits an empty task", "- [ ] \n\npara\n\nmore", "- [ ] ".length, "\n\npara\n\nmore"],
    // A bare marker is judged through the line directly below only, even when the
    // next non-blank line is the last one.
    ["exits an empty bare marker", "- \n\npara", "- ".length, "\n\npara"],
    // Only blank lines below the task: nothing to own, so no request at all.
    ["exits an empty task above only blank lines", "- [ ] \n\n", "- [ ] ".length, "\n\n"],
  ])("%s", (_label, doc, caret, out) => {
    let eofRequests = 0;
    missWhen = (state, upto) => {
      if (upto >= state.doc.length) {
        eofRequests++;
        return true;
      }
      return false;
    };
    expect(pressEnter(doc, caret)).toBe(out);
    expect(eofRequests).toBe(0);
  });
});

// Enter never splits the list marker or the 3-character checkbox: a caret strictly
// inside either is consumed with the doc and the caret unchanged (the default
// Enter would turn `1|.  \n    body` into `1\n.  ` and `- [|x] a` into `- [\nx] a`).
// An empty item still exits from any caret on its line. Every EOF request misses,
// so these decisions request no EOF parse.
describe("continueListOnEnter — caret inside the list marker or the checkbox", () => {
  function eofMisses(): () => number {
    let eofRequests = 0;
    missWhen = (state, upto) => {
      if (upto >= state.doc.length) {
        eofRequests++;
        return true;
      }
      return false;
    };
    return () => eofRequests;
  }

  it.each([
    ["1.  \n    body\n\npara", 1],
    ["1.\n   body\n\npara", 1],
    ["10. x\n\npara", 1],
    ["10. x\n\npara", 2],
    ["- [x] a\n\npara", 3],
    ["- [x] a\n\npara", 4],
    ["1. [ ] a\n\npara", 5],
    ["- [ ] \n\n  body\n\npara", 4],
    ["- [ ]\n\n  body\n\npara", 3],
  ])("consumes Enter on %j at caret %i with no edit", (doc, caret) => {
    const eofRequests = eofMisses();
    expect(pressEnterAt(doc, caret)).toEqual({ handled: true, doc, head: caret });
    expect(eofRequests()).toBe(0);
  });

  it.each([
    ["- [ ] \n\npara\n\nmore", 4, "\n\npara\n\nmore"],
    ["1. \n\npara", 1, "\n\npara"],
  ])("exits the empty %j from caret %i", (doc, caret, out) => {
    const eofRequests = eofMisses();
    expect(pressEnter(doc, caret)).toBe(out);
    expect(eofRequests()).toBe(0);
  });

  // Outside the tokens nothing changes: right before the checkbox and between the
  // marker and the content still go to the default Enter; right after the
  // checkbox continues the list.
  it.each([
    ["- [x] a", 2, "- \n[x] a"],
    ["- x", 1, "-\n-  x"],
    ["- [x] a", 5, "- [x]\n- [ ]  a"],
  ])("Enter on %j at caret %i gives %j", (doc, caret, out) => {
    expect(pressEnter(doc, caret)).toBe(out);
  });
});

// A checkbox-only line is content, so its item can own a block after blank lines.
// Emptiness is read from the tree through the first non-blank line below the
// marker line, so Enter on `- [ ] \n\n  body` continues the list with the body
// still in a list item instead of deleting the marker line and leaving the body
// as a top-level paragraph.
describe("continueListOnEnter — checkbox-only task", () => {
  it.each([
    ["- [ ] \n\n  body", "- [ ] \n- [ ] \n\n  body"],
    ["- [ ]\n\n  body", "- [ ]\n- [ ] \n\n  body"],
    ["1. [ ] \n\n   body", "1. [ ] \n2. [ ] \n\n   body"],
    ["- [x] \n\n\n  body\n- next", "- [x] \n- [ ] \n\n\n  body\n- next"],
  ])("continues %j, the body staying in a list item", (doc, out) => {
    expect(pressEnter(doc, doc.indexOf("\n"))).toBe(out);
    const [block, owner] = blockOwner(out, "body");
    expect(block).toBe("Paragraph");
    expect(owner).toBeGreaterThanOrEqual(0);
  });

  it("exits a truly empty task, judged through the next non-blank line only", () => {
    const doc = `- [ ] ${"\n".repeat(20_000)}para\n\nmore`;
    const paraEnd = doc.indexOf("para") + "para".length;
    let past = 0;
    missWhen = (_state, upto) => {
      if (upto > paraEnd) {
        past++;
      }
      return false;
    };
    expect(pressEnter(doc, "- [ ] ".length)).toBe(doc.slice("- [ ] ".length));
    expect(past).toBe(0);
  });

  // No representable next marker (the 9-digit cap): consume Enter without an edit
  // rather than fall through to upstream, which turns the checkbox into text.
  it("consumes Enter on a 9-digit checkbox-only task that owns a body", () => {
    const doc = "999999999. [ ] \n\n           body";
    expect(pressEnter(doc, doc.indexOf("\n"))).toBe(doc);
  });

  it("makes no edit when that parse misses its budget", () => {
    const doc = "- [ ] \n\n  body\n\nmore";
    missWhen = (state, upto) => upto >= state.doc.line(3).to;
    expect(pressEnter(doc, "- [ ] ".length)).toBe(doc);
  });
});

describe("continueListOnEnter — paragraph handed to a bare new item", () => {
  it("makes no edit when the parse that checks the result misses its budget", () => {
    // Only requests made on the post-edit document miss: the pre-edit parses
    // succeed, so the command builds the edit and then cannot confirm it.
    const doc = "- x\nbody\n- y";
    missWhen = (state) => state.doc.toString() !== doc;
    expect(pressEnter(doc, 3)).toBe(doc);
  });
});

describe("continueListOnEnter — EOF budget miss across a marker-width change", () => {
  // The state's own tree (the initial parse stops near 3000 characters, but
  // always holds a leaf block whole) must not already hold the item, so the
  // items below run on as many short paragraphs well past the stop and the
  // bounded lookahead. `postEdit` counts requests made on an edited document —
  // a no-op must come from the unknown item, not from a check on an edit that
  // was built and then dropped.
  let postEdit = 0;
  function eofMissesOn(doc: string): void {
    postEdit = 0;
    missWhen = (state, upto) => {
      if (state.doc.toString() !== doc) {
        postEdit++;
        return false;
      }
      return upto >= state.doc.length;
    };
  }
  /** Enter with every EOF request missing gives what Enter gives on a full tree. */
  function expectFullTreeResult(doc: string, caret: number, out: string): void {
    expect(pressEnter(doc, caret)).toBe(out); // no misses: the reference result
    missWhen = (state, upto) => upto >= state.doc.length;
    expect(pressEnter(doc, caret)).toBe(out);
  }
  const tail = "para line of some text here\n\n".repeat(1000);
  const body = "   body\n\n".repeat(3000);

  // `9.` → `10. ` moves the content column, so the body must shift with it.
  // Without a tree that shows the item closed the shift cannot be computed:
  // Enter must leave the doc untouched (not insert `10. ` and orphan the body
  // as a paragraph).
  it.each([
    ["bare marker owning a body", `9.\n${body}# H\n${tail}`, 2],
    ["item with content and a body", `9. a\n${body}# H\n${tail}`, 4],
  ])("does not orphan the body (%s)", (_label, doc, caret) => {
    eofMissesOn(doc);
    expect(pressEnter(doc, caret)).toBe(doc);
    expect(postEdit).toBe(0);
  });

  // A node after the run within the bounded lookahead proves it closed, so the
  // shift and the renumber (nothing follows `9. a` to renumber) come from that
  // tree. The body runs past the initial parse, so the bounded request is needed.
  const shortBody = "   body\n\n".repeat(500);
  const shifted = "    body\n\n".repeat(500);
  it.each([
    [
      "a heading after a long body",
      `9. a\n\n${shortBody}# H\n${tail}`,
      `9. a\n\n10. \n${shifted}# H\n${tail}`,
    ],
  ])("still inserts `10. ` when a bounded parse closes the item (%s)", (_l, doc, out) => {
    expectFullTreeResult(doc, 4, out);
  });

  it("does not shift a body the bounded parse cannot see the end of", () => {
    // No node after the item in the tree the request returned, so nothing
    // proves it closed: shifting the visible part only would split the body.
    // One EOF request only — no second request for the item alone.
    let eofRequests = 0;
    missWhen = (state, upto) => {
      if (upto >= state.doc.length) {
        eofRequests++;
        return true;
      }
      return false;
    };
    const doc = `9. a\n${body}# H\n${tail}`;
    expect(pressEnter(doc, 4)).toBe(doc);
    expect(eofRequests).toBe(1);
  });

  // The closure request stops at the last complete line within the ceiling, so a
  // long final line cannot push it to EOF (the parse that just missed).
  const longLine = "x".repeat(30_000);
  it("inserts `10. ` when the closing heading sits before a long final line", () => {
    const doc = `9. a\n\n${shortBody}# H\n${longLine}`;
    expectFullTreeResult(doc, 4, `9. a\n\n10. \n${shifted}# H\n${longLine}`);
  });

  // The request stops before the long line, but the parser reads that line's
  // start to end the list, so the tree it returns already shows the list closed.
  it("inserts `10. ` when only a long final line follows the item", () => {
    const doc = `9. a\n\n${shortBody}${longLine}`;
    expectFullTreeResult(doc, 4, `9. a\n\n10. \n${shifted}${longLine}`);
  });

  it("makes no edit when a bare new marker would sit above a blank line", () => {
    // Without the item's lines the blank-separated body cannot be kept under the
    // new marker (a bare marker owns only a block directly below it).
    const doc = `- a\n\n  - child\n${"\n    more child text\n".repeat(1500)}`;
    eofMissesOn(doc);
    expect(pressEnter(doc, 3)).toBe(doc);
    expect(postEdit).toBe(0);
  });

  // A split with text after the caret: the content column does not move and the
  // new line is not bare, so the insert needs no tree. (At a line end the new line
  // would be bare, and without the item's lines a lazy line below could leave the
  // list, so that case makes no edit; see the next test.)
  it("still inserts when the content column does not move (`- ab`)", () => {
    const rest = "\n  body\n".repeat(3000);
    const doc = `- ab\n${rest}`;
    eofMissesOn(doc);
    expect(pressEnter(doc, 3)).toBe(`- a\n- b\n${rest}`);
  });

  it("makes no edit for a bare new marker above an unknown next line", () => {
    const doc = `- a\nbody\n${"\n  more\n".repeat(3000)}`;
    eofMissesOn(doc);
    expect(pressEnter(doc, 3)).toBe(doc);
    expect(postEdit).toBe(0);
  });
});
