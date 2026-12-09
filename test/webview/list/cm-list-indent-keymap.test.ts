// @vitest-environment happy-dom

import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type SelectionRange } from "@codemirror/state";
import { type EditorView, runScopeHandlers } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import {
  indentListItem,
  listIndentKeymap,
  outdentListItem,
} from "../../../src/webview/cm/list/list-indent-keymap.js";
import {
  blockOwner,
  codeLiterals,
  itemAncestry,
  parentMarkOf,
  topLevelListCount,
} from "../helpers/list-structure.js";
import { settledMount, settledView } from "../helpers/settled-view.js";

function mount(
  doc: string,
  selection: EditorSelection | SelectionRange,
  opts: { readOnly?: boolean; tabSize?: number } = {}
): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection,
    extensions: [
      markdown({ base: markdownLanguage }),
      EditorState.readOnly.of(opts.readOnly ?? false),
      ...(opts.tabSize === undefined ? [] : [EditorState.tabSize.of(opts.tabSize)]),
    ],
  });
  return settledMount({ state, parent });
}

function at(view: EditorView, n: number, col = 0): EditorSelection | SelectionRange {
  const line = view.state.doc.line(n);
  return EditorSelection.cursor(Math.min(line.from + col, line.to));
}

// Number of `ListItem` ancestors of line `n`'s first non-whitespace position —
// the item's nesting depth. Re-parses first (the command's dispatch changed the
// doc). Pins ACTUAL structural nesting, not just the whitespace (Codex #2).
function itemDepth(view: EditorView, n: number): number {
  settledView(view);
  const line = view.state.doc.line(n);
  const wsLen = line.text.length - line.text.trimStart().length;
  let node: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(view.state).resolveInner(
    line.from + wsLen,
    1
  );
  let depth = 0;
  while (node !== null) {
    if (node.name === "ListItem") {
      depth++;
    }
    node = node.parent;
  }
  return depth;
}

