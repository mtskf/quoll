// @vitest-environment happy-dom

import { defaultKeymap, history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type SelectionRange } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import {
  continueListOnEnter,
  listContinuationKeymap,
} from "../../../src/webview/cm/list/list-continuation-keymap.js";
import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";
import {
  blockOwner,
  codeLiterals,
  itemAncestry,
  parentMarkOf,
  topLevelItemCounts,
} from "../helpers/list-structure.js";
import { settledMount } from "../helpers/settled-view.js";

function mount(
  doc: string,
  selection: EditorSelection | SelectionRange,
  opts: { readOnly?: boolean; withHistory?: boolean; withKeymap?: boolean } = {}
): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection,
    extensions: [
      quollMarkdownLanguage(),
      // Matches the real editor (editor.ts) so the multi-cursor guard is exercised
      // — without this, CodeMirror collapses extra ranges to the main one.
      EditorState.allowMultipleSelections.of(true),
      EditorState.readOnly.of(opts.readOnly ?? false),
      ...(opts.withHistory ? [history()] : []),
      ...(opts.withKeymap ? [listContinuationKeymap()] : []),
    ],
  });
  return settledMount({ state, parent });
}

/** Caret at the given absolute offset. */
function at(pos: number): SelectionRange {
  return EditorSelection.cursor(pos);
}

/** Caret at the END of 1-based line `n`, post-mount. */
function caretAtEndOf(view: EditorView, n: number): EditorView {
  view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(n).to) });
  return view;
}

describe("continueListOnEnter — marker continuation", () => {
  it("continues a `-` bullet, caret at the new marker end", () => {
    const view = caretAtEndOf(mount("- a", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n- ");
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
    } finally {
      view.destroy();
    }
  });

  it("preserves the `*` bullet glyph", () => {
    const view = caretAtEndOf(mount("* a", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("* a\n* ");
    } finally {
      view.destroy();
    }
  });

  it("preserves the `+` bullet glyph", () => {
    const view = caretAtEndOf(mount("+ a", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("+ a\n+ ");
    } finally {
      view.destroy();
    }
  });

  it("increments an ordered `.` marker (no following siblings)", () => {
    const view = caretAtEndOf(mount("1. a", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. ");
    } finally {
      view.destroy();
    }
  });

  it("preserves the ordered `)` delimiter", () => {
    const view = caretAtEndOf(mount("1) a", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1) a\n2) ");
    } finally {
      view.destroy();
    }
  });

  it("continues a checked task as an unchecked `- [ ]`", () => {
    const view = caretAtEndOf(mount("- [x] done", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [x] done\n- [ ] ");
    } finally {
      view.destroy();
    }
  });

  it("continues an unchecked task as an unchecked `- [ ]`", () => {
    const view = caretAtEndOf(mount("- [ ] buy milk", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [ ] buy milk\n- [ ] ");
    } finally {
      view.destroy();
    }
  });

  it("splits a task mid-content: the tail flows into a fresh unchecked task", () => {
    // Caret past the checkbox, inside the task body (space-free so the split is
    // clean, mirroring the bullet mid-content case). Pins that `contentStart =
    // taskMarker.to` lets a body caret proceed and the `isTask` branch emits a
    // fresh `- [ ] ` for the split-off tail.
    const view = mount("- [x] helloworld", at(11)); // caret after "hello"
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [x] hello\n- [ ] world");
    } finally {
      view.destroy();
    }
  });

  it("keeps a nested item's indentation", () => {
    const view = caretAtEndOf(mount("- a\n  - b", at(0)), 2);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n  - b\n  - ");
    } finally {
      view.destroy();
    }
  });

  it("splits mid-content: the text after the caret flows to the new item", () => {
    // "- helloworld", caret after "hello" (offset 7).
    const view = mount("- helloworld", at(7));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- hello\n- world");
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from + 2);
    } finally {
      view.destroy();
    }
  });
});

describe("continueListOnEnter — ordered renumber", () => {
  it("renumbers a sequential run after the inserted item", () => {
    const view = caretAtEndOf(mount("1. a\n2. b", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. \n3. b");
    } finally {
      view.destroy();
    }
  });

  it("preserves user-typed number gaps (only bumps following siblings)", () => {
    const view = caretAtEndOf(mount("1. a\n5. b\n9. c", at(0)), 2);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n5. b\n6. \n10. c");
    } finally {
      view.destroy();
    }
  });

  it("does NOT bump a nested child run (different OrderedList)", () => {
    const view = caretAtEndOf(mount("1. a\n   1. x\n2. b", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. \n   1. x\n3. b");
    } finally {
      view.destroy();
    }
  });

  // Enter on `a`: the followers renumber across `b`'s lazy line.
  it("renumbers across a lazy-continuation line (tree siblings, not a line scan)", () => {
    const view = caretAtEndOf(mount("1. a\n2. b\nlazy line\n3. c", at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. \n3. b\nlazy line\n4. c");
    } finally {
      view.destroy();
    }
  });

  it("renumbers on a mid-content split of an ordered item", () => {
    // Caret in the MIDDLE of an ordered item's content: the split insert AND the
    // renumber diff compose in one ChangeSpec array. Pins that the renumber edits
    // stay original-document-relative (they sit past `head`) while the tail flows
    // onto the new item.
    const view = mount("1. helloworld\n2. b", at(8)); // caret after "hello"
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. hello\n2. world\n3. b");
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from + 3);
    } finally {
      view.destroy();
    }
  });

  it("is ONE undo step including the renumber", () => {
    const view = caretAtEndOf(mount("1. a\n2. b", at(0), { withHistory: true }), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. \n3. b");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. b");
    } finally {
      view.destroy();
    }
  });
});

