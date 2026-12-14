// Real-browser pin for the collapsed frontmatter widget's click-to-reveal focus contract,
// through the REAL production bundle (cm/frontmatter/frontmatter-widget.ts). The widget's
// left-mousedown handler calls preventDefault, which suppresses the browser's own focus
// transfer to the contenteditable; so when focus sits on a control outside the editor, the
// reveal must take focus itself or the caret it lands cannot be typed into. happy-dom has no
// real focus model, so only trusted input in Chromium can show this.
// The click and the keystrokes are trusted (userEvent), with no helper refocus in between;
// the control case shows the same starting focus + a click on ordinary text does accept
// typing, so a red widget case is the widget's defect, not the harness's.

import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

type Fixture = Awaited<ReturnType<typeof productionPasteFixture>>;
let fixture: Fixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

const DOC = "---\ntitle: x\n---\n\nbody text\n";
const BODY_LINE_2 = DOC.indexOf("title"); // line-2 start: where the reveal lands the caret

/** Park focus on a real control outside the editor, inside the frame. */
async function focusOutsideEditor(f: Fixture): Promise<HTMLButtonElement> {
  const button = f.win.document.createElement("button");
  button.textContent = "outside";
  f.win.document.body.append(button);
  f.win.focus();
  button.focus();
  // Precondition (non-vacuity): the frame owns focus, CodeMirror does not.
  await expect.poll(() => f.win.document.hasFocus()).toBe(true);
  expect(f.win.document.activeElement).toBe(button);
  expect(f.view.hasFocus).toBe(false);
  return button;
}

// Resolve the trusted click INSIDE the fixture frame. `userEvent.click(element)` turns the
// element into a CSS path computed in the frame's document; here that click never reached
// the frame (no mousedown fired in it), so the test would pass or fail for the wrong reason.
// A frame locator enters the frame explicitly.
const inFrame = (f: Fixture) => page.frameLocator(page.elementLocator(f.frame));

const widget = (f: Fixture) =>
  f.win.document.querySelector<HTMLElement>(".quoll-frontmatter-block");

describe("collapsed frontmatter widget — a click takes focus", () => {
  it("control: a click on ordinary editor text from outside focus accepts typing", async () => {
    const f = await productionPasteFixture(DOC);
    fixture = f;
    await focusOutsideEditor(f);
    await inFrame(f).getByText("body text").click();
    await userEvent.keyboard("Q");

    await expect.poll(() => f.view.state.doc.toString()).toMatch(/Q/);
    expect(f.view.hasFocus).toBe(true);
  });

  it("a left click on the collapsed widget lands the caret AND accepts immediate typing", async () => {
    const f = await productionPasteFixture(DOC);
    fixture = f;
    await focusOutsideEditor(f);
    expect(widget(f)).not.toBeNull();

    await inFrame(f).getByRole("region", { name: "Document metadata" }).click();

    await expect.poll(() => f.view.state.selection.main.head).toBe(BODY_LINE_2);
    expect(widget(f)).toBeNull(); // revealed: the raw source is now editable lines
    await expect.poll(() => f.view.hasFocus).toBe(true);

    await userEvent.keyboard("Z");
    await expect.poll(() => f.view.state.doc.toString()).toBe(DOC.replace("title", "Ztitle"));
  });

  it("read-only: a left click neither reveals nor moves focus into the editor", async () => {
    const f = await productionPasteFixture(DOC, "\n", false);
    fixture = f;
    const button = await focusOutsideEditor(f);
    expect(widget(f)).not.toBeNull();

    await inFrame(f).getByRole("region", { name: "Document metadata" }).click();
    // Let any deferred dispatch / focus work flush before asserting absence.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(widget(f)).not.toBeNull();
    expect(f.view.hasFocus).toBe(false);
    expect(f.win.document.activeElement).toBe(button);
    expect(f.view.state.doc.toString()).toBe(DOC);
  });

  it("a right click does not reveal the block", async () => {
    const f = await productionPasteFixture(DOC);
    fixture = f;
    await focusOutsideEditor(f);
    expect(widget(f)).not.toBeNull();

    await inFrame(f).getByRole("region", { name: "Document metadata" }).click({ button: "right" });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(widget(f)).not.toBeNull();
    expect(f.view.state.doc.toString()).toBe(DOC);
  });
});