describe("indentListItem", () => {
  it("Tab nests a bullet under a preceding ordered item at its content column", () => {
    const view = mount("1. test\n2. test\n- ddd\n3. ddd", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 3, 1) }); // caret in "- ddd"
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. test\n2. test\n   - ddd\n3. ddd");
      expect(itemDepth(view, 3)).toBe(2);
      expect(itemDepth(view, 4)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  it("nests a bullet under its preceding sibling (2-space marker) — depth 1→2", () => {
    const view = mount("- A\n- B\n- C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(itemDepth(view, 2)).toBe(1); // B starts top-level
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n  - B\n- C");
      expect(itemDepth(view, 2)).toBe(2); // B is now nested under A
    } finally {
      view.destroy();
    }
  });

  it("nests an ordered item by the marker width (3 spaces), resetting to 1 + healing the vacated run", () => {
    const view = mount("1. A\n2. B\n3. C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 3) });
    try {
      expect(indentListItem(view)).toBe(true);
      // 3 spaces — the ONLY indent that parses as nested under "1. A". The new
      // nested run resets to 1 (Notion-style) and the vacated outer run closes
      // its gap (3. C → 2. C), leaving no stale ordinal.
      expect(view.state.doc.toString()).toBe("1. A\n   1. B\n2. C");
      expect(itemDepth(view, 2)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("nests a GFM task-list item under its preceding task sibling", () => {
    const view = mount("- [ ] A\n- [ ] B", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 6) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [ ] A\n  - [ ] B");
      expect(itemDepth(view, 2)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("carries nested children along (uniform subtree shift)", () => {
    const view = mount("- A\n- B\n  - C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n  - B\n    - C");
      expect(itemDepth(view, 2)).toBe(2); // B nested under A
      expect(itemDepth(view, 3)).toBe(3); // C still one deeper than B
    } finally {
      view.destroy();
    }
  });

  it("nests when the caret is at END of the item line (side-forward misresolve guard)", () => {
    const view = mount("- A\n- B", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n  - B");
    } finally {
      view.destroy();
    }
  });

  it("skips a whitespace-only interior line of a loose item", () => {
    const view = mount("- A\n- B\n   \n  more", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.line(2).text).toBe("  - B");
      expect(view.state.doc.line(3).text).toBe("   "); // untouched
      expect(view.state.doc.line(4).text).toBe("    more");
    } finally {
      view.destroy();
    }
  });

  it("is a no-op (returns true) on the FIRST item — nothing to nest under", () => {
    const view = mount("- A\n- B", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 1, 2) });
    try {
      expect(indentListItem(view)).toBe(true); // swallowed, no focus escape
      expect(view.state.doc.toString()).toBe("- A\n- B"); // unchanged
    } finally {
      view.destroy();
    }
  });

  it("is a no-op (returns true) in a plain paragraph — swallowed, focus does not escape", () => {
    const view = mount("just a paragraph", EditorSelection.cursor(4));
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("just a paragraph");
    } finally {
      view.destroy();
    }
  });

  it("is a no-op (returns true) inside a fenced code block, even nested in a list", () => {
    const doc = "- A\n  ```\n  code\n  ```";
    const view = mount(doc, EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).from) }); // leading spaces of fence
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("returns false on a read-only doc (view-mode focus nav)", () => {
    const view = mount("- A\n- B", EditorSelection.cursor(0), { readOnly: true });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(false);
      expect(view.state.doc.toString()).toBe("- A\n- B");
    } finally {
      view.destroy();
    }
  });

  // (a) heals a broken 2-space nested item: only the marker line moves to col 3;
  //     the lazy tail (flush-left "3. ddd\n4. ddd") is NOT dragged.
  it("(a) heals a broken 2-space doc — only the marker line shifts, lazy tail stays", () => {
    const view = mount("1. a\n2. b\n  - ddd\n3. ddd\n4. ddd", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 3, 3) }); // caret in "  - ddd"
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. a\n2. b\n   - ddd\n3. ddd\n4. ddd");
      expect(itemDepth(view, 3)).toBe(2); // "- ddd" nested under "2. b"
      expect(itemDepth(view, 4)).toBe(1); // "3. ddd" a top-level sibling again
      expect(itemDepth(view, 5)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (b) joining an EXISTING nested run adopts its style + continues numbering.
  it("(b) Tab joining an existing nested ordered run continues its numbering", () => {
    const view = mount("1. p\n   1. a\n2. b\n3. c", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 3, 3) }); // caret in "2. b"
    try {
      expect(indentListItem(view)).toBe(true);
      // "2. b" joins the "1. a" child run as "2. b" at col 3; vacated "3. c" → "2. c".
      expect(view.state.doc.toString()).toBe("1. p\n   1. a\n   2. b\n2. c");
      expect(itemDepth(view, 3)).toBe(2);
      expect(itemDepth(view, 4)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (c) a NEW nested ordered run restarts at 1 and renumbers the vacated outer run.
  it("(c) Tab starting a new nested ordered run resets to 1 + renumbers vacated run", () => {
    const view = mount("1. A\n2. B\n3. C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 3) }); // caret in "2. B"
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. A\n   1. B\n2. C");
      expect(itemDepth(view, 2)).toBe(2);
      expect(itemDepth(view, 3)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (d) empty-item parent fallback: contentColumnOf falls back to markCol +
  //     markerLen + 1 for the empty "2. ", so the bullet nests to col 3.
  it("(d) nests under an EMPTY ordered parent at markCol + markerLen + 1", () => {
    const view = mount("2. \n- x", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 1) }); // caret in "- x"
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("2. \n   - x");
      expect(itemDepth(view, 2)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  // (codex) a `0.`-based run must never renumber a follower to a negative
  //     marker: indenting the middle of "0. A/0. B/0. C" drives the vacated-run
  //     delta to -1, so a naked (lower-bound-free) renumber would emit "-1. C"
  //     (which ORDERED_RE rejects = corrupt Markdown). orderedShape fails the
  //     whole renumber closed instead.
  it("(codex) indenting a 0.-based run never emits a negative marker", () => {
    const view = mount("0. A\n0. B\n0. C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 3) }); // caret in the middle "0. B"
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).not.toContain("-1.");
      // The vacated-run renumber fails closed (negative follower), so "0. C"
      // is left untouched — B still nests, but no corrupt marker is produced.
      expect(view.state.doc.toString()).not.toContain("-1");
    } finally {
      view.destroy();
    }
  });

  // (codex-0) the DISCRIMINATING case for orderedShape's lower bound: `0.` is a
  //     VALID CommonMark ordered start, so a vacated-run renumber whose correct
  //     target is 0 must fire (not fail closed like the negative case above).
  //     Indenting the middle "1. b" of "2. a/1. b/1. c" drives the follower
  //     "1. c" by delta -1 to a legitimate "0. c". A `>= 1` bound over-rejects
  //     this and leaves the run stale ("1. c"); `>= 0` renumbers it correctly.
  it("(codex-0) indenting a 1.-follower run renumbers a legitimate 0. follower (not stale)", () => {
    const view = mount("2. a\n1. b\n1. c\n", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).from + 1) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("2. a\n   1. b\n0. c\n");
    } finally {
      view.destroy();
    }
  });

  // (e) non-contiguous parent (Paragraph, List, Paragraph): the parent's tail is
  //     a Paragraph, not the earlier child list → a NEW nested run (does NOT
  //     continue the earlier child run's numbering).
  it("(e) non-contiguous parent (list then paragraph) starts a NEW nested run", () => {
    const view = mount("1. p\n\n   - a\n\n   tail\n2. b\n3. c", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 6, 3) }); // caret in "2. b"
    try {
      expect(indentListItem(view)).toBe(true);
      // "2. b" starts a NEW ordered run reset to 1 after "tail"; "3. c" → "2. c".
      expect(view.state.doc.toString()).toBe("1. p\n\n   - a\n\n   tail\n   1. b\n2. c");
      expect(itemDepth(view, 6)).toBe(2);
      expect(itemDepth(view, 7)).toBe(1);
    } finally {
      view.destroy();
    }
  });
});

describe("outdentListItem", () => {
  it("promotes a nested bullet to its parent's level — depth 2→1", () => {
    const view = mount("- A\n  - B", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(itemDepth(view, 2)).toBe(2);
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n- B");
      expect(itemDepth(view, 2)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  it("carries deeper children along on outdent", () => {
    const view = mount("- A\n  - B\n    - C", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n- B\n  - C");
      expect(itemDepth(view, 2)).toBe(1);
      expect(itemDepth(view, 3)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("outdent adopts ordered marker + renumbers: nested bullet -> next number", () => {
    const view = mount("1. test\n2. test\n   - ddd\n3. ddd", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 3, 5) }); // caret in "   - ddd"
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. test\n2. test\n3. ddd\n4. ddd");
      expect(itemDepth(view, 3)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  it("is a no-op (returns true) on a top-level item — nothing to promote to", () => {
    const view = mount("- A\n- B", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n- B");
    } finally {
      view.destroy();
    }
  });

  // (a) delimiter preserved on adoption
  it("(a) adopts the parent's `)` delimiter, not `.`", () => {
    const view = mount("1) a\n   - b\n2) c", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 5) }); // caret in "   - b"
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1) a\n2) b\n3) c");
      expect(itemDepth(view, 2)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (b) empty-item task-ness adoption (user Case 1) under a task parent
  it("(b) empty item adopts the task parent's `[ ] `", () => {
    const view = mount("- [ ] aaa\n  - bbb\n  - ", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) }); // empty "  - "
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [ ] aaa\n  - bbb\n- [ ] ");
      expect(itemDepth(view, 3)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (c) checked predecessor still yields an UNCHECKED continuation
  it("(c) empty item under a CHECKED task parent adopts `[ ] ` (unchecked)", () => {
    const view = mount("- [x] aaa\n  - ", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- [x] aaa\n- [ ] ");
    } finally {
      view.destroy();
    }
  });

  // (d) ordered-task empty adoption (needs a preceding sibling — parser note)
  it("(d) empty item adopts an ordered task parent's next-number + `[ ] `", () => {
    const view = mount("3. [x] aaa\n   - bbb\n   - ", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) }); // empty "   - "
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("3. [x] aaa\n   - bbb\n4. [ ] ");
    } finally {
      view.destroy();
    }
  });

  // (e) deliberate checkbox-drop: empty task under a PLAIN bullet
  it("(e) empty task under a plain bullet drops the checkbox", () => {
    const view = mount("- p\n  - [ ] ", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // "  - [ ] "
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- p\n- ");
    } finally {
      view.destroy();
    }
  });

  // (f) non-empty task: checkbox bytes untouched (marker KIND only)
  it("(f) non-empty task preserves its checkbox on ordered adoption", () => {
    const view = mount("2. x\n   - [ ] t", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // in "   - [ ] t"
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("2. x\n3. [ ] t");
      expect(itemDepth(view, 2)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (g) forced-children: the item's OLD following siblings become its children
  it("(g) forced children re-home under the promoted item; run renumbers", () => {
    const view = mount("1. p\n   - a\n   - b\n2. c", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 5) }); // caret in "   - a"
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. p\n2. a\n   - b\n3. c");
      expect(itemDepth(view, 2)).toBe(1); // a promoted to top level
      expect(itemDepth(view, 3)).toBe(2); // b now a's child
    } finally {
      view.destroy();
    }
  });

  // (h) multi-digit: promoted item's own nested children re-anchor to the
  //     +1-wide content column (`10.` marker is 3 bytes → content col 3 + 1).
  it("(h) multi-digit adoption re-indents the promoted item's own children", () => {
    // parent "9. p" → adopted "10." (parentNumber+1). The nested bullet has an
    // own child that must move from content col 2 to content col 4 (`10. ` = 4).
    const view = mount("9. p\n   - a\n     - kid\n10. q", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 5) }); // caret in "   - a"
    try {
      expect(outdentListItem(view)).toBe(true);
      // "- a" adopts "10." (col 0), its "     - kid" child re-anchors to col 4;
      // old "10. q" renumbers to "11. q".
      expect(view.state.doc.toString()).toBe("9. p\n10. a\n    - kid\n11. q");
    } finally {
      view.destroy();
    }
  });

  // (i) ordered forced-children crossing a digit-width boundary: the forced
  //     child is re-homed under the adopted item and renumbered.
  it("(i) ordered forced child with a width-crossing renumber is re-homed", () => {
    // "1. p" has nested ordered children "9." and "10.". Outdent "9." → it adopts
    // "2." at top level; the following sibling "10." becomes its only child,
    // renumbered to "1." (width 3→2).
    const doc = "1. p\n   9. a\n   10. b\n2. c";
    const view = mount(doc, EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 6) }); // caret in "   9. a"
    try {
      expect(outdentListItem(view)).toBe(true);
      // "9. a" → "2. a" at top (col 0); "10. b" → child "1. b" at content col 3.
      expect(view.state.doc.toString()).toBe("1. p\n2. a\n   1. b\n3. c");
    } finally {
      view.destroy();
    }
  });

  // (j) combined adversarial: the moved item's OWN child + an ordered forced
  //     child + a destination renumber all land in one plan.
  it("(j) combined: own child + ordered forced child + destination renumber", () => {
    // parent "9. p" (the promoted "1. a" adopts "10.", widening its marker).
    // moved item "1. a" has own child "      - kid"; ordered forced sibling
    // "9. b" becomes child "1. b". Both children re-anchor to the wider marker;
    // dest "10. z" → "11. z" at the same width.
    const doc = "9. p\n   1. a\n      - kid\n   9. b\n10. z";
    const view = mount(doc, EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 6) }); // caret in "   1. a"
    try {
      expect(outdentListItem(view)).toBe(true);
      // "1. a" → "10. a" (col 0). own "- kid" → content col 4. forced "9. b" →
      // child "1. b" at content col 4. dest "10. z" → "11. z".
      expect(view.state.doc.toString()).toBe("9. p\n10. a\n    - kid\n    1. b\n11. z");
    } finally {
      view.destroy();
    }
  });

  // (k) caret placement after an empty-item outdent (ready to type)
  it("(k) empty-item outdent leaves the caret right after the synthesized marker", () => {
    const view = mount("- [ ] aaa\n  - bbb\n  - ", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) });
    try {
      expect(outdentListItem(view)).toBe(true);
      // doc is "- [ ] aaa\n  - bbb\n- [ ] "; caret sits at end (after "- [ ] ").
      expect(view.state.selection.main.head).toBe(view.state.doc.length);
    } finally {
      view.destroy();
    }
  });

  // (fable-1) empty-item outdent with TAB indent at EOF: the caret must be
  //     derived from CHARS removed, not the column count. With a surviving tab
  //     (1 char = tabSize columns) a column-based caret overshoots the
  //     shortened line -> view.dispatch throws RangeError -> applyShift swallows
  //     it -> the WHOLE outdent is silently lost. Chars-removed keeps it in range.
  it("(fable-1) empty item under TAB indent at EOF outdents without a RangeError", () => {
    const view = mount("- a\n\t- b\n\t\t- ", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(3).to) }); // empty "\t\t- "
    try {
      expect(outdentListItem(view)).toBe(true);
      // The outdent COMPOSED (not swallowed): the empty item promoted one level,
      // its tab collapsing to a single one under "- b".
      expect(view.state.doc.toString()).toBe("- a\n\t- b\n\t- ");
      // Caret sits exactly at the end of the outdented empty line — directly
      // after the synthesized "- " marker on the tab-collapsed line 3. Pinning
      // the EXACT column (not just "in range") is what catches a caret parked
      // before the marker on a tab line, where surviving chars != columns.
      expect(view.state.selection.main.head).toBe(view.state.doc.line(3).to);
    } finally {
      view.destroy();
    }
  });

  // (fable-2) aligned-gap (gap 2) non-empty outdent: promotedContentCol must use
  //     the item's REAL marker->content gap, not a hard-coded 1. A forced child
  //     at the true content column would otherwise fail to nest and the outer
  //     run corrupts to 1,2,1,3.
  it("(fable-2) aligned-gap outdent nests the forced child; outer run stays intact", () => {
    const view = mount("1. p\n   1.  a\n   2. b\n2. q", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 7) }); // caret in "   1.  a" (gap 2)
    try {
      expect(outdentListItem(view)).toBe(true);
      // "1.  a" promotes to "2.  a" (gap 2 preserved -> content col 4); forced
      // "2. b" nests as its child "1. b" at col 4; dest "2. q" -> "3. q". Outer
      // run is 1,2,3 — NOT 1,2,1,3 (the hard-coded gap-1 bug parked the child at
      // col 3 < 4, so it stayed top-level and the run corrupted).
      expect(view.state.doc.toString()).toBe("1. p\n2.  a\n    1. b\n3. q");
      expect(itemDepth(view, 2)).toBe(1);
      expect(itemDepth(view, 3)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  // (test-analyzer-1) empty item WITH forced children: marker synthesis +
  //     re-homed forced children must compose, and the caret lands after the
  //     synthesized marker.
  it("(test-analyzer-1) empty item with forced children composes; caret after marker", () => {
    const view = mount("- p\n  - \n  - b\n  - c", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // empty "  - "
    try {
      expect(outdentListItem(view)).toBe(true);
      // The empty item promotes to top level "- "; "b" and "c" become its
      // forced children at content col 2.
      expect(view.state.doc.toString()).toBe("- p\n- \n  - b\n  - c");
      expect(itemDepth(view, 2)).toBe(1);
      expect(itemDepth(view, 3)).toBe(2);
      // Caret right after the synthesized "- " on line 2.
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
    } finally {
      view.destroy();
    }
  });

  // (test-analyzer-2) empty item under an ORDERED parent: the empty-path caret
  //     synthesis and the destination renumber fire in the SAME transaction.
  //     Existing empty-item + destination-renumber coverage uses BULLET parents
  //     (no renumber path). Here the empty child "2." under "1. p" promotes to
  //     the parent's next ordered sibling "2. ", and the parent's following
  //     top-level sibling "2. q" renumbers to "3. q". Pins that the ordered
  //     destination run renumbers AND the caret coordinate survives the renumber
  //     insert (disjoint spans compose correctly).
  //     (An empty BULLET child "- " here mis-parses as a setext underline under
  //     the "1. p" paragraph, so the fixture uses an ordered empty child.)
  it("(test-analyzer-2) empty item under an ordered parent renumbers the destination run", () => {
    const view = mount("1. p\n   2. \n2. q", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // empty "   2. "
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("1. p\n2. \n3. q");
      // Caret right after the synthesized "2. " on line 2.
      expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
    } finally {
      view.destroy();
    }
  });

  // (test-analyzer-3) tab-indented nested item outdent: a tab that ends exactly
  //     at the item's marker column is removed whole when the destination is
  //     column 0 (the straddling case lives in "across tab-indented lines").
  it("(test-analyzer-3) tab-indented nested item outdents by whole-tab removal", () => {
    const view = mount("- A\n\t- B", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) }); // in "\t- B"
    try {
      expect(outdentListItem(view)).toBe(true);
      // "\t- B" promotes to top level "- B": the whole leading tab is removed.
      expect(view.state.doc.toString()).toBe("- A\n- B");
      expect(itemDepth(view, 2)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // (disjointness) A forced child that is re-homed AND renumbered with a width
  //     CROSS (10. -> 1., 3 bytes -> 2) must come out with the right marker and
  //     ownership; exact doc-string equality pins the result.
  it("(disjointness) width-crossing forced child is renumbered and re-homed", () => {
    const view = mount("1. p\n   9. a\n   10. b\n2. c", EditorSelection.cursor(0));
    view.dispatch({ selection: at(view, 2, 6) }); // caret in "   9. a"
    try {
      expect(outdentListItem(view)).toBe(true);
      // "9. a" -> "2. a" at top; forced "10. b" (3 bytes) renumbers to child
      // "1. b" (2 bytes, a width CROSS) under it at content col 3.
      // dest "2. c" -> "3. c".
      expect(view.state.doc.toString()).toBe("1. p\n2. a\n   1. b\n3. c");
      expect(itemDepth(view, 3)).toBe(2); // "1. b" nested under "2. a"
    } finally {
      view.destroy();
    }
  });

  // A bare marker line that owns a body below is not an empty item: the body
  // must shift with the marker, or it stays at its old column and re-parses as
  // an indented code block / a stray child.
  it.each([
    ["- p\n    -\n      text", "- p\n-\n  text"],
    ["- p\n  -\n    - child\n  - sib", "- p\n-\n  - child\n  - sib"],
  ])("outdents a bare-marker item together with its body (%j)", (doc, expected) => {
    const view = mount(doc, EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).to) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
    } finally {
      view.destroy();
    }
  });

  it("returns true (swallow) in a plain paragraph", () => {
    const view = mount("paragraph", EditorSelection.cursor(3));
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("paragraph");
    } finally {
      view.destroy();
    }
  });
});

// The planners shift a line at its column BOUNDARY (the marker column for a
// marker line, the old content column for a body line), not at the line start:
// spaces prepended before a tab are absorbed by its tab stop, and a tab that
// straddles the target column must be split, not dropped whole.
describe("indent / outdent across tab-indented lines", () => {
  it("Tab nests an item whose marker line is tab-indented", () => {
    const view = mount("- outer\n  1. A\n\t2. B\n  3. C", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 3, 4) }); // in "\t2. B"
    try {
      expect(itemDepth(view, 3)).toBe(2); // B starts as A's sibling
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- outer\n  1. A\n\t 1. B\n  2. C");
      expect(itemDepth(view, 3)).toBe(3); // B is now A's child
      expect(itemDepth(view, 4)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab splits a tab that straddles the destination column", () => {
    const view = mount("- outer\n  - A\n\t- B", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 3, 3) }); // in "\t- B"
    try {
      expect(itemDepth(view, 3)).toBe(3);
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- outer\n  - A\n  - B");
      expect(itemDepth(view, 3)).toBe(2); // A's sibling, not a top-level item
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab on an empty item under a straddling tab keeps the caret after the marker", () => {
    const view = mount("- outer\n  - A\n\t- ", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 3, 3) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- outer\n  - A\n  - ");
      expect(view.state.selection.main.head).toBe(view.state.doc.line(3).to);
    } finally {
      view.destroy();
    }
  });

  it("Tab leaves the code bytes of a fenced block in the item untouched", () => {
    const doc = "- A\n-   B\n\n\t```\n\t\tx\n\t```";
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 5) }); // in "-   B"
    try {
      expect(indentListItem(view)).toBe(true);
      // Only the container indentation before column 4 moves; the code line's
      // own tab after it is kept byte-for-byte.
      expect(view.state.doc.toString()).toBe("- A\n  -   B\n\n\t  ```\n\t  \tx\n\t  ```");
      expect(itemDepth(view, 2)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("Tab moves a body line whose tab straddles the old content column", () => {
    const view = mount("- A\n- B\n\n\t  body", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      // The tab ends past the old content column (2), so the added columns go
      // after it: the body keeps its indented-code offset from the new column.
      expect(view.state.doc.toString()).toBe("- A\n  - B\n\n        body");
      settledView(view);
      const body = view.state.doc.line(4);
      const node = syntaxTree(view.state).resolveInner(body.to - 1, -1);
      expect(node.name).toBe("CodeText");
    } finally {
      view.destroy();
    }
  });

  it("Tab keeps a fenced code line's content width when its tab straddles the fence indent", () => {
    const view = mount("- A\n- B\n\n\t ~~~\n\t\tx\n\t ~~~", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      // Fence moves 5 -> 7; the code line moves with it so `x` stays 3 columns
      // right of the fence (the literal stays "   x").
      expect(view.state.doc.toString()).toBe("- A\n  - B\n\n       ~~~\n          x\n       ~~~");
      expect(itemDepth(view, 5)).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("Tab keeps a tab in a quoted fenced code line whose quote sits left of the fence's", () => {
    const view = mount("- A\n- B\n   > ~~~\n  > \tx\n   > ~~~", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      // The tab is code content (the quote prefix is not fence indent): it must
      // not be expanded to spaces.
      expect(view.state.doc.line(4).text).toContain("\tx");
    } finally {
      view.destroy();
    }
  });

  // The node at line `n`'s first non-whitespace char, after a re-parse.
  function nodeAtText(view: EditorView, n: number): string {
    settledView(view);
    const line = view.state.doc.line(n);
    const ws = line.text.length - line.text.trimStart().length;
    return syntaxTree(view.state).resolveInner(line.from + ws, 1).name;
  }

  // A tab right after `>` is partly quote padding: CommonMark consumes one
  // column of it and keeps the rest of its width as code spaces, so the tab
  // must keep its width, not its byte. A tab past the padding is code content
  // and stays a byte (`> \tx`, #582). Judged by commonmark.js's literal,
  // which lezer's CodeText range does not show.
  describe.each([
    ["  > \tx", "    > \tx"],
    ["  >\tx", "    >\tx"],
    ["  >\t\tx", "    >\t\tx"],
  ])("a quoted fence's code line %j keeps its code literal", (outer, inner) => {
    const fence = (indent: string, body: string) => `${indent}> ~~~\n${body}\n${indent}> ~~~`;

    it("on Tab", () => {
      const doc = `- A\n- B\n\n${fence("  ", outer)}`;
      const before = codeLiterals(doc);
      expect(before).toHaveLength(1);
      const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
      view.dispatch({ selection: at(view, 2, 2) });
      try {
        expect(indentListItem(view)).toBe(true);
        expect(itemDepth(view, 2)).toBe(2);
        const after = view.state.doc.toString();
        expect(codeLiterals(after)).toEqual(before);
        expect(blockOwner(after, "~~~")).toEqual(["Blockquote", after.indexOf("- B")]);
      } finally {
        view.destroy();
      }
    });

    it("on Shift-Tab", () => {
      const doc = `- A\n  - B\n\n${fence("    ", inner)}`;
      const before = codeLiterals(doc);
      expect(before).toHaveLength(1);
      const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
      view.dispatch({ selection: at(view, 2, 4) });
      try {
        expect(outdentListItem(view)).toBe(true);
        expect(itemDepth(view, 2)).toBe(1);
        const after = view.state.doc.toString();
        expect(codeLiterals(after)).toEqual(before);
        expect(blockOwner(after, "~~~")).toEqual(["Blockquote", after.indexOf("- B")]);
      } finally {
        view.destroy();
      }
    });
  });

  // Shift-Tab then Tab on B, with the code literal and line `n`'s CodeText
  // checked after each step:
  // - quoted, no fence indent: `\t~~~` is a closing-fence run that stays code
  //   while 4+ columns past the quote's content; shifted with its byte kept it
  //   still clears that, so the byte stays;
  // - quoted, one column of fence indent: CommonMark strips that column from
  //   the tab, so the tab keeps its width (the quote-relative fence indent);
  // - unquoted: the same threshold against the item's content column;
  // - a list inside a quote whose `>` sits at another column on the opener:
  //   columns are read through the container chain on each line.
  it.each([
    ["- A\n  - B\n\n    > ~~~\n    >\t\t~~~\n    > x\n    > ~~~", "  \t~~~\nx\n", 5],
    ["- A\n  - B\n\n    >  ~~~\n    > \t  ~~~\n    > x\n    >  ~~~", "   ~~~\nx\n", 5],
    ["- A\n  - B\n\n    >  ~~~\n    > \tx\n    >  ~~~", " x\n", 5],
    ["- A\n  - B\n\n    ~~~\n    \t\t~~~\n    x\n    ~~~", "\t\t~~~\nx\n", 5],
    [
      "- A\n  - B\n\n    > - a\n     >     ~~~\n    >     \tx\n    >     y\n     >     ~~~",
      "\tx\ny\n",
      6,
    ],
    [
      "- A\n  - B\n\n    > - a\n    >    ~~~\n     >   \t  ~~~\n     >    y\n    >    ~~~",
      "    ~~~\ny\n",
      6,
    ],
  ])("Shift-Tab and Tab keep a code line's literal in %j", (doc, literal, n) => {
    expect(codeLiterals(doc)).toEqual([literal]);
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    const codeNode = () => {
      settledView(view);
      return syntaxTree(view.state).resolveInner(view.state.doc.line(n).to - 1, 1).name;
    };
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(1);
      expect(codeLiterals(view.state.doc.toString())).toEqual([literal]);
      expect(codeNode()).toBe("CodeText");
      view.dispatch({ selection: at(view, 2, 2) });
      expect(indentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(2);
      expect(codeLiterals(view.state.doc.toString())).toEqual([literal]);
      expect(codeNode()).toBe("CodeText");
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab measures a fence under a deep item chain without recursing per item", () => {
    // An item's content column is read off its nearest quote (here the
    // document); recursing through each parent item on two lines would cost
    // 2^40 for 40 nested items and hang here.
    const depth = 40;
    const items = Array.from({ length: depth }, (_, k) => `${" ".repeat(4 + 2 * k)}- c${k}`);
    const pad = " ".repeat(6 + 2 * (depth - 1));
    const doc = `- A\n  - B\n${items.join("\n")}\n${pad}~~~\n${pad}\tx\n${pad}~~~`;
    const before = codeLiterals(doc);
    expect(before).toEqual(["\tx\n"]);
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(1);
      expect(codeLiterals(view.state.doc.toString())).toEqual(before);
    } finally {
      view.destroy();
    }
  });

  it("Tab then Shift-Tab keep the literal of a quoted fence indented past its quote padding", () => {
    // The fence sits 2 columns past the quote content, and CommonMark strips
    // those 2 columns from each code line: `> \tx` reads as 2 spaces + `x`.
    // The tab's width is that measured indent, so it must keep its columns
    // (not its byte) when the shift moves its tab stop.
    const doc = "- A\n- B\n\n  >   ~~~\n  > \tx\n  >   ~~~";
    expect(codeLiterals(doc)).toEqual(["  x\n"]);
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(2);
      expect(codeLiterals(view.state.doc.toString())).toEqual(["  x\n"]);
      view.dispatch({ selection: at(view, 2, 4) });
      expect(outdentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(1);
      expect(codeLiterals(view.state.doc.toString())).toEqual(["  x\n"]);
    } finally {
      view.destroy();
    }
  });

  // The padding tab leaves 3 columns, so `~~~` sits 5 columns past the quote
  // content: an opener-shaped line that is indented code, to lezer as to
  // CommonMark (in the second doc the backtick fence closes it). Indented
  // code is not a fence, so its tabs keep their width.
  it.each([
    ["- A\n- B\n\n  >\n   >\t  ~~~\n  >     \tx\n  >     ~~~", [" ~~~\n\tx\n~~~\n"]],
    ["- A\n- B\n\n  >\n   >\t  ~~~\n  > ```\n  > \tx\n  > ```", [" ~~~\n", "\tx\n"]],
    ["- A\n- B\n\n  >\n   >\t  ~~~\n  > \t  ~~~", [" ~~~\n  ~~~\n"]],
  ])(
    "Tab keeps the literals of quoted indented code that looks like a fence opener: %j",
    (doc, literals) => {
      expect(codeLiterals(doc)).toEqual(literals);
      const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
      view.dispatch({ selection: at(view, 2, 2) });
      try {
        expect(indentListItem(view)).toBe(true);
        expect(itemDepth(view, 2)).toBe(2);
        expect(codeLiterals(view.state.doc.toString())).toEqual(literals);
      } finally {
        view.destroy();
      }
    }
  );

  // A continuation `>` followed by a tab: CommonMark takes one column of the
  // tab as quote padding and leaves the rest as indentation. In the first pair
  // that makes the `~~~` line code 4 columns deep (not a closing fence), so
  // `\tx` stays code; in the second it makes the `~~~` opener indented code,
  // whose 4 columns the next line's tab supplies.
  it.each([
    ["Tab", "- A\n- B\n\n  > ~~~\n   >\t ~~~\n  > \tx\n  > ~~~", ["    ~~~\n\tx\n"], 2],
    [
      "Shift-Tab",
      "- A\n  - B\n\n    > ~~~\n       >\t ~~~\n      > \tx\n    > ~~~",
      ["    ~~~\n\tx\n"],
      1,
    ],
    ["Tab", "- A\n- B\n\n  >\n   >\t  ~~~\n  > \tx\n  >     ~~~", [" ~~~\nx\n~~~\n"], 2],
    [
      "Shift-Tab",
      "- A\n  - B\n\n    >\n       >\t  ~~~\n      > \tx\n    >     ~~~",
      [" ~~~\nx\n~~~\n"],
      1,
    ],
  ])(
    "%s keeps the literals when a quote-padding tab leaves code indentation: %j",
    (key, doc, literals, depth) => {
      expect(codeLiterals(doc)).toEqual(literals);
      const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
      view.dispatch({ selection: at(view, 2, key === "Tab" ? 2 : 4) });
      try {
        expect(key === "Tab" ? indentListItem(view) : outdentListItem(view)).toBe(true);
        expect(itemDepth(view, 2)).toBe(depth);
        expect(codeLiterals(view.state.doc.toString())).toEqual(literals);
      } finally {
        view.destroy();
      }
    }
  );

  it.each([
    ["Tab", "- A\n- >\t~~~\n  >\t  x\n  > ~~~", 2],
    ["Shift-Tab", "- A\n  - >\t~~~\n    >\t  x\n    > ~~~", 1],
  ])("%s moves a quote-padding tab on the marker line like its body lines", (key, doc, depth) => {
    // The fence opener shares the marker line: its padding tab must keep its
    // width like the body's, or the fence indent changes and CommonMark strips
    // a different number of columns from the code.
    const before = codeLiterals(doc);
    expect(before).toEqual(["  x\n"]);
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, key === "Tab" ? 2 : 4) });
    try {
      expect(key === "Tab" ? indentListItem(view) : outdentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(depth);
      expect(codeLiterals(view.state.doc.toString())).toEqual(before);
    } finally {
      view.destroy();
    }
  });

  it("Tab widens a quoted fence-run code line's tab when its byte would close the fence", () => {
    // `\t~~~` sits exactly 4 columns past the quote's content. Moved 2 columns
    // right with its byte kept, the tab would narrow to 2 and close the fence,
    // so it keeps its width instead (the literal cannot stay a tab here).
    const view = mount(
      "- A\n- B\n\n  > ~~~\n  >\t\t~~~\n  > x\n  > ~~~",
      EditorSelection.cursor(0),
      {
        tabSize: 4,
      }
    );
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(codeLiterals(view.state.doc.toString())).toEqual(["    ~~~\nx\n"]);
    } finally {
      view.destroy();
    }
  });

  it("Tab keeps a code tab before a fence-like run followed by U+00A0 (not a closing run)", () => {
    // CommonMark allows only spaces and tabs after a closing run, so this line
    // is ordinary code and its tab is a literal byte.
    const doc = "- A\n- B\n\n  > ~~~\n  >\t\t~~~\u00a0\n  > x\n  > ~~~";
    const before = codeLiterals(doc);
    expect(before).toEqual(["\t~~~\u00a0\nx\n"]);
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      expect(itemDepth(view, 2)).toBe(2);
      expect(codeLiterals(view.state.doc.toString())).toEqual(before);
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab keeps a fence-like code line of an unclosed fence as code", () => {
    const view = mount("- A\n  - I1\n\t~~~\n\t\t~~~\n\t\t- I4", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(nodeAtText(view, 4)).toBe("CodeText");
      expect(outdentListItem(view)).toBe(true);
      // Kept as a byte, the line's tab would narrow from 4 columns to 2 and
      // close the fence. Its width is kept instead: still 4 columns past the
      // fence, so the fence stays open and both lines stay code.
      expect(view.state.doc.toString()).toBe("- A\n- I1\n  ~~~\n      ~~~\n  \t- I4");
      expect(nodeAtText(view, 4)).toBe("CodeText");
      expect(nodeAtText(view, 5)).toBe("CodeText");
    } finally {
      view.destroy();
    }
  });

  it("Tab keeps a short fence-char run's fence indent (not a closing run)", () => {
    const view = mount("- A\n- B\n\n\t ~~~~\n\t\t~~~\n\t ~~~~", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 2, 2) });
    try {
      expect(indentListItem(view)).toBe(true);
      // `~~~` is shorter than the `~~~~` fence, so it is plain code: its tabs
      // follow the fence-indent rule and it stays 3 columns right of the fence.
      expect(view.state.doc.toString()).toBe(
        "- A\n  - B\n\n       ~~~~\n          ~~~\n       ~~~~"
      );
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab de-dents a tab-started body line by columns, not whole characters", () => {
    const view = mount("- a\n  - B\n\t body", EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, 2, 4) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n- B\n   body");
      expect(itemDepth(view, 3)).toBe(1); // still B's paragraph
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab de-dents a tab-started body line of a forced child by columns", () => {
    const view = mount("- a\n    - B\n    - C\n\t  body", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 2, 6) });
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- a\n- B\n  - C\n\tbody");
      expect(itemDepth(view, 3)).toBe(2); // C is now B's child
      expect(itemDepth(view, 4)).toBe(2); // body still belongs to C
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab re-homes a tab-indented forced child at the promoted item's content column", () => {
    const view = mount("- outer\n  - A\n\t- B\n\t- C", EditorSelection.cursor(0), {
      tabSize: 4,
    });
    view.dispatch({ selection: at(view, 3, 3) }); // in "\t- B"
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("- outer\n  - A\n  - B\n\t- C");
      expect(itemDepth(view, 3)).toBe(2);
      expect(itemDepth(view, 4)).toBe(3); // C is now B's child
    } finally {
      view.destroy();
    }
  });
});

