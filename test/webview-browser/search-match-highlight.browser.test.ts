// Real-chromium gates for how find matches look (searchPanelThemeSpec in
// cm/theme.ts): happy-dom resolves neither var() nor relative colours. Colours
// are compared as painted, so a different way to write the same look passes.
import type { EditorSelection } from "@codemirror/state";
import { afterEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

type Tokens = Record<string, string>;
type Rgba = [number, number, number, number];

// VS Code's own themes that set no match border or foreground, plus no theme.
const BORDERLESS: Record<string, Tokens> = {
  "Dark Modern": {
    background: "#1f1f1f",
    foreground: "#cccccc",
    findMatchBackground: "#9e6a03",
    findMatchHighlightBackground: "#ea5c0055",
  },
  "Light Modern": {
    background: "#ffffff",
    foreground: "#3b3b3b",
    findMatchBackground: "#a8ac94",
    findMatchHighlightBackground: "#ea5c0055",
  },
  "2026 Light": {
    background: "#ffffff",
    foreground: "#202020",
    findMatchBackground: "#0069cc40",
    findMatchHighlightBackground: "#0069cc1a",
  },
  Abyss: {
    background: "#000c18",
    foreground: "#6688cc",
    findMatchBackground: "#515c6a",
    findMatchHighlightBackground: "#eeeeee44",
  },
  "no tokens": {},
};
const DARK_2026: Tokens = {
  background: "#121314",
  foreground: "#bbbebf",
  findMatchBackground: "#27678290",
  findMatchHighlightBackground: "#27678280",
  findMatchBorder: "#3994bc",
};

const DOC =
  "fox one, fox two, **fox** three, `fox` four, [fox](https://a.test) five, ==fox== six\n";

async function mount(tokens: Tokens, doc = DOC, platform = "MacIntel") {
  // Wide enough that the runner does not scale the page down.
  await page.viewport(820, 720);
  fixture = await productionPasteFixture(doc, "\n", true, platform);
  for (const [name, value] of Object.entries(tokens)) {
    fixture.win.document.documentElement.style.setProperty(`--vscode-editor-${name}`, value);
  }
  return fixture;
}
type Fixture = Awaited<ReturnType<typeof mount>>;

function frames(f: Fixture, n = 6): Promise<void> {
  return new Promise((resolve) => {
    const tick = () => (n-- > 0 ? f.win.requestAnimationFrame(tick) : resolve());
    tick();
  });
}

// Chromium ignores `keyCode` in the KeyboardEvent init dict; CodeMirror reads it.
function press(f: Fixture, target: Element, init: KeyboardEventInit & { keyCode: number }) {
  const event = new f.win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "keyCode", { value: init.keyCode });
  target.dispatchEvent(event);
}

/** Open the widget and search for `text`; its first match becomes the current one. */
async function find(f: Fixture, text: string) {
  await f.select(0);
  const mod = f.win.navigator.platform === "MacIntel" ? "metaKey" : "ctrlKey";
  press(f, f.view.contentDOM, { key: "f", code: "KeyF", keyCode: 70, [mod]: true });
  await frames(f);
  const input = one(f, '.quoll-find-widget [aria-label="Find"]') as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new f.win.Event("input", { bubbles: true }));
  await goTo(f, text, 0);
}

/** Make the nth `text` (from 0) the current match. */
async function goTo(f: Fixture, text: string, nth: number) {
  const from = f.view.state.doc
    .toString()
    .split(text, nth + 1)
    .join(text).length;
  f.view.dispatch({ selection: { anchor: from, head: from + text.length } });
  await frames(f);
}

function one(f: Fixture, selector: string): HTMLElement {
  const el = f.win.document.querySelector<HTMLElement>(selector);
  if (!el) {
    throw new Error(`${selector} not found`);
  }
  return el;
}
const current = (f: Fixture) => one(f, ".cm-searchMatch-selected");
const other = (f: Fixture) => one(f, ".cm-searchMatch:not(.cm-searchMatch-selected)");

