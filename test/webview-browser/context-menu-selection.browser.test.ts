// Real-browser pin for right-clicking selected text while focus is outside the editor,
// through the REAL production bundle. CodeMirror (6.44.5+) restores its selection on that
// mousedown, so the context menu acts on the text the user selected; Quoll's own mousedown
// handlers must keep letting the right button through. Only trusted input in Chromium shows
// this: happy-dom has neither hit testing nor a native right-click selection.

import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

const LINE = "The quick brown fox jumps";
const DOC = `intro\n\n${LINE}\n`;
// Several words, so a browser selecting just the word under the pointer cannot pass.
const SELECTED = "quick brown fox";

it("a right click on selected text restores the selection before the context menu opens", async () => {
  const f = await productionPasteFixture(DOC);
  fixture = f;
  const { win, view } = f;
  const from = DOC.indexOf(SELECTED);
  const to = from + SELECTED.length;
  await f.select(from, to);
  expect(win.getSelection()?.toString()).toBe(SELECTED);

  // An input, not a button: focusing it also takes the DOM selection out of the editor.
  const outside = win.document.createElement("input");
  win.document.body.append(outside);
  win.focus();
  outside.focus();
  await expect.poll(() => win.document.hasFocus()).toBe(true);
  // Preconditions (non-vacuity): only CodeMirror's state still holds the selection.
  expect(win.document.activeElement).toBe(outside);
  expect(view.hasFocus).toBe(false);
  expect(view.contentDOM.contains(win.getSelection()?.anchorNode ?? null)).toBe(false);
  expect(win.getSelection()?.toString()).not.toBe(SELECTED);
  expect(view.state.selection.main).toMatchObject({ from, to });

  const menus: { trusted: boolean; inEditor: boolean; selection: string | undefined }[] = [];
  win.document.addEventListener("contextmenu", (event) => {
    menus.push({
      trusted: event.isTrusted,
      inEditor: view.contentDOM.contains(event.target as Node),
      selection: win.getSelection()?.toString(),
    });
  });

  // Aim at the middle of "brown"; the frame locator makes the trusted click enter the frame.
  const line = page.frameLocator(page.elementLocator(f.frame)).getByText(LINE);
  const box = line.element().getBoundingClientRect();
  const target = view.coordsAtPos(DOC.indexOf("brown") + 2);
  if (!target) {
    throw new Error("selected text is not rendered");
  }
  await line.click({
    button: "right",
    position: { x: target.left - box.left, y: (target.top + target.bottom) / 2 - box.top },
  });

  await expect.poll(() => menus).toEqual([{ trusted: true, inEditor: true, selection: SELECTED }]);
  expect(view.state.selection.main).toMatchObject({ from, to });
  expect(view.state.doc.toString()).toBe(DOC);
  expect(f.edits()).toHaveLength(0);
});