// A tab right after the marker re-stops at the moved marker, so the content
// column does not move by "marker delta + marker width delta". The children of
// such an item must follow the content column read off the rewritten marker line.
describe("indent / outdent of an item whose marker is followed by a tab", () => {
  function run(
    doc: string,
    line: number,
    col: number,
    command: (view: EditorView) => boolean
  ): { view: EditorView; result: string } {
    const view = mount(doc, EditorSelection.cursor(0), { tabSize: 4 });
    view.dispatch({ selection: at(view, line, col) });
    expect(command(view)).toBe(true);
    return { view, result: view.state.doc.toString() };
  }

  it("Tab keeps a child nested when the marker is followed by a tab", () => {
    const { view } = run("- A\n-\tB\n\t  - C", 2, 3, indentListItem);
    try {
      expect(itemDepth(view, 2)).toBe(2); // B under A
      expect(itemDepth(view, 3)).toBe(3); // C still B's child
    } finally {
      view.destroy();
    }
  });

  it("Tab keeps a child nested across an ordered marker followed by a tab", () => {
    const { view } = run("1. A\n2.\tB\n\t- c", 2, 4, indentListItem);
    try {
      expect(itemDepth(view, 2)).toBe(2);
      expect(itemDepth(view, 3)).toBe(3);
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab keeps a forced child's own children nested when its marker is followed by a tab", () => {
    const { view } = run("- A\n    - B\n    -\tC\n\t\t   - d", 2, 6, outdentListItem);
    try {
      expect(itemDepth(view, 2)).toBe(1); // B promoted
      expect(itemDepth(view, 3)).toBe(2); // C is now B's child
      expect(itemDepth(view, 4)).toBe(3); // d still C's child
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab keeps a child nested when the marker is followed by a tab", () => {
    const { view } = run("- A\n  -\tB\n\t- c", 2, 5, outdentListItem);
    try {
      expect(itemDepth(view, 2)).toBe(1); // B promoted
      expect(itemDepth(view, 3)).toBe(2); // c still B's child
    } finally {
      view.destroy();
    }
  });
});

describe("listIndentKeymap — registration + precedence", () => {
  function mountWithKeymap(doc: string, selection: EditorSelection | SelectionRange): EditorView {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection,
      extensions: [markdown({ base: markdownLanguage }), listIndentKeymap()],
    });
    return settledMount({ state, parent });
  }

  it("Tab via runScopeHandlers nests the item (keymap wires Tab → indentListItem)", () => {
    const view = mountWithKeymap("- A\n- B", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).from + 2) });
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
        "editor"
      );
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n  - B");
    } finally {
      view.destroy();
    }
  });

  it("Shift-Tab via runScopeHandlers outdents the item", () => {
    const view = mountWithKeymap("- A\n  - B", EditorSelection.cursor(0));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(2).from + 4) });
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
        "editor"
      );
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe("- A\n- B");
    } finally {
      view.destroy();
    }
  });

  // A checkbox-only task that holds a child list is not empty: Shift-Tab keeps the
  // checkbox and carries the child with it, rather than taking the empty path that
  // replaces the checkbox with the parent's marker and leaves the child behind.
  it.each([
    ["- p\n    - [ ]\n      - child", "- p\n- [ ]\n  - child"],
    ["- p\n    - [ ] \n      - child", "- p\n- [ ] \n  - child"],
  ])("Shift-Tab via runScopeHandlers on %j keeps the task and its child", (doc, expected) => {
    const view = mountWithKeymap(doc, EditorSelection.cursor(doc.indexOf("]") + 1));
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
        "editor"
      );
      expect(handled).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe(expected);
      const task = out.indexOf("- [");
      expect(itemAncestry(out, task + 2)).toEqual([task]);
      expect(itemAncestry(out, out.indexOf("child"))).toEqual([out.indexOf("- child"), task]);
    } finally {
      view.destroy();
    }
  });

  it("Tab in a plain paragraph is swallowed (handled=true, doc unchanged) — no focus escape", () => {
    const view = mountWithKeymap("plain text", EditorSelection.cursor(3));
    try {
      const handled = runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
        "editor"
      );
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe("plain text");
    } finally {
      view.destroy();
    }
  });

  it("exports exactly the two commands + the keymap factory", async () => {
    const mod = await import("../../../src/webview/cm/list/list-indent-keymap.js");
    expect(Object.keys(mod).sort()).toEqual(
      ["indentListItem", "listIndentKeymap", "outdentListItem"].sort()
    );
  });
});