/** The marker text of the ListItem that structurally OWNS the ListItem whose
 *  content contains `needle` — i.e. the parent item a nested child hangs under,
 *  or null when the child's list sits directly under Document. */
function parentMarkerOf(view: EditorView, needle: string): string | null {
  const { state } = view;
  const tree = ensureSyntaxTree(state, state.doc.length, 5000);
  if (tree === null) {
    throw new Error("parse did not reach EOF");
  }
  const node = tree.resolveInner(state.doc.toString().indexOf(needle), 1);
  let seenOwn = false;
  for (let n: typeof node | null = node; n !== null; n = n.parent) {
    if (n.name !== "ListItem") {
      continue;
    }
    if (!seenOwn) {
      seenOwn = true;
      continue;
    }
    const mark = n.getChild("ListMark");
    return mark === null ? null : state.doc.sliceString(mark.from, mark.to);
  }
  return null;
}

describe("continueListOnEnter — split keeps the item's children nested", () => {
  const cases: { name: string; doc: string; caretAfter: string; out: string; parent: string }[] = [
    {
      name: "9 → 10 (marker widens by one column)",
      doc: "9. abcd\n   - child",
      caretAfter: "9. ab",
      out: "9. ab\n10. cd\n    - child",
      parent: "10.",
    },
    {
      name: "99 → 100",
      doc: "99. abcd\n    - child",
      caretAfter: "99. ab",
      out: "99. ab\n100. cd\n     - child",
      parent: "100.",
    },
    {
      // A leading tab alone would open indented code, so nest under a bullet
      // (blank-separated: `9.` cannot interrupt a paragraph). The shift must land
      // after the tab — a space prepended before it is absorbed by the tab stop.
      name: "tab-indented item and child",
      doc: "- p\n\n\t9. abcd\n\t   - child",
      caretAfter: "9. ab",
      out: "- p\n\n\t9. ab\n\t10. cd\n\t    - child",
      parent: "10.",
    },
    {
      name: "tab after the marker (content column unchanged)",
      doc: "9.\tabcd\n\t- child",
      caretAfter: "9.\tab",
      out: "9.\tab\n10. cd\n\t- child",
      parent: "10.",
    },
    {
      name: "tab after a bullet marker",
      doc: "-\tabcd\n\t- child",
      caretAfter: "-\tab",
      out: "-\tab\n- cd\n  - child",
      parent: "-",
    },
    {
      name: "tab after a single-digit ordered marker",
      doc: "1.\tabcd\n\t- child",
      caretAfter: "1.\tab",
      out: "1.\tab\n2. cd\n   - child",
      parent: "2.",
    },
    {
      name: "extra spaces after the marker (new item uses one space)",
      doc: "9.   abcd\n     - child",
      caretAfter: "9.   ab",
      out: "9.   ab\n10. cd\n    - child",
      parent: "10.",
    },
    {
      name: "tab and space before a child under an aligned ordered marker",
      doc: "9.   abcd\n\t - child",
      caretAfter: "9.   ab",
      out: "9.   ab\n10. cd\n\t- child",
      parent: "10.",
    },
    {
      name: "bullet with extra spaces after the marker",
      doc: "-   abcd\n    - child",
      caretAfter: "-   ab",
      out: "-   ab\n- cd\n  - child",
      parent: "-",
    },
    {
      name: "space in the split tail adds marker padding",
      doc: "-   ab cd\n    - child",
      caretAfter: "-   ab",
      out: "-   ab\n-  cd\n   - child",
      parent: "-",
    },
    {
      name: "paragraph continuation line follows the split tail",
      doc: "9. abcd\n   more\n   - child",
      caretAfter: "9. ab",
      out: "9. ab\n10. cd\n    more\n    - child",
      parent: "10.",
    },
  ];

  for (const c of cases) {
    it(`${c.name}: child stays under the new item, one undo restores`, () => {
      const view = mount(c.doc, at(c.doc.indexOf(c.caretAfter) + c.caretAfter.length), {
        withHistory: true,
      });
      try {
        expect(parentMarkerOf(view, "child")).not.toBeNull();
        expect(continueListOnEnter(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(c.out);
        expect(parentMarkerOf(view, "child")).toBe(c.parent);
        expect(undo(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(c.doc);
      } finally {
        view.destroy();
      }
    });
  }

  // A bare marker owns only a block directly below it (CommonMark), so an empty
  // split tail must not leave the item's blank-separated body under a new bare
  // marker: the blank lines go above the new marker instead.
  it.each([
    ["9. a\n\n   - child", "9. a\n\n10. \n    - child", "10."],
    ["- a\n\n  - child", "- a\n\n- \n  - child", "-"],
  ])(
    "Enter at the end of %j keeps the blank-separated body under the new item",
    (doc, out, parent) => {
      const view = mount(doc, at(doc.indexOf("\n")));
      try {
        expect(continueListOnEnter(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(out);
        expect(view.state.selection.main.head).toBe(out.indexOf(" \n") + 1);
        expect(parentMarkOf(out, "child")).toBe(parent);
      } finally {
        view.destroy();
      }
    }
  );

  // Only ASCII spaces and tabs are blank: a U+00A0 tail is content, so it moves
  // to the new item (which then owns the blank-separated body as usual), and a
  // space/tab tail is carried onto the new bare line.
  it.each([
    // [doc, result, offset of the new item, caret, text the new item must hold];
    // the caret starts right after `a`.
    ["- a\u00a0", "- a\n- \u00a0", 4, 6, "\u00a0"],
    ["- a\u00a0\n\n  - child", "- a\n- \u00a0\n\n  - child", 4, 6, "child"],
    ["- a  ", "- a\n-   ", 4, 6, null],
    ["9. a \n\n   - child", "9. a\n\n10.  \n    - child", 6, 10, "child"],
  ] as const)("Enter after `a` in %j splits at the caret", (doc, out, newItem, caret, held) => {
    const view = mount(doc, at(doc.indexOf("a") + 1));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(out);
      expect(view.state.selection.main.head).toBe(caret);
      if (held !== null) {
        expect(itemAncestry(out, out.indexOf(held))).toContain(newItem);
      }
    } finally {
      view.destroy();
    }
  });

  // A checkbox-only item that owns no block exits, however the block after the
  // blank line is indented short of its content column. One that owns a block
  // continues: budget-miss suite, "checkbox-only task".
  it.each([
    ["- [ ] \n\npara", "\n\npara"],
    ["- [ ] \n\n> body", "\n\n> body"],
    ["  - [ ] \n\n  para", "\n\n  para"],
    ["- [ ] \n\n para", "\n\n para"],
  ])("Enter at the end of %j exits the empty task", (doc, out) => {
    const view = mount(doc, at(doc.indexOf("\n")));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(out);
    } finally {
      view.destroy();
    }
  });

  // Enter at a line end whose paragraph continues below (a lazy or an indented
  // line): the rest of the paragraph goes to the new item, its next line set to
  // the new content column. Pinned through the real Enter keymap.
  function enter(doc: string, caret: number): EditorView {
    const view = mount(doc, at(caret), { withKeymap: true, withHistory: true });
    runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      "editor"
    );
    return view;
  }

  it.each([
    // [doc, caret, result, caret after, text held, start of the item holding it, items per top list]
    ["- x\nbody", 3, "- x\n- \n  body", 6, "body", 4, [2]],
    ["- x\nbody\n- y", 3, "- x\n- \n  body\n- y", 6, "body", 4, [3]],
    ["- x\n      y", 3, "- x\n- \n  y", 6, "y", 4, [2]],
    ["- x  \nbody", 3, "- x\n-   \n  body", 6, "body", 4, [2]],
    ["9. x\nbody\n10. y", 4, "9. x\n10. \n    body\n11. y", 9, "body", 5, [3]],
    ["- x\n\tbody", 3, "- x\n- \n  body", 6, "body", 4, [2]],
    ["- p\n  - x\nbody\n  - q", 9, "- p\n  - x\n  - \n    body\n  - q", 14, "body", 12, [1]],
  ] as const)(
    "Enter in %j at %i gives the rest of the paragraph to the new item",
    (doc, caret, out, after, held, owner, counts) => {
      const view = enter(doc, caret);
      try {
        expect(view.state.doc.toString()).toBe(out);
        expect(view.state.selection.main.head).toBe(after);
        expect(blockOwner(out, held)).toEqual(["Paragraph", owner]);
        expect(topLevelItemCounts(out)).toEqual([...counts]);
      } finally {
        view.destroy();
      }
    }
  );

  it("nests the new item among the inner items (`- p` / `- x` / `- q`)", () => {
    const out = "- p\n  - x\n  - \n    body\n  - q";
    expect(itemAncestry(out, out.indexOf("q"))).toEqual([out.indexOf("- q"), 0]);
    expect(itemAncestry(out, out.indexOf("x"))).toEqual([6, 0]);
  });

  it("one undo restores the paragraph", () => {
    const view = enter("- x\nbody\n- y", 3);
    try {
      expect(view.state.doc.toString()).toBe("- x\n- \n  body\n- y");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- x\nbody\n- y");
    } finally {
      view.destroy();
    }
  });

  // Refused: the rest of the paragraph would not stay one Paragraph of the new
  // item (it starts a block once it opens an item, or a child list follows), so
  // Enter makes no edit and leaves the caret.
  it.each([
    ["- x\n[a]: b\nbody\n- z", 3],
    ["- x\n      # h\nbody", 3],
    ["1.   x\n         - y", 6],
    ["- x\n2. y", 3],
  ] as const)("Enter in %j at %i makes no edit", (doc, caret) => {
    const view = enter(doc, caret);
    try {
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(caret);
    } finally {
      view.destroy();
    }
  });
  // An indented continuation line is the item's own, so it moves under the new marker.
  it("moves an indented continuation line under the new item", () => {
    const view = mount("- x\n  body", at(3));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("- x\n- \n  body");
      expect(blockOwner(out, "body")).toEqual(["Paragraph", 4]);
    } finally {
      view.destroy();
    }
  });

  it("shifts the child below the gap when the marker widens (`9.` → `10.`)", () => {
    const doc = "9. x\n\n   - child";
    const view = mount(doc, at(doc.indexOf("x") + 1));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("9. x\n\n10. \n    - child");
      expect(view.state.selection.main.head).toBe(out.indexOf("10. ") + 4);
      expect(parentMarkOf(out, "child")).toBe("10.");
    } finally {
      view.destroy();
    }
  });

  it("does not shift a lazy-continuation line (not structurally the item's)", () => {
    const view = mount("9. abcd\nlazy", at(5));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("9. ab\n10. cd\nlazy");
    } finally {
      view.destroy();
    }
  });

  it("shifts the widened sibling's children alongside the split's (both corrections compose)", () => {
    const doc = "8. abcd\n   - x\n9. e\n   - y";
    const view = mount(doc, at(5));
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("8. ab\n9. cd\n   - x\n10. e\n    - y");
      expect(parentMarkerOf(view, "x")).toBe("9.");
      expect(parentMarkerOf(view, "y")).toBe("10.");
    } finally {
      view.destroy();
    }
  });

  it("keeps the child nested when a tab absorbs the sibling's marker widening", () => {
    const doc = "1. abcd\n9.\txyz\n\n\t   - child";
    const view = mount(doc, at("1. ab".length), { withHistory: true });
    try {
      expect(parentMarkerOf(view, "child")).toBe("9.");
      expect(continueListOnEnter(view)).toBe(true);
      expect(parentMarkerOf(view, "child")).toBe("10.");
      expect(view.state.doc.toString()).toBe("1. ab\n2. cd\n10.\txyz\n\n\t   - child");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("keeps both lines in the indented code block when renumbering a same-width marker", () => {
    const doc = "1. abcd\n2.     first\n       second";
    const view = mount(doc, at("1. ab".length), { withHistory: true });
    try {
      expect(continueListOnEnter(view)).toBe(true);
      const { state } = view;
      const output = state.doc.toString();
      expect(output).toBe("1. ab\n2. cd\n3.     first\n       second");
      const tree = ensureSyntaxTree(state, state.doc.length, 5000);
      let block = tree?.resolveInner(output.indexOf("second"), 1);
      while (block && block.name !== "CodeBlock") {
        block = block.parent ?? undefined;
      }
      expect(block && state.doc.sliceString(block.from, block.to)).toBe("first\n       second");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("keeps a child nested when a tab just past the boundary would widen", () => {
    const doc = "9. abcd\n\n   \t- child";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(parentMarkerOf(view, "child")).toBe("9.");
      expect(continueListOnEnter(view)).toBe(true);
      expect(parentMarkerOf(view, "child")).toBe("10.");
      expect(view.state.doc.toString()).toBe("9. ab\n10. cd\n\n     - child");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("preserves the tab inside fenced code when the split marker widens", () => {
    const doc = "9. abcd\n   ```\n   \treturn\n   ```";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.line(4).text).toBe("    \treturn");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("preserves the payload tab in a Python fence", () => {
    const doc = "9. abcd\n   ```python\n   \treturn\n   ```";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.line(4).text).toBe("    \treturn");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("keeps the grandchild under a nested marker followed by a tab", () => {
    const doc = "9. abcd\n      -\tx\n        - y";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(parentMarkerOf(view, "y")).toBe("-");
      expect(continueListOnEnter(view)).toBe(true);
      expect(parentMarkerOf(view, "y")).toBe("-");
      expect(view.state.doc.toString()).toBe("9. ab\n10. cd\n       - x\n         - y");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("preserves the payload tab on an HTML block continuation", () => {
    const doc = "9. abcd\n\n   <pre>\n   \tvalue\n   </pre>";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.line(5).text).toBe("    \tvalue");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("keeps HTML continuation lines inside the nested bullet", () => {
    const doc = "9. abcd\n      - <pre>\n    \tvalue\n        </pre>";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      expect(continueListOnEnter(view)).toBe(true);
      const { state } = view;
      const tree = ensureSyntaxTree(state, state.doc.length, 5000);
      const html = tree?.resolve(state.doc.toString().indexOf("value"), 1);
      expect(html?.name).toBe("HTMLBlock");
      expect(html?.parent?.name).toBe("ListItem");
      expect(html?.parent?.parent?.name).toBe("BulletList");
      expect(html?.to).toBe(state.doc.length);
      expect(state.doc.line(4).text).toBe("         value");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("keeps fenced code inside the nested bullet after a structural indent tab", () => {
    const doc = "9. abcd\n      - ```\n    \tvalue\n        ```";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    function codeText() {
      const { state } = view;
      const tree = ensureSyntaxTree(state, state.doc.length, 5000);
      expect(tree?.toString()).not.toContain("CodeBlock");
      const code = tree?.resolve(state.doc.toString().indexOf("value"), 1);
      expect(code?.name).toBe("CodeText");
      const fence = code?.parent;
      expect(fence?.name).toBe("FencedCode");
      expect(fence?.parent?.name).toBe("ListItem");
      expect(fence?.parent?.parent?.name).toBe("BulletList");
      expect(fence?.to).toBe(state.doc.length);
      return code && state.doc.sliceString(code.from, code.to);
    }
    try {
      const before = codeText();
      expect(before).toBe("value");
      expect(continueListOnEnter(view)).toBe(true);
      expect(codeText()).toBe(before);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("preserves a quoted code literal whose tab is partly quote padding", () => {
    const doc = "9. abcd\n   > ```python\n   >\t\treturn\n   > ```";
    const view = mount(doc, at("9. ab".length), { withHistory: true });
    try {
      // commonmark.js, not lezer's CodeText range: the first tab gives one
      // column to the quote and three to the code.
      const before = codeLiterals(doc);
      expect(before).toEqual(["   \treturn\n"]);
      expect(continueListOnEnter(view)).toBe(true);
      const after = view.state.doc.toString();
      expect(codeLiterals(after)).toEqual(before);
      expect(blockOwner(after, "```")).toEqual(["Blockquote", after.indexOf("10. cd")]);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("preserves a follower's quoted code literal when renumbering widens its marker", () => {
    const doc = "8. first\n9. second\n   > ~~~\n   >\t\tx\n   > ~~~";
    const view = mount(doc, at("8. fi".length));
    try {
      const before = codeLiterals(doc);
      expect(before).toEqual(["   \tx\n"]);
      expect(continueListOnEnter(view)).toBe(true);
      const after = view.state.doc.toString();
      expect(after).toContain("\n10. second\n");
      expect(codeLiterals(after)).toEqual(before);
      expect(blockOwner(after, "~~~")).toEqual(["Blockquote", after.indexOf("10. second")]);
    } finally {
      view.destroy();
    }
  });
});

describe("continueListOnEnter — empty marker line exits the list", () => {
  function expectExit(doc: string, caretLineNo: number, expected: string) {
    const view = caretAtEndOf(mount(doc, at(0)), caretLineNo);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.main.head).toBe(view.state.doc.line(caretLineNo).from);
    } finally {
      view.destroy();
    }
  }

  it("exits a bare bullet `- `", () => {
    expectExit("- ", 1, "");
  });

  it("exits a bare ordered `1. `", () => {
    expectExit("1. ", 1, "");
  });

  it("exits a content-less task marker `- [ ]`", () => {
    expectExit("- [ ]", 1, "");
  });

  it("exits a trailing-space empty task `- [ ] ` (a Task node)", () => {
    expectExit("- [ ] ", 1, "");
  });

  it("exits an empty checked task `- [x] `", () => {
    expectExit("- [x] ", 1, "");
  });

  it("exits a nested empty item, blanking only its line", () => {
    expectExit("- a\n  - ", 2, "- a\n");
  });

  it("is ONE undo step — undo restores the marker", () => {
    const view = caretAtEndOf(mount("- ", at(0), { withHistory: true }), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- ");
    } finally {
      view.destroy();
    }
  });
});

// A bare marker line whose item owns a body on the next lines is not an empty
// item: exiting would delete the marker and orphan the body. Enter continues the
// list from the marker-line end instead, through the WHOLE Enter stack — the
// upstream markdownKeymap Enter (insertNewlineContinueMarkup) deletes the marker
// line for these inputs, so Quoll must not fall through to it.
describe("continueListOnEnter — bare marker line that owns a body below", () => {
  function pressEnter(doc: string, caret: number, filler = ""): string {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    // A plain EditorView (not settledMount): with a large `filler` the initial
    // parse stops short of the caret, so listItemAt works on a tree cut at the
    // caret line — the partial-parse state the empty check must not trust.
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: filler + doc,
        extensions: [quollMarkdownLanguage(), listContinuationKeymap(), keymap.of(defaultKeymap)],
      }),
    });
    try {
      const head = filler.length + caret;
      // Build the caret-bounded tree with a generous budget so the handler's own
      // 50ms probe hits the cache: otherwise a loaded machine misses the budget,
      // Enter is delegated, and the test measures wall-clock instead of the contract.
      ensureSyntaxTree(view.state, view.state.doc.lineAt(head).to, 10_000);
      view.dispatch({ selection: EditorSelection.cursor(head) });
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      return view.state.doc.sliceString(filler.length);
    } finally {
      view.destroy();
    }
  }

  it.each([
    ["- \n  body", 2, "- \n- \n  body"],
    ["1.\n   body", 2, "1.\n2. \n   body"],
    ["-\n  text", 1, "-\n- \n  text"],
    ["- a\n-\n  text", 5, "- a\n-\n- \n  text"],
    ["-\n  - child", 1, "-\n- \n  - child"],
    ["- a\n-\n  ```\n  code\n  ```", 5, "- a\n-\n- \n  ```\n  code\n  ```"],
  ])("Enter on %j continues the list", (doc, caret, expected) => {
    expect(pressEnter(doc, caret)).toBe(expected);
  });

  // The caret may sit anywhere between the marker end and the line end: the
  // result is the line-end result (the new marker lands at the line end).
  // Upstream Enter strips the marker for these carets.
  it.each([
    ["- \n  body", 1, "- \n- \n  body"],
    ["1.  \n    body", 2, "1.  \n2. \n    body"],
    ["1.  \n    body", 3, "1.  \n2. \n    body"],
  ])("Enter on %j at caret %i in the marker padding continues the list", (doc, caret, expected) => {
    expect(pressEnter(doc, caret)).toBe(expected);
    expect(pressEnter(doc, doc.indexOf("\n"))).toBe(expected);
  });

  // A blank line BETWEEN two body paragraphs does not end the item (only one right
  // after the marker does), so widening `9.` shifts both, and they reparse under
  // the new item. Needs @lezer/markdown 1.8.3+ or 1.8.1 with Quoll's old patch (stock 1.8.1 ends it at the blank).
  it("shifts every paragraph of a multi-paragraph body when `9. ` widens", () => {
    const out = pressEnter("9. \n   first\n\n   second", 3);
    expect(out).toBe("9. \n10. \n    first\n\n    second");
    const reparsed = EditorState.create({ doc: out, extensions: [quollMarkdownLanguage()] });
    const tree = ensureSyntaxTree(reparsed, out.length, 10_000);
    let node = tree?.resolveInner(out.indexOf("second"), 1) ?? null;
    while (node !== null && node.name !== "ListItem") {
      node = node.parent;
    }
    expect(node?.from).toBe(out.indexOf("10."));
  });

  // No representable next marker (9-digit cap): consume Enter without an edit
  // rather than fall through to upstream, which strips the marker.
  it("consumes Enter on a 9-digit bare marker that owns a body", () => {
    const doc = "999999999.\n           body";
    expect(pressEnter(doc, 10)).toBe(doc);
  });

  // Only ASCII spaces and tabs make a line blank (as in Lezer and CommonMark): a
  // line of indentation + U+00A0 is paragraph text, so the item owns the body
  // below it. Enter continues, and the body — moved with the item when the
  // marker widens (`9.` → `10.`) — still belongs to the new item on reparse.
  it.each([
    ["8.\n   \u00a0\n   body", "8.\n9. \n   \u00a0\n   body"],
    ["9.\n   \u00a0\n   body", "9.\n10. \n    \u00a0\n    body"],
  ])("Enter on %j keeps the U+00A0 line and body in the list", (doc, expected) => {
    const out = pressEnter(doc, 2);
    expect(out).toBe(expected);
    const reparsed = EditorState.create({ doc: out, extensions: [quollMarkdownLanguage()] });
    const tree = ensureSyntaxTree(reparsed, out.length, 10_000);
    let node = tree?.resolveInner(out.indexOf("body"), 1) ?? null;
    while (node !== null && node.name !== "ListItem") {
      node = node.parent;
    }
    expect(node?.from).toBe(out.indexOf("\n") + 1);
  });

  it("keeps the marker when the tree is parsed only up to the caret line", () => {
    const filler = "para line of some text here\n\n".repeat(1000);
    expect(pressEnter("-\n  text", 1, filler)).toBe("-\n- \n  text");
  });

  it.each([
    ["- ", 2, ""],
    ["-", 1, ""],
    ["- \n- b", 2, "\n- b"],
    // A blank line right after a bare marker ends the item (CommonMark: a bare
    // item starts with at most one blank line), so the body below is a separate
    // paragraph and stays untouched. Continuing there would detach it as
    // indented code.
    ["9.\n\n   body", 2, "\n\n   body"],
    ["-\n\n  body", 1, "\n\n  body"],
  ])("a truly empty item %j still exits the list", (doc, caret, expected) => {
    expect(pressEnter(doc, caret)).toBe(expected);
  });
});

describe("continueListOnEnter — fall-through (returns false, doc unchanged)", () => {
  function expectNoop(doc: string, caret: number, opts?: { readOnly?: boolean }) {
    const view = mount(doc, at(caret), opts);
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  }

  it("plain paragraph", () => {
    expectNoop("just prose", 4);
  });

  it("inside a fenced code body", () => {
    const doc = "```\n- a\nmore";
    const view = mount(doc, at(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // on "- a"
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("a fence opener on the marker line (`- ```` caret at line end)", () => {
    const doc = "- ```";
    const view = caretAtEndOf(mount(doc, at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("a blockquote-wrapped fence opener (`- > ``` ` caret at line end)", () => {
    const doc = "- > ```";
    const view = caretAtEndOf(mount(doc, at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("caret inside leading frontmatter YAML sequence line", () => {
    const doc = "---\ntags:\n  - x\n---\n";
    const view = mount(doc, at(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) }); // on "  - x"
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  // Before the content but outside the marker and checkbox tokens. A caret inside
  // a token is consumed instead (budget-miss suite, "caret inside the list marker
  // or the checkbox").
  it.each([
    ["1. a", 0], // right before the marker
    ["  - a", 1], // in the indent
    ["- x", 1], // between the marker and the content
    ["- [x] a", 2], // between the marker and the checkbox
  ])("caret before the content of %j at %i, outside the tokens", (doc, caret) => {
    expectNoop(doc, caret);
  });

  it("read-only document", () => {
    expectNoop("- a", 3, { readOnly: true });
  });

  it("non-empty selection", () => {
    const view = mount("- a", EditorSelection.range(2, 3));
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe("- a");
    } finally {
      view.destroy();
    }
  });

  it("multi-cursor selection", () => {
    const view = mount("- a\n- b", EditorSelection.create([at(3), at(7)]));
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe("- a\n- b");
    } finally {
      view.destroy();
    }
  });

  it("a blockquote-prefixed list item (listItemAt probes `>`, resolves no ListItem)", () => {
    // Blockquoted lists are out of scope for both list keymaps: listItemAt probes
    // the line's first non-whitespace column (`>`), which resolves to the
    // Blockquote's QuoteMark, not a ListItem. The command defers to the default
    // Enter — a safe non-handling, never a corrupting edit.
    const doc = "> 1. a\n> 2. b";
    const view = caretAtEndOf(mount(doc, at(0)), 1);
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("a wrapped/loose body line (caret not on the marker line)", () => {
    // A loose list item with a body on a second line (blank-line-separated).
    const doc = "- a\n\n  b";
    const view = mount(doc, at(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) }); // on "  b"
    try {
      expect(continueListOnEnter(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });
});

describe("continueListOnEnter — history + keymap wiring", () => {
  it("is ONE undo step — a single undo reverts the continuation", () => {
    const view = caretAtEndOf(mount("- a", at(0), { withHistory: true }), 1);
    try {
      expect(continueListOnEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n- ");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a");
    } finally {
      view.destroy();
    }
  });

  it("Enter via runScopeHandlers continues a list item (keymap wires Enter)", () => {
    const view = caretAtEndOf(mount("- a", at(0), { withKeymap: true }), 1);
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        "editor"
      );
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n- ");
    } finally {
      view.destroy();
    }
  });

  it("Enter via runScopeHandlers is NOT handled in a plain paragraph (falls through)", () => {
    const view = mount("plain", at(3), { withKeymap: true });
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        "editor"
      );
      expect(handled).toBe(false);
      expect(view.state.doc.toString()).toBe("plain");
    } finally {
      view.destroy();
    }
  });

  it("exports exactly the command + the keymap factory", async () => {
    const mod = await import("../../../src/webview/cm/list/list-continuation-keymap.js");
    expect(Object.keys(mod).sort()).toEqual(["continueListOnEnter", "listContinuationKeymap"]);
  });
});
