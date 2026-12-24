// The browser paints only the main selection; Quoll paints the others. Pinned on
// screenshots of the production bundle, because the native selection has no DOM
// or computed style to compare against.

import type { EditorSelection } from "@codemirror/state";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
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
  await page.viewport(820, 400);
  const f = await productionPasteFixture(doc);
  fixture = f;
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

function differing(a: ImageData, b: ImageData): number {
  const whole = { left: 0, top: 0, right: a.width, bottom: a.height };
  const other = pixels(b, whole);
  return pixels(a, whole).filter((pixel, i) => distance(pixel, other[i]) > 8).length;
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

  // Swapping which of two ranges is the main one swaps who paints each: the
  // browser or Quoll. Were one not painted, or in another colour, its whole area
  // would differ; the allowance covers edges a pixel off and glyph antialiasing.
  it.each([
    ["prose", "a **bold** and `code` word"],
    ["a heading", "## A heading"],
    ["a code block", "```js\nconst a = 1;\n```"],
    ["blank lines", "a\n\n\n\n\nb"],
    ["a wrapped line", "word ".repeat(60).trim()],
  ])("paints a secondary range over %s like the native selection", async (_name, block) => {
    const doc = `${block}\n\nbetween\n\n${block}\n\nend\n`;
    const f = await open(doc, theme);
    const second = doc.lastIndexOf(block);
    const a: Span = [1, block.length - 1];
    const b: Span = [second + 1, second + block.length - 1];
    // A caret, not nothing, where `a` goes: it reveals the same Markdown markers.
    await select(f, b, [1, 1]);
    const onlyB = await screenshot(f);
    await select(f, b, a);
    const nativeA = await screenshot(f);
    await select(f, a, b);
    const nativeB = await screenshot(f);
    const painted = differing(onlyB, nativeA);
    expect(painted).toBeGreaterThan(200);
    expect(differing(nativeA, nativeB)).toBeLessThan(painted);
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