// CommonMark closes a bare item at a blank line right after its marker, so a list
// edit that leaves a bare marker above the block it must own moves the blank lines
// above the marker in the same transaction. Each case re-parses the result.
describe("indent / outdent keep a bare marker's first block directly below it", () => {
  it.each([
    ["- a\n-\n\n- b", "- a\n\n-\n  - b", "b", "-"],
    ["1. a\n2.\n\n3. b\n4. c", "1. a\n\n2.\n   1. b\n3. c", "1. b", "2."],
  ])("Tab nests %j under the bare destination", (doc, out, needle, parent) => {
    const view = mount(doc, EditorSelection.cursor(doc.indexOf(needle.slice(-1)) + 1));
    try {
      expect(indentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(out);
      expect(parentMarkOf(out, needle)).toBe(parent);
      expect(topLevelListCount(out)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  it.each([
    ["- p\n  -\n\n  - b", "- p\n\n- \n  - b", "-"],
    ["9. p\n   1.\n\n   2. b\n10. tail", "9. p\n\n10. \n    1. b\n11. tail", "10."],
  ])("Shift-Tab on the bare item in %j keeps its forced child", (doc, out, parent) => {
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("\n") + 1));
    try {
      expect(outdentListItem(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(out);
      expect(parentMarkOf(out, "b")).toBe(parent);
      expect(topLevelListCount(out)).toBe(1);
      expect(view.state.selection.main.head).toBe(
        out.indexOf(`\n${parent} \n`) + parent.length + 2
      );
    } finally {
      view.destroy();
    }
  });

  // Lifting the gap above the destination would put a blank right under an
  // enclosing bare marker that owns the destination as its first block, closing
  // that item. No safe placement exists, so Tab leaves bytes and numbers alone.
  it("Tab is a no-op when the lift would close an enclosing bare item", () => {
    const doc = "1.\n   1.\n\n   2. b\n   3. c";
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("b") + 1));
    try {
      expect(itemAncestry(doc, doc.indexOf("b"))).toEqual([doc.indexOf("2. b"), 0]);
      indentListItem(view);
      expect(view.state.doc.toString()).toBe(doc);
      expect(itemAncestry(doc, doc.indexOf("c"))).toEqual([doc.indexOf("3. c"), 0]);
    } finally {
      view.destroy();
    }
  });

  // A checkbox-only marker line is content, not a bare marker, so the item owns a
  // later blank-separated body. Shift-Tab takes the non-empty path: the checkbox
  // stays and the body moves with the promoted item.
  it("Shift-Tab keeps a checkbox-only item's later body under it", () => {
    const doc = "9. p\n   1. [ ]\n\n      body\n10. tail";
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("]") + 1));
    try {
      expect(outdentListItem(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("9. p\n10. [ ]\n\n    body\n11. tail");
      expect(itemAncestry(out, out.indexOf("body"))).toEqual([out.indexOf("10.")]);
      expect(itemAncestry(out, out.indexOf("tail"))).toEqual([out.indexOf("11.")]);
      expect(topLevelListCount(out)).toBe(1);
    } finally {
      view.destroy();
    }
  });

  // A block the old parent owns after the moved run would end up below the bare
  // promoted marker, which the blank line closes, so the block would leave the
  // list as code (it stayed in the list under 1.6.4). Shift-Tab leaves bytes and
  // numbers alone there.
  it("Shift-Tab on a bare item keeps the parent's later block in the list", () => {
    const doc = "1. parent\n\n   9.\n\n      body";
    expect(blockOwner(doc, "body")).toEqual(["Paragraph", 0]);
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("9.") + 2));
    try {
      outdentListItem(view);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  // With a forced child, the bare promoted item opens with that child directly
  // below it, so the blank line does not close it and the parent's later block
  // goes under the promoted item, as on main.
  it("Shift-Tab on a bare item with a forced child keeps the parent's later block", () => {
    const doc = "- p\n\n  -\n  - child\n\n  body";
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("  -\n") + 3));
    try {
      expect(outdentListItem(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("- p\n\n- \n  - child\n\n  body");
      expect(itemAncestry(out, out.indexOf("child"))).toEqual([out.indexOf("- child"), 5]);
      expect(blockOwner(out, "body")).toEqual(["Paragraph", 5]);
    } finally {
      view.destroy();
    }
  });

  // A content-bearing promoted item keeps main's behaviour: the parent's later
  // block goes under the promoted item and stays in the list.
  it.each([
    ["1. parent\n\n   9. x\n\n   body", "9. x", "1. parent\n\n2. x\n\n   body", "2. x"],
    [
      "- parent\n  - child\n\n  more text",
      "- child",
      "- parent\n- child\n\n  more text",
      "- child",
    ],
  ])(
    "Shift-Tab in %j re-homes the later block under the promoted item",
    (doc, line, out, owner) => {
      const view = mount(doc, EditorSelection.cursor(doc.indexOf(line) + line.length));
      try {
        expect(outdentListItem(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(out);
        const needle = out.includes("body") ? "body" : "more";
        expect(blockOwner(out, needle)).toEqual(["Paragraph", out.indexOf(owner)]);
      } finally {
        view.destroy();
      }
    }
  );

  // Accepted as is: a promotion that widens the marker (`9.` → `10.`) moves the
  // content column past a block the old parent holds after the moved run, so the
  // block (its text intact) leaves the list. Keeping it would need Shift-Tab to
  // edit the old parent's later blocks too, beyond the moved item, its children
  // and the renumbered run; the promotion itself stays (not a no-op).
  it("Shift-Tab that widens the marker keeps main's bytes", () => {
    const doc = "9. parent\n\n   1. x\n\n   body";
    const view = mount(doc, EditorSelection.cursor(doc.indexOf("1. x") + 4));
    try {
      expect(outdentListItem(view)).toBe(true);
      const out = view.state.doc.toString();
      expect(out).toBe("9. parent\n\n10. x\n\n   body");
      expect(blockOwner(out, "body")).toEqual(["Paragraph", -1]);
    } finally {
      view.destroy();
    }
  });
});
