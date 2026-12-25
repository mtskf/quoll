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
/** One "fox" more than CodeMirror will select at once. */
const OVER_LIMIT = `${LINES}\n\n${"fox ".repeat(1001)}\n`;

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

/** Every control is on screen, inside the widget and clear of the others, and
 *  every message on show can be read in full without covering a control. */
function expectAllReachable(f: Fixture) {
  const box = get(f, ".quoll-find-widget").getBoundingClientRect();
  const column = get(f, ".cm-editor").getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(column.left);
  expect(box.right).toBeLessThanOrEqual(column.right);
  expect(box.bottom).toBeLessThanOrEqual(column.bottom);
  const controls = [
    ...f.win.document.querySelectorAll(".quoll-find-widget button, .quoll-find-widget input"),
  ].map((el) => ({ name: el.getAttribute("aria-label"), r: el.getBoundingClientRect() }));
  expect(controls).toHaveLength(11);
  for (const { name, r } of controls) {
    expect(r.width, `${name} width`).toBeGreaterThan(0);
    expect(r.left, `${name} left`).toBeGreaterThanOrEqual(box.left);
    expect(r.right, `${name} right`).toBeLessThanOrEqual(box.right);
    expect(r.top, `${name} top`).toBeGreaterThanOrEqual(box.top);
    expect(r.bottom, `${name} bottom`).toBeLessThanOrEqual(box.bottom);
  }
  // Neither corner button may sit under (or over) the widget. An open outline
  // hides its own.
  for (const selector of [".quoll-switch-editor-toggle", ".quoll-outline-toggle"]) {
    const corner = get(f, selector);
    if (f.win.getComputedStyle(corner).visibility !== "hidden") {
      controls.push({ name: selector, r: corner.getBoundingClientRect() });
    }
  }
  for (const name of ["count", "error", "notice"]) {
    const el = get(f, `.quoll-find-${name}`);
    const { clipPath, overflowY } = f.win.getComputedStyle(el);
    if (el.textContent === "" || el.getClientRects().length === 0 || clipPath !== "none") {
      continue;
    }
    const r = el.getBoundingClientRect();
    expect(r.left, `${name} left`).toBeGreaterThanOrEqual(column.left);
    expect(r.right, `${name} right`).toBeLessThanOrEqual(column.right);
    expect(r.bottom, `${name} bottom`).toBeLessThanOrEqual(column.bottom);
    // The text's own box: scrollWidth rounds away a cut of under a pixel.
    const text = f.win.document.createRange();
    text.selectNodeContents(el);
    expect(text.getBoundingClientRect().right, `${name} text right`).toBeLessThanOrEqual(r.right);
    if (overflowY !== "auto") {
      expect(el.scrollHeight, `${name} text height`).toBeLessThanOrEqual(el.clientHeight);
    }
    controls.push({ name, r });
  }
  const overlaps = controls.flatMap((a, i) =>
    controls
      .slice(i + 1)
      .filter(
        (b) =>
          a.r.left < b.r.right - 0.5 &&
          b.r.left < a.r.right - 0.5 &&
          a.r.top < b.r.bottom - 0.5 &&
          b.r.top < a.r.bottom - 0.5
      )
      .map((b) => `${a.name} / ${b.name}`)
  );
  expect(overlaps).toEqual([]);
}
const inputWidth = (f: Fixture) =>
  get(f, '.quoll-find-widget [aria-label="Find"]').getBoundingClientRect().width;

/** Alt+Enter with more matches than can be selected: the notice comes up. */
async function hitSelectionLimit(f: Fixture) {
  search(f, "fox");
  press(f, get(f, '[aria-label="Find"]'), { key: "Enter", keyCode: 13, altKey: true });
  await frames(f);
  expect(get(f, ".quoll-find-notice").textContent).not.toBe("");
}

/** An invalid pattern, with focus in its field: the error comes up. */
async function enterInvalidRegexp(f: Fixture) {
  const input = get(f, '[aria-label="Find"]') as HTMLInputElement;
  get(f, '[aria-label="Use regular expression"]').click();
  input.focus();
  input.value = "(";
  input.dispatchEvent(new f.win.Event("input", { bubbles: true }));
  await frames(f);
}

