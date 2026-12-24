// The browser paints only the main selection; Quoll paints the others. Pinned on
// screenshots of the production bundle, because the native selection has no DOM
// or computed style to compare against.

import type { EditorSelection } from "@codemirror/state";
import { afterEach, describe, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { settled } from "./helpers/frames.js";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

type Fixture = Awaited<ReturnType<typeof productionPasteFixture>>;
type Span = [anchor: number, head: number];
type Box = { left: number; top: number; right: number; bottom: number };

const THEMES = {
  light: { background: "#ffffff", foreground: "#1f1f1f" },
  dark: { background: "#1f1f1f", foreground: "#cccccc" },
} as const;

let fixture: Fixture | undefined;
afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

async function open(doc: string, theme: keyof typeof THEMES): Promise<Fixture> {
  await page.viewport(820, 720);
  const f = await productionPasteFixture(doc);
  fixture = f;
  f.frame.style.height = "700px";
  const { background, foreground } = THEMES[theme];
  const style = f.win.document.createElement("style");
  // A pure red caret cannot be mistaken for text or for a selection fill.
  style.textContent = `body { --vscode-editor-background: ${background}; --vscode-editor-foreground: ${foreground};
      --vscode-foreground: ${foreground}; --vscode-editorCursor-foreground: #ff0000;
      background: ${background}; }`;
  f.win.document.head.append(style);
  f.send({ protocol: PROTOCOL_VERSION, type: "theme", themeKind: theme });
  await expect
    .poll(() => f.win.document.documentElement.classList.contains("light-theme"))
    .toBe(theme === "light");
  f.view.focus();
  return f;
}

/** Select `spans`; the last one is the main selection. */
async function select(f: Fixture, ...spans: Span[]) {
  // The bundle's own EditorSelection: a test-realm instance would not pass its checks.
  const Selection = f.view.state.selection.constructor as typeof EditorSelection;
  f.view.dispatch({
    selection: Selection.create(
      spans.map(([anchor, head]) => Selection.range(anchor, head)),
      spans.length - 1
    ),
  });
  expect(f.view.state.selection.ranges).toHaveLength(spans.length);
  await settled();
}

async function screenshot(f: Fixture): Promise<ImageData> {
  const base64 = await page.screenshot({
    element: f.frame,
    base64: true,
    save: false,
    // @ts-expect-error -- forwarded to Playwright, which hides the native caret by default.
    caret: "initial",
  });
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("No 2d context");
  }
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height);
}

function pixels(image: ImageData, box: Box): number[][] {
  const out: number[][] = [];
  for (let y = Math.round(box.top); y < Math.round(box.bottom); y++) {
    for (let x = Math.round(box.left); x < Math.round(box.right); x++) {
      const at = (y * image.width + x) * 4;
      out.push([...image.data.slice(at, at + 3)]);
    }
  }
  return out;
}

const distance = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/** Pixels of `a` with no like pixel in `b` at the same place or one pixel off. */
function differing(a: ImageData, b: ImageData): number {
  const whole = { left: 0, top: 0, right: a.width, bottom: a.height };
  const first = pixels(a, whole);
  const other = pixels(b, whole);
  const near = [0, -1, 1].flatMap((dy) => [0, -1, 1].map((dx) => dy * a.width + dx));
  return first.filter(
    (pixel, i) => !near.some((by) => other[i + by] && distance(pixel, other[i + by]) <= 8)
  ).length;
}

async function emulateForcedColours(value: "active" | "none") {
  // Vitest leaves the session type to the provider; this is Playwright's `send`.
  const session = cdp() as unknown as { send(method: string, params: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value }],
  });
}

/** The fill just inside the start of the range at `pos`, above the glyphs. */
async function fillAt(f: Fixture, pos: number): Promise<number[]> {
  const at = f.view.coordsAtPos(pos);
  if (!at) {
    throw new Error(`No coordinates for ${pos}`);
  }
  const box = { left: at.left + 2, right: at.left + 3, top: at.top, bottom: at.top + 1 };
  return pixels(await screenshot(f), box)[0];
}

