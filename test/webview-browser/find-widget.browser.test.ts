// Real-chromium gates for the floating find widget (cm/find-widget.ts): the
// geometry happy-dom cannot observe, through the production bundle in a frame
// that reads as a Mac, which also covers the macOS replace chord.
import { afterEach, expect, it } from "vitest";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

async function mount(doc: string, width = 800) {
  fixture = await productionPasteFixture(doc, "\n", true, "MacIntel");
  fixture.frame.style.width = `${width}px`;
  return fixture;
}
type Fixture = Awaited<ReturnType<typeof mount>>;

// Chromium ignores `keyCode` in the KeyboardEvent init dict; CodeMirror reads it.
function press(f: Fixture, target: Element, init: KeyboardEventInit & { keyCode: number }) {
  const event = new f.win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "keyCode", { value: init.keyCode });
  target.dispatchEvent(event);
}
const chordF = { key: "f", code: "KeyF", keyCode: 70, metaKey: true };
const chordReplace = { key: "ƒ", code: "KeyF", keyCode: 70, metaKey: true, altKey: true };

function get(f: Fixture, selector: string): HTMLElement {
  const el = f.win.document.querySelector<HTMLElement>(selector);
  if (!el) {
    throw new Error(`${selector} not found`);
  }
  return el;
}
function frames(f: Fixture, n = 6): Promise<void> {
  return new Promise((resolve) => {
    const tick = () => (n-- > 0 ? f.win.requestAnimationFrame(tick) : resolve());
    tick();
  });
}
function search(f: Fixture, text: string) {
  const input = get(f, '.quoll-find-widget [aria-label="Find"]') as HTMLInputElement;
  input.focus();
  input.value = text;
  input.dispatchEvent(new f.win.Event("input", { bubbles: true }));
  press(f, input, { key: "Enter", keyCode: 13 });
}
const widgetBottom = (f: Fixture) => get(f, ".quoll-find-widget").getBoundingClientRect().bottom;
const selectionTop = (f: Fixture) =>
  f.view.coordsAtPos(f.view.state.selection.main.from)?.top ?? Number.NaN;

const LINES = Array.from({ length: 200 }, (_, i) => `word${i} text`).join("\n\n");

it("Cmd-Option-F opens the replace row, and Ctrl-H still deletes backward on macOS", async () => {
  const f = await mount("alpha\n");
  await f.select(5);
  press(f, f.view.contentDOM, { key: "h", code: "KeyH", keyCode: 72, ctrlKey: true });
  expect(f.view.state.doc.toString()).toBe("alph\n");
  expect(f.win.document.querySelector(".quoll-find-widget")).toBeNull();
  press(f, f.view.contentDOM, chordReplace);
  expect(get(f, ".quoll-find-replace-row").hidden).toBe(false);
});

for (const [name, chord] of [
  ["closed", chordF],
  ["open", chordReplace],
] as const) {
  it(`never leaves the current match under the widget (replace ${name})`, async () => {
    // Drop the reading column's own top inset: the first line must clear the
    // widget because of the widget's reserve, not because of that inset.
    const f = await mount(LINES);
    const style = f.win.document.createElement("style");
    style.textContent = ".cm-content { padding-top: 0 !important; }";
    f.win.document.head.append(style);
    await f.select(0);
    press(f, f.view.contentDOM, chord);
    await frames(f);
    search(f, "word0 ");
    await frames(f);
    expect(selectionTop(f)).toBeGreaterThanOrEqual(widgetBottom(f));

    // Scrolled past it, a match above the viewport comes back below the widget.
    f.view.scrollDOM.scrollTop = 3000;
    await frames(f);
    search(f, "word20 ");
    await frames(f);
    expect(selectionTop(f)).toBeGreaterThanOrEqual(widgetBottom(f));
  });
}

it("opening, expanding and closing leave a scrolled document where it was", async () => {
  const f = await mount(LINES);
  await f.select(0);
  f.view.scrollDOM.scrollTop = 1000;
  await frames(f);
  const pos = f.view.posAtCoords({ x: 400, y: 200 }, false);
  const top = () => f.view.coordsAtPos(pos)?.top ?? Number.NaN;
  const before = top();
  press(f, f.view.contentDOM, chordF);
  await frames(f);
  expect(top()).toBeCloseTo(before, 0);
  get(f, '[aria-label="Toggle replace"]').click();
  await frames(f);
  expect(top()).toBeCloseTo(before, 0);
  get(f, '[aria-label="Close"]').click();
  await frames(f);
  expect(top()).toBeCloseTo(before, 0);
});

it("uncovers a selection that the opening widget would land on", async () => {
  const f = await mount(LINES);
  await f.select(0);
  const target = f.view.state.doc.toString().indexOf("word40 ");
  f.view.dispatch({ selection: { anchor: target, head: target + 6 } });
  await frames(f);
  f.view.scrollDOM.scrollTop += selectionTop(f) - 4;
  await frames(f);
  expect(selectionTop(f)).toBeLessThan(20);
  press(f, f.view.contentDOM, chordF);
  await frames(f);
  expect(selectionTop(f)).toBeGreaterThanOrEqual(widgetBottom(f));
});

for (const width of [800, 400, 260]) {
  it(`fits a ${width}px window without covering the corner button`, async () => {
    const f = await mount("alpha\n", width);
    press(f, f.view.contentDOM, chordReplace);
    await frames(f);
    const box = get(f, ".quoll-find-widget").getBoundingClientRect();
    const corner = get(f, ".quoll-switch-editor-toggle").getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(corner.left);
    for (const el of f.win.document.querySelectorAll(
      ".quoll-find-widget button, .quoll-find-widget input"
    )) {
      const r = el.getBoundingClientRect();
      expect(r.width).toBeGreaterThan(0);
      expect(r.left).toBeGreaterThanOrEqual(box.left);
      expect(r.right).toBeLessThanOrEqual(box.right);
      expect(r.bottom).toBeLessThanOrEqual(box.bottom);
    }
  });
}
