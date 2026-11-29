// The macOS block-comment chord, driven through the production bundle in a
// frame whose `navigator.platform` reads as a Mac before the bundle loads
// (CodeMirror picks each binding's platform chord once, at import).
//
// @codemirror/commands 6.11 moved toggleBlockComment's macOS chord to
// Shift-Ctrl-A, which shadowed select-to-line-start and wrapped the selection
// in `<!-- -->`. Quoll binds it to Cmd-Option-/ instead
// (src/webview/cm/default-keymap.ts).
import { afterEach, expect, it } from "vitest";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

// Chromium ignores `keyCode` in the KeyboardEvent init dict, and CodeMirror
// falls back to it when Option turns the key into another character.
function keydown(
  win: Window & typeof globalThis,
  init: KeyboardEventInit & { keyCode: number }
): KeyboardEvent {
  const event = new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "keyCode", { value: init.keyCode });
  return event;
}

it("Shift-Ctrl-A extends the selection to the line start and leaves the Markdown alone", async () => {
  fixture = await productionPasteFixture("alpha beta\n", "\n", true, "MacIntel");
  await fixture.select(8);
  fixture.view.contentDOM.dispatchEvent(
    keydown(fixture.win, { key: "A", code: "KeyA", keyCode: 65, ctrlKey: true, shiftKey: true })
  );
  expect(fixture.view.state.doc.toString()).toBe("alpha beta\n");
  const { anchor, head } = fixture.view.state.selection.main;
  expect([anchor, head]).toEqual([8, 0]);
  expect(fixture.changes()).toBe(0);
});

it("Cmd-Option-/ wraps only the selected text in a block comment, and again unwraps it", async () => {
  fixture = await productionPasteFixture("alpha beta\n", "\n", true, "MacIntel");
  await fixture.select(6, 10);
  // Option-/ is `÷` on a US layout; CodeMirror resolves it through keyCode 191.
  const chord = { key: "÷", code: "Slash", keyCode: 191, metaKey: true, altKey: true };
  fixture.view.contentDOM.dispatchEvent(keydown(fixture.win, chord));
  expect(fixture.view.state.doc.toString()).toBe("alpha <!-- beta -->\n");

  fixture.view.contentDOM.dispatchEvent(keydown(fixture.win, chord));
  expect(fixture.view.state.doc.toString()).toBe("alpha beta\n");
});