describe.each(["light", "dark"] as const)("secondary selections, %s", (theme) => {
  it("shows a caret at every cursor", async () => {
    const doc = "first line\n\nsecond line\n\nthird line\n";
    const f = await open(doc, theme);
    const carets = [doc.indexOf("line"), doc.indexOf("cond"), doc.indexOf("ird")];
    await select(f, ...carets.map((pos): Span => [pos, pos]));
    for (const pos of carets) {
      const at = f.view.coordsAtPos(pos);
      if (!at) {
        throw new Error(`No coordinates for ${pos}`);
      }
      const box = { left: at.left - 2, right: at.left + 3, top: at.top, bottom: at.bottom };
      // Polled because the carets blink.
      await expect
        .poll(
          async () =>
            pixels(await screenshot(f), box).filter(([r, g, b]) => r - Math.max(g, b) > 60).length,
          { timeout: 5000 }
        )
        .toBeGreaterThan(8);
    }
  });

  // Of three ranges the browser paints the main one and Quoll the other two, so
  // making each the main one in turn has every range painted by both. A range left
  // out, of another colour or not as high would differ over much of its area. The
  // allowance is for glyph antialiasing and the width of the line-break band.
  it.each([
    ["prose", "a **bold** word"],
    ["inline code", "`inline code`"],
    ["a heading", "## A heading"],
    ["a code block", "```js\nconst a = 1;\n```"],
    ["blank lines", "a\n\n\n\n\nb"],
    ["a wrapped line", "word ".repeat(60).trim()],
  ])("paints secondary ranges over %s like the native selection", async (_name, block) => {
    const doc = `${block}\n\n${block}\n\n${block}\n\nend\n`;
    const f = await open(doc, theme);
    const spans = [0, 1, 2].map((i): Span => {
      const start = i * (block.length + 2);
      return [start + 1, start + block.length - 1];
    });
    // Carets, not nothing, for the unpainted view: they reveal the same Markdown markers.
    await select(f, ...spans.map(([from]): Span => [from, from]));
    const unpainted = await screenshot(f);
    const shots: ImageData[] = [];
    for (const main of spans) {
      await select(f, ...spans.filter((span) => span !== main), main);
      shots.push(await screenshot(f));
    }
    const painted = differing(shots[0], unpainted) / 3;
    expect(painted).toBeGreaterThan(50);
    for (const [i, shot] of shots.entries()) {
      const next = shots[(i + 1) % 3];
      expect(differing(shot, next)).toBeLessThan(painted * 0.4);
    }
  });

  it("blinks the drawn carets, and hides them while the editor is unfocused", async () => {
    const f = await open("first line\n\nsecond line\n", theme);
    await select(f, [12, 12], [0, 0]);
    const caret = f.view.dom.querySelector(".cm-cursor");
    if (!caret?.parentElement) {
      throw new Error("No drawn caret");
    }
    const blink = f.win.getComputedStyle(caret.parentElement);
    await expect.poll(() => blink.opacity, { timeout: 3000 }).toBe("0");
    await expect.poll(() => blink.opacity, { timeout: 3000 }).toBe("1");
    const display = () => f.win.getComputedStyle(caret).display;
    expect(display()).toBe("block");
    f.view.contentDOM.blur();
    await expect.poll(display).toBe("none");
    f.view.focus();
    await expect.poll(display).toBe("block");
  });

  it("follows the browser's active and inactive colours as focus moves", async () => {
    const f = await open("first line\n\nsecond line\n", theme);
    await select(f, [12, 22], [0, 9]);
    const active = await fillAt(f, 12);
    expect(distance(active, await fillAt(f, 0))).toBeLessThanOrEqual(8);

    const inside = f.win.document.createElement("button");
    f.win.document.body.append(inside);
    inside.focus();
    await expect.poll(() => f.view.hasFocus).toBe(false);
    await settled();
    expect(distance(await fillAt(f, 0), active)).toBeLessThanOrEqual(8);
    expect(distance(await fillAt(f, 12), active)).toBeLessThanOrEqual(8);

    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      outside.focus();
      await settled();
      const inactive = await fillAt(f, 12);
      expect(distance(inactive, active)).toBeGreaterThan(30);
      // The browser's grey is a platform colour; ours only has to be close to it.
      expect(distance(inactive, await fillAt(f, 0))).toBeLessThan(30);
    } finally {
      outside.remove();
    }
    f.view.focus();
    await settled();
    expect(distance(await fillAt(f, 12), active)).toBeLessThanOrEqual(8);
  });

  it("uses the active colour in a read-only document", async () => {
    const f = await open("first line\n\nsecond line\n", theme);
    await f.readOnly();
    await select(f, [0, 9], [12, 22]);
    expect(f.view.hasFocus).toBe(false);
    // Read-only content is dimmed, so look for the hue: the inactive colour is a grey.
    const [red, , blue] = await fillAt(f, 0);
    expect(blue - red).toBeGreaterThan(20);
  });

  it("keeps the secondary ranges readable in forced colours, with and without focus", async () => {
    await emulateForcedColours("active");
    try {
      const f = await open("first line\n\nsecond line\n\nplain line\n", theme);
      expect(f.win.matchMedia("(forced-colors: active)").matches).toBe(true);
      await select(f, [12, 24], [0, 9]);
      const plain = await fillAt(f, 25);
      const highlight = await fillAt(f, 0);
      expect(distance(highlight, plain)).toBeGreaterThan(30);
      const expectReadable = async () => {
        expect(distance(await fillAt(f, 12), highlight)).toBeLessThanOrEqual(8);
        const band = f.view.dom.querySelector(".quoll-secondary-line-break");
        const start = f.view.coordsAtPos(12);
        const end = f.view.coordsAtPos(22, -1);
        if (!band || !start || !end) {
          throw new Error("No line-break band or coordinates");
        }
        const image = await screenshot(f);
        const { left, top } = band.getBoundingClientRect();
        const inBand = { left: left + 1, right: left + 2, top: top + 4, bottom: top + 5 };
        expect(distance(pixels(image, inBand)[0], highlight)).toBeLessThanOrEqual(8);
        const text = { left: start.left, right: end.left, top: start.top, bottom: start.bottom };
        const ink = pixels(image, text).filter((pixel) => distance(pixel, highlight) > 100);
        expect(ink.length).toBeGreaterThan(50);
      };
      await expectReadable();
      const outside = document.createElement("button");
      document.body.append(outside);
      try {
        outside.focus();
        await settled();
        await expectReadable();
      } finally {
        outside.remove();
      }
    } finally {
      await emulateForcedColours("none");
    }
  });

  // The nested list is indented by the measured width of a space, which follows
  // the font a frame later than the text does.
  it.each([
    ["font family", "", { fontFamily: "serif", fontSize: "default" }],
    ["font size in a nested list", "    - ", { fontFamily: "default", fontSize: "x-large" }],
  ] as const)("moves the carets and line-break bands with the %s", async (_name, indent, font) => {
    const line = `${indent}ill till ill till ill till end\n`;
    const doc = `${indent && "- a\n  - b\n"}${line}${line}last line\n`;
    const f = await open(doc, theme);
    const caret = doc.indexOf(" end");
    const lineBreak = doc.indexOf("\nlast");
    await select(f, [caret, caret], [lineBreak, lineBreak + 1], [doc.length, doc.length]);
    const lefts = () =>
      [".cm-cursor", ".quoll-secondary-line-break"].map(
        (drawn) => f.view.dom.querySelector(drawn)?.getBoundingClientRect().left ?? Number.NaN
      );
    // CodeMirror's cursor sits half its own width left of the position.
    const expectInPlace = () => {
      const [drawnCaret, drawnBreak] = lefts();
      expect(Math.abs(drawnCaret - (f.view.coordsAtPos(caret)?.left ?? 0))).toBeLessThan(1.5);
      expect(Math.abs(drawnBreak - (f.view.coordsAtPos(lineBreak)?.left ?? 0))).toBeLessThan(1.5);
    };
    expectInPlace();
    const before = lefts();
    f.send({
      protocol: PROTOCOL_VERSION,
      type: "editor-config",
      lintGutter: false,
      proseLint: false,
      spellcheck: true,
      ...font,
      lineHeight: "cozy",
      contentWidth: "medium",
    });
    await expect.poll(() => f.view.dom.style.cssText).toContain("--quoll-editor-font-");
    await settled();
    expectInPlace();
    for (const [i, left] of lefts().entries()) {
      expect(Math.abs(left - before[i])).toBeGreaterThan(2);
    }
  });

  it.each([
    ["right-to-left letters", "abc \u05d0\u05d1\u05d2\u05d3"],
    ["a number after right-to-left letters", "\u05d0\u05d1\u05d2\u05d3 12"],
    ["wrapped right-to-left text", `abc ${"\u05d0\u05d1\u05d2\u05d3 ".repeat(50)}\u05d0\u05d1`],
    // Past 4096 characters CodeMirror no longer works out the direction of a line.
    ["a very long line", `${"word ".repeat(900)}\u05d0\u05d1\u05d2\u05d3`],
  ])("puts the line-break band after the last row of %s", async (_name, line) => {
    const doc = `${line}\nend\n`;
    const f = await open(doc, theme);
    await select(f, [line.length, line.length + 1], [doc.length, doc.length]);
    f.view.dispatch({ scrollIntoView: true });
    await settled();
    const band = f.view.dom.querySelector(".quoll-secondary-line-break")?.getBoundingClientRect();
    const text = f.win.document.createRange();
    text.selectNodeContents(f.view.contentDOM.querySelector(".cm-line") ?? f.view.contentDOM);
    const rects = [...text.getClientRects()];
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    const lastRow = rects.filter((rect) => rect.bottom > bottom - 5);
    expect(rects.length > lastRow.length).toBe(line.length > 100);
    if (!band) {
      throw new Error("No line-break band");
    }
    const right = Math.max(...lastRow.map((rect) => rect.right));
    expect(Math.abs(band.left - right)).toBeLessThan(1.5);
    expect(band.top).toBeLessThan(bottom);
    expect(band.bottom).toBeGreaterThan(bottom);
  });

  it("draws nothing of its own for a single selection", async () => {
    const doc = "first line\n\nsecond line\n";
    const f = await open(doc, theme);
    const own = () =>
      f.view.dom.querySelectorAll(
        ".quoll-secondary-selection, .quoll-secondary-line-break, .cm-cursor"
      ).length;
    await select(f, [0, 12], [14, 16], [18, 18]);
    expect(own()).toBeGreaterThan(0);
    await select(f, [0, 12]);
    expect(own()).toBe(0);
    await select(f, [3, 3]);
    expect(own()).toBe(0);
  });
});
