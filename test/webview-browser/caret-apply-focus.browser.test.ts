// caret-apply on the reverse editor switch, in real Chromium through the
// production bundle: while the webview frame owns focus but CodeMirror does
// not, the carried caret must land AND the view must take focus so the cursor
// is painted, including when the caret is already at the target. The happy-dom
// pins live in test/webview/editor.test.ts ("caret handoff"); this is the
// real-focus half they cannot show.

import { afterEach, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

async function focusOutsideEditor(): Promise<void> {
  if (!fixture) {
    throw new Error("fixture not mounted");
  }
  const { win, view } = fixture;
  const button = win.document.createElement("button");
  button.textContent = "outside";
  win.document.body.append(button);
  win.focus();
  button.focus();
  // Precondition (non-vacuity): the frame owns focus, CodeMirror does not.
  await expect.poll(() => win.document.hasFocus()).toBe(true);
  expect(win.document.activeElement).toBe(button);
  expect(view.hasFocus).toBe(false);
}

for (const already of [false, true]) {
  it(`caret-apply moves the caret and focuses the view (caret already at target: ${already})`, async () => {
    fixture = await productionPasteFixture("hello\nworld\n!");
    const target = 8; // line 1, character 2
    if (already) {
      fixture.view.dispatch({ selection: { anchor: target } });
    }
    await focusOutsideEditor();

    fixture.send({ protocol: PROTOCOL_VERSION, type: "caret-apply", line: 1, character: 2 });

    await expect.poll(() => fixture?.view.hasFocus).toBe(true);
    const { view } = fixture;
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBe(target);
    expect(view.dom.classList.contains("cm-focused")).toBe(true);
    expect(fixture.changes()).toBe(0);
  });
}