for (const width of [800, 400, 379, 300, 260, 220]) {
  it(`fits a ${width}px window without covering the corner buttons`, async () => {
    const f = await mount(OVER_LIMIT, width);
    press(f, f.view.contentDOM, chordReplace);
    await frames(f);
    expectAllReachable(f);
    expect(inputWidth(f)).toBeGreaterThanOrEqual(70);
    await hitSelectionLimit(f);
    expectAllReachable(f);
    // The longest count there is, or the longest that fits beside the field.
    get(f, ".quoll-find-count").textContent = width === 400 ? "? of 19999+" : "19999 of 19999+";
    expectAllReachable(f);
  });
}

for (const width of [800, 380]) {
  it(`shows the regex error clear of the replace row in a ${width}px window`, async () => {
    const f = await mount(LINES, width);
    press(f, f.view.contentDOM, chordReplace);
    await frames(f);
    const box = () => get(f, ".quoll-find-widget").getBoundingClientRect().toJSON();
    const before = box();
    await enterInvalidRegexp(f);
    // expectAllReachable skips a message that is not on show.
    expect(get(f, ".quoll-find-error").getBoundingClientRect().height).toBeGreaterThan(0);
    expectAllReachable(f);
    // Nothing moves while a pattern is being typed.
    expect(box()).toEqual(before);
  });
}

// The sidebar takes at most 80% of the window, so the column is at least 20% of
// it. 220px is the narrowest editor group VS Code allows, hence the narrowest
// column there is. 30px of input still shows a few characters and the caret.
for (const [sidebar, width, column, minInput] of [
  ["default", 400, 139, 80],
  // (Columns are 1px short of the arithmetic: the sidebar's border.)
  // The resize handle's limit: 80% of the window.
  ["320px", 400, 79, 30],
  ["default", 300, 59, 30],
  ["default", 260, 51, 30],
  ["default", 220, 43, 30],
] as const) {
  it(`stays usable beside a pinned outline (${sidebar} sidebar in ${width}px)`, async () => {
    const f = await mount(OVER_LIMIT, width);
    const host = get(f, ".quoll-editor");
    if (sidebar !== "default") {
      host.style.setProperty("--quoll-outline-sidebar-width", sidebar);
    }
    // Opened first, so the widget has to follow the column as it narrows.
    press(f, f.view.contentDOM, chordReplace);
    await frames(f);
    get(f, ".quoll-outline-toggle").click();
    // The outline slides over the widget, so its pin button can be clicked.
    const pin = get(f, ".quoll-outline-pin");
    const pinIsOnTop = () => {
      const { left, top, width, height } = pin.getBoundingClientRect();
      return pin.contains(f.win.document.elementFromPoint(left + width / 2, top + height / 2));
    };
    await expect.poll(pinIsOnTop).toBe(true);
    pin.click();
    await frames(f, 12);
    expect(host.classList.contains("quoll-outline-pinned")).toBe(true);
    expect(get(f, ".cm-editor").getBoundingClientRect().width).toBeCloseTo(column, 0);
    expectAllReachable(f);
    expect(inputWidth(f)).toBeGreaterThanOrEqual(minInput);
    // The space kept above the document follows the taller box.
    expect(Number.parseFloat(f.view.scrollDOM.style.paddingTop)).toBeCloseTo(widgetBottom(f), 0);

    await hitSelectionLimit(f);
    expectAllReachable(f);
    const field = get(f, ".quoll-find-field");
    const warningBorder = f.win.getComputedStyle(field).borderTopStyle;
    // Under 73px there is no room to read a message: the field's border shows
    // that there is one, and its tooltip (and assistive tech) has the text.
    const hidden = column < 73;
    const clip = (selector: string) => f.win.getComputedStyle(get(f, selector)).clipPath;
    expect(clip(".quoll-find-notice")).toBe(hidden ? "inset(50%)" : "none");
    expect(warningBorder).toBe(hidden ? "dashed" : "solid");

    // The buttons sit right under the field here, so the error must not drop
    // over them.
    await enterInvalidRegexp(f);
    expectAllReachable(f);
    const error = get(f, ".quoll-find-error").getBoundingClientRect();
    // Told apart from the warning by more than its colour.
    expect(f.win.getComputedStyle(field).borderTopStyle).toBe("solid");
    expect(clip(".quoll-find-error")).toBe(hidden ? "inset(50%)" : "none");
    if (hidden) {
      return;
    }
    expect(error.height).toBeGreaterThan(0);
    expect(get(f, '[aria-label="Close"]').getBoundingClientRect().top).toBeGreaterThanOrEqual(
      error.bottom
    );
  });
}