/** Any CSS colour, composited over an opaque `under`, as sRGB bytes. */
function paint(color: string, under?: Rgba): Rgba {
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("No 2d context");
  }
  for (const fill of under ? [`rgb(${under.slice(0, 3).join(" ")})`, color] : [color]) {
    ctx.fillStyle = "#010203";
    ctx.fillStyle = fill;
    expect(ctx.fillStyle, `unparsed colour ${fill}`).not.toBe("#010203");
    ctx.fillRect(0, 0, 1, 1);
  }
  return [...ctx.getImageData(0, 0, 1, 1).data] as Rgba;
}
/** `color` without its alpha. */
function solid(color: string): Rgba {
  const probe = document.createElement("span");
  probe.style.color = color;
  const [r, g, b] = probe.style.color.match(/[\d.]+/g) ?? [];
  return [Number(r), Number(g), Number(b), 255];
}
function luminance([r, g, b]: Rgba): number {
  const linear = [r, g, b].map((byte) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function look(f: Fixture, el: Element, tokens: Tokens) {
  const style = f.win.getComputedStyle(el);
  const under = paint(tokens.background ?? "#ffffff");
  return {
    under,
    fill: paint(style.backgroundColor, under),
    edge: paint(style.outlineColor, under),
    width: style.outlineStyle === "none" ? 0 : Number.parseFloat(style.outlineWidth),
    offset: style.outlineOffset,
    radius: style.borderRadius,
  };
}
/** The elements that hold the text of `match`, itself included. */
function textHolders(match: Element): Element[] {
  return [match, ...match.querySelectorAll("*")].filter((el) =>
    [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE)
  );
}

it("sets the current match apart when the theme's two match backgrounds are nearly equal", async () => {
  const f = await mount(DARK_2026);
  await find(f, "fox");
  const now = look(f, current(f), DARK_2026);
  const rest = look(f, other(f), DARK_2026);
  expect(contrast(now.fill, rest.fill)).toBeGreaterThan(1.5);
  // The thick edge lies outside the text, the thin one inside its box.
  expect([now.width, now.offset, now.radius]).toEqual([2, "0px", "2px"]);
  expect([rest.width, rest.offset, rest.radius]).toEqual([1, "-1px", "2px"]);
  expect(contrast(rest.edge, rest.fill)).toBeGreaterThan(1.5);
  expect(contrast(now.edge, now.under)).toBeGreaterThan(3);
});

it("uses the theme's match borders and text colours when it sets them", async () => {
  const tokens = {
    ...DARK_2026,
    findMatchBorder: "#ff0000",
    findMatchHighlightBorder: "#00ff00",
    findMatchForeground: "#ffff00",
    findMatchHighlightForeground: "#00ffff",
  };
  const f = await mount(tokens);
  await find(f, "fox");
  for (let nth = 0; nth < 6; nth++) {
    await goTo(f, "fox", nth);
    expect(look(f, current(f), tokens).edge).toEqual([255, 0, 0, 255]);
    expect(look(f, other(f), tokens).edge).toEqual([0, 255, 0, 255]);
    for (const match of f.win.document.querySelectorAll(".cm-searchMatch")) {
      const selected = match.matches(".cm-searchMatch-selected");
      for (const el of textHolders(match)) {
        expect(paint(f.win.getComputedStyle(el).color)).toEqual(
          selected ? [255, 255, 0, 255] : [0, 255, 255, 255]
        );
      }
    }
  }
});

it("leaves the text colours of the other matches alone when the theme sets none", async () => {
  const f = await mount(DARK_2026);
  const link = () => f.win.getComputedStyle(one(f, ".cm-line .quoll-tok-link")).color;
  f.win.document.documentElement.style.setProperty("--vscode-textLink-foreground", "#ff00ff");
  const before = link();
  await find(f, "fox");
  expect(one(f, ".cm-searchMatch .quoll-tok-link")).toBeTruthy();
  expect(link()).toBe(before);
});

for (const [name, tokens] of Object.entries(BORDERLESS)) {
  it(`keeps the current match readable and its edge visible (${name})`, async () => {
    const f = await mount(tokens);
    await find(f, "fox");
    for (let nth = 0; nth < 6; nth++) {
      await goTo(f, "fox", nth);
      const match = current(f);
      const { fill, edge, under, width } = look(f, match, tokens);
      // The theme's own colours, made opaque but for the other matches' fill.
      const {
        findMatchBackground = "rgb(234 92 0 / 0.66)",
        findMatchHighlightBackground = "rgb(234 92 0 / 0.33)",
      } = tokens;
      expect(fill).toEqual(solid(findMatchBackground));
      const rest = look(f, other(f), tokens);
      expect(rest.edge).toEqual(solid(findMatchHighlightBackground));
      expect(rest.fill).toEqual(paint(findMatchHighlightBackground, under));
      expect([width, rest.width]).toEqual([2, 1]);
      expect(contrast(edge, fill)).toBeGreaterThan(3);
      expect(contrast(edge, under)).toBeGreaterThan(3);
      const holders = textHolders(match);
      expect(holders.length).toBeGreaterThan(0);
      for (const el of holders) {
        const style = f.win.getComputedStyle(el);
        // Code and ==highlight== backgrounds would otherwise cover the fill.
        const behind = el === match ? fill : paint(style.backgroundColor, fill);
        expect(behind).toEqual(fill);
        expect(contrast(paint(style.color, behind), behind)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
}

it("paints the current match the same while the editor has focus", async () => {
  // Focused, the browser also draws its own selection over the same characters.
  const f = await mount(DARK_2026);
  await find(f, "fox");
  // Plain text, and code, whose text is in an element of its own.
  for (const nth of [0, 3]) {
    await goTo(f, "fox", nth);
    f.view.focus();
    await frames(f);
    expect(f.win.getSelection()?.toString()).toBe("fox");
    const { fill } = look(f, current(f), DARK_2026);
    const shot = await page.screenshot({ element: f.frame, base64: true, save: false });
    const image = new Image();
    image.src = `data:image/png;base64,${shot}`;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext("2d");
    ctx?.drawImage(image, 0, 0);
    const box = current(f).getBoundingClientRect();
    const scale = image.width / f.frame.getBoundingClientRect().width;
    // The corner of the box, clear of the glyphs.
    const at = [(box.right - 2) * scale, (box.top + 2) * scale].map(Math.round);
    expect([...(ctx?.getImageData(at[0], at[1], 1, 1).data ?? [])]).toEqual(fill);
  }
});

it("does not move the text when matches appear", async () => {
  const f = await mount(DARK_2026, `${DOC}\n# A fox heading\n`);
  const text = f.view.state.doc.toString();
  const at = [...text.matchAll(/fox/g)].flatMap((m) => [m.index, m.index + 3]);
  // The widget's own reserve scrolls the page, so measure from the content.
  const places = () => {
    const box = f.view.contentDOM.getBoundingClientRect();
    return at.map((pos) => {
      const c = f.view.coordsAtPos(pos);
      return c && [c.left - box.left, c.top - box.top];
    });
  };
  // Same caret line throughout: moving it would reveal other Markdown marks.
  await f.select(0, 3);
  await frames(f);
  const before = places();
  await find(f, "fox");
  expect(f.win.document.querySelectorAll(".cm-searchMatch")).toHaveLength(7);
  // A match in its own element rounds to the next 1/64 px.
  for (const [i, place] of places().entries()) {
    expect(place?.[0]).toBeCloseTo(before[i]?.[0] ?? Number.NaN, 1);
    expect(place?.[1]).toBeCloseTo(before[i]?.[1] ?? Number.NaN, 1);
  }
});

it("shows every match as current, and readable, when all are selected", async () => {
  // Off macOS a secondary selection also recolours its text.
  const f = await mount(DARK_2026, DOC, "Linux x86_64");
  await find(f, "fox");
  const input = one(f, '.quoll-find-widget [aria-label="Find"]');
  press(f, input, { key: "Enter", keyCode: 13, altKey: true });
  await frames(f);
  const matches = [...f.win.document.querySelectorAll(".cm-searchMatch-selected")];
  expect(matches).toHaveLength(6);
  expect(f.win.document.querySelectorAll(".quoll-secondary-selection")).toHaveLength(5);
  for (const match of matches) {
    const { fill } = look(f, match, DARK_2026);
    for (const el of textHolders(match)) {
      const style = f.win.getComputedStyle(el);
      expect(style.backgroundImage).toBe("none");
      expect(contrast(paint(style.color, fill), fill)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("does not dim Markdown marks inside the current match", async () => {
  const f = await mount(DARK_2026);
  await find(f, "**fox**");
  const inside = [...current(f).querySelectorAll("*")];
  expect(inside.map((el) => el.textContent)).toContain("**");
  for (const el of inside) {
    expect(f.win.getComputedStyle(el).opacity, el.outerHTML).toBe("1");
  }
});

for (const near of ["#6e7b44", "#687597", "#8454f6"]) {
  // The luminance where black and white read equally well; the last two are the
  // 8-bit colours nearest to it.
  it(`picks plain black or white next to the turning point (${near})`, async () => {
    const tokens = { background: near, foreground: "#ffffff", findMatchBackground: near };
    const f = await mount(tokens);
    await find(f, "fox");
    const { fill, edge } = look(f, current(f), tokens);
    for (const ink of [paint(f.win.getComputedStyle(current(f)).color), edge]) {
      expect([0, 255]).toContain(ink[0]);
      expect(ink).toEqual([ink[0], ink[0], ink[0], 255]);
      expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
    }
  });
}

it("clears the code and ==highlight== fills inside every match", async () => {
  const f = await mount(DARK_2026);
  const fills = () =>
    [...f.win.document.querySelectorAll(".cm-line *")].filter((el) => {
      const style = f.win.getComputedStyle(el);
      return paint(style.backgroundColor)[3] > 0 && style.boxShadow !== "none";
    });
  await f.select(0);
  expect(fills().map((el) => el.textContent)).toEqual(["fox", "fox"]);
  await find(f, "fox");
  for (let nth = 0; nth < 6; nth++) {
    await goTo(f, "fox", nth);
    const inside = [...f.win.document.querySelectorAll(".cm-searchMatch *")];
    expect(inside.length).toBeGreaterThanOrEqual(4);
    for (const el of inside) {
      const style = f.win.getComputedStyle(el);
      expect(paint(style.backgroundColor)[3], el.outerHTML).toBe(0);
      expect(style.boxShadow, el.outerHTML).toBe("none");
    }
  }
});

const WIDGET_DOC = `start

- item
  - [x] nested task

1. [x] ordered task

an entity &#169; here

\`\`\`ts
let a = 1
\`\`\`

---

stop

last
`;
for (const selected of [false, true]) {
  it(`leaves widgets and hidden markers inside a match alone (current: ${selected})`, async () => {
    const f = await mount(
      {
        ...DARK_2026,
        findMatchForeground: "#ffff00",
        findMatchHighlightForeground: "#00ffff",
      },
      WIDGET_DOC
    );
    f.frame.style.height = "700px";
    // The code block controls take their colour from this one.
    f.win.document.documentElement.style.setProperty("--vscode-foreground", "#cccccc");
    const end = WIDGET_DOC.indexOf("stop") + 4;
    const place = async () => {
      f.view.dispatch({ selection: selected ? { anchor: 0, head: end } : { anchor: end + 3 } });
      await frames(f);
    };
    // Own look only: a widget without a text colour takes the match's, like text.
    const looks = () =>
      [
        ...f.win.document.querySelectorAll(
          ".cm-line [contenteditable=false], .cm-line [contenteditable=false] *, .quoll-bullet-marker"
        ),
      ]
        .filter((el) => el.checkVisibility())
        .map((el) => {
          const style = f.win.getComputedStyle(el);
          return [
            el.getAttribute("class"),
            style.backgroundColor,
            style.boxShadow,
            style.opacity,
            el.matches("button, select, .quoll-bullet-marker") && style.webkitTextFillColor,
          ];
        });
    await place();
    const before = looks();
    const names = before.map(([name]) => name).join(" ");
    for (const name of selected
      ? ["quoll-copy-button"]
      : [
          "quoll-task-checkbox",
          "quoll-thematic-break",
          "quoll-bullet-marker",
          "quoll-copy-button",
        ]) {
      expect(names).toContain(name);
    }
    await find(f, "start");
    one(f, '[aria-label="Use regular expression"]').click();
    const input = one(f, '.quoll-find-widget [aria-label="Find"]') as HTMLInputElement;
    input.value = "start[\\s\\S]*stop";
    input.dispatchEvent(new f.win.Event("input", { bubbles: true }));
    await place();
    expect(f.win.document.querySelectorAll(".cm-searchMatch-selected").length > 0).toBe(selected);
    expect(one(f, ".cm-searchMatch .quoll-copy-button")).toBeTruthy();
    expect(looks()).toEqual(before);
  });
}

const THEME_TEXT = { findMatchForeground: "#ffff00", findMatchHighlightForeground: "#00ffff" };

for (const [name, extra] of [
  ["with the theme's text colours", THEME_TEXT],
  ["without them", {}],
] as const) {
  it(`colours the text the same in a read-only document (${name})`, async () => {
    const f = await mount({ ...DARK_2026, ...extra });
    await find(f, "fox");
    const colours = async () => {
      const seen: string[][] = [];
      for (let nth = 0; nth < 6; nth++) {
        await goTo(f, "fox", nth);
        seen.push(
          [...f.win.document.querySelectorAll(".cm-searchMatch")]
            .flatMap(textHolders)
            .map((el) => f.win.getComputedStyle(el).color)
        );
      }
      return seen;
    };
    const editable = await colours();
    expect(editable.flat().length).toBeGreaterThanOrEqual(36);
    await f.readOnly();
    expect(f.view.contentDOM.contentEditable).toBe("false");
    expect(await colours()).toEqual(editable);
  });
}

for (const [where, doc] of [
  ["body text", "a foxglove b\n\nlast\n"],
  ["a paragraph above a lone dash", "a foxglove b\n-\n\nlast\n"],
]) {
  it(`leaves a selection of part of a match its own text colour (${where})`, async () => {
    // Off macOS a secondary selection recolours its text while the window has focus.
    const f = await mount({ ...DARK_2026, ...THEME_TEXT }, doc, "Linux x86_64");
    await find(f, "foxglove");
    f.view.focus();
    f.win.dispatchEvent(new f.win.Event("focus"));
    const Selection = f.view.state.selection.constructor as typeof EditorSelection;
    f.view.dispatch({
      selection: Selection.create(
        [Selection.range(2, 5), Selection.range(doc.length - 5, doc.length - 1)],
        1
      ),
    });
    await frames(f);
    const part = one(f, ".cm-searchMatch .quoll-secondary-selection");
    expect(part.textContent).toBe("fox");
    const probe = f.win.document.body.appendChild(f.win.document.createElement("span"));
    probe.style.color = "HighlightText";
    expect(f.win.getComputedStyle(part).color).toBe(f.win.getComputedStyle(probe).color);
    expect(paint(f.win.getComputedStyle(other(f)).color)).toEqual([0, 255, 255, 255]);
  });
}

it("colours a rendered entity like the text around it", async () => {
  const f = await mount({ ...DARK_2026, ...THEME_TEXT }, "text\n\n# Title &#169; end\n");
  await find(f, "Title &#169; end");
  f.view.dispatch({ selection: { anchor: 0 } });
  await frames(f);
  const entity = one(f, ".cm-searchMatch .quoll-numeric-entity");
  for (const el of [entity, ...textHolders(other(f))]) {
    expect(paint(f.win.getComputedStyle(el).color), el.outerHTML).toEqual([0, 255, 255, 255]);
  }
});

// A lone dash under a paragraph resets its text to body colours with !important.
const NASCENT_DOC = "fox and [fox](https://a.test) foxglove\n-\n\nlast\n";

it("colours matches in a paragraph above a lone dash", async () => {
  const tokens = { ...DARK_2026, foreground: "#ffffff", findMatchBackground: "#ffffff" };
  const f = await mount(tokens, NASCENT_DOC);
  const root = f.win.document.documentElement.style;
  const colours = (match: Element) =>
    textHolders(match).map((el) => paint(f.win.getComputedStyle(el).color));
  const link = () => paint(f.win.getComputedStyle(one(f, ".quoll-tok-link")).color);
  const linkBefore = link();
  await find(f, "fox");
  expect(one(f, ".cm-searchMatch-selected .quoll-setext-nascent-raw")).toBeTruthy();
  expect(colours(current(f))).toEqual([[0, 0, 0, 255]]);
  // The theme sets no colour for the others: body text and link colours stay.
  expect(link()).toEqual(linkBefore);
  await goTo(f, "fox", 1);
  expect(colours(current(f))).toEqual([[0, 0, 0, 255]]);
  expect(colours(other(f))).toEqual([[255, 255, 255, 255]]);

  root.setProperty("--vscode-editor-findMatchForeground", "#ff0000");
  root.setProperty("--vscode-editor-findMatchHighlightForeground", "#00ffff");
  for (const nth of [0, 1]) {
    await goTo(f, "fox", nth);
    expect(colours(current(f))).toEqual([[255, 0, 0, 255]]);
    const others = [...f.win.document.querySelectorAll(".cm-searchMatch")].filter(
      (match) => match !== current(f)
    );
    expect(others.flatMap(colours)).toEqual([
      [0, 255, 255, 255],
      [0, 255, 255, 255],
    ]);
  }
});

/** Search for "fox" and select every match with the widget's Alt+Enter. */
async function selectAll(f: Fixture) {
  await find(f, "fox");
  press(f, one(f, '.quoll-find-widget [aria-label="Find"]'), {
    key: "Enter",
    keyCode: 13,
    altKey: true,
  });
  f.view.focus();
  f.win.dispatchEvent(new f.win.Event("focus"));
  await frames(f);
  const drawn = [...f.win.document.querySelectorAll(".quoll-secondary-selection")];
  expect(drawn).toHaveLength(2);
  expect(
    drawn[0].closest(".quoll-tok-link") ?? drawn[0].querySelector(".quoll-tok-link")
  ).toBeTruthy();
  return drawn;
}

it("keeps the current colour above a lone dash when all matches are selected", async () => {
  const f = await mount({ ...DARK_2026, ...THEME_TEXT }, NASCENT_DOC, "Linux x86_64");
  await selectAll(f);
  const matches = [...f.win.document.querySelectorAll(".cm-searchMatch-selected")];
  expect(matches).toHaveLength(3);
  for (const el of matches.flatMap(textHolders)) {
    const style = f.win.getComputedStyle(el);
    expect(paint(style.color), el.outerHTML).toEqual([255, 255, 0, 255]);
    expect(style.backgroundImage).toBe("none");
  }
});

async function emulateForcedColours(value: "active" | "none") {
  // Vitest leaves the session type to the provider; this is Playwright's `send`.
  const session = cdp() as unknown as { send(method: string, params: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value }],
  });
}

it("leaves the drawn selections alone in forced colours, where the fill is gone", async () => {
  await emulateForcedColours("active");
  try {
    const f = await mount({ ...DARK_2026, ...THEME_TEXT }, NASCENT_DOC);
    const probe = f.win.document.body.appendChild(f.win.document.createElement("span"));
    probe.style.cssText = "forced-color-adjust: none; color: HighlightText";
    for (const el of await selectAll(f)) {
      const style = f.win.getComputedStyle(el);
      expect(style.backgroundImage).toContain("linear-gradient");
      expect(style.color).toBe(f.win.getComputedStyle(probe).color);
    }
  } finally {
    await emulateForcedColours("none");
  }
});
