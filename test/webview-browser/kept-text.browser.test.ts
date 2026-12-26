// The handover of kept text with real frames, real Web Locks and real storage:
// happy-dom has no locks, and no page that ends.

import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bodyThemeAttrs,
  THEME_KINDS,
  themeVarsCss,
  // @ts-expect-error -- untyped .mjs, dev-only tooling module
} from "../../scripts/preview/vscode-theme-palettes.mjs";
import {
  buildAliveMessage,
  buildKeptTextDoneMessage,
  type HostToWebview,
  type KeptTextMessage,
  PROTOCOL_VERSION,
  type ThemeKind,
  type WebviewToHost,
} from "../../src/shared/protocol.js";

const SEED = "text of a\n";

let frames: HTMLIFrameElement[] = [];
const clearStorage = () => {
  localStorage.clear();
  sessionStorage.clear();
};
beforeEach(clearStorage);
afterEach(() => {
  for (const frame of frames) {
    frame.remove();
  }
  frames = [];
  clearStorage();
});

/** A Quoll page whose host seeds it and answers no Edit. */
async function openPage({ place = "local", theme = "light" as ThemeKind } = {}) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "width:600px;height:300px;border:0";
  const { className } = bodyThemeAttrs(theme);
  frame.srcdoc = `<!doctype html><html><head>
    <link rel="stylesheet" href="/__quoll-production/index.css">
    <style>${themeVarsCss(theme)}</style></head>
    <body class="${className}"><div id="root" ${place && `data-place="${place}"`} data-name="notes/a.md"></div></body></html>`;
  const loaded = new Promise((resolve) => {
    frame.onload = resolve;
  });
  frames.push(frame);
  document.body.append(frame);
  await loaded;
  const win = frame.contentWindow as Window & typeof globalThis;
  const messages: WebviewToHost[] = [];
  const send = (message: HostToWebview) => win.postMessage(message, "*");
  Object.defineProperty(win, "acquireVsCodeApi", {
    value: () => ({
      getState: () => undefined,
      setState: () => {},
      postMessage(message: WebviewToHost) {
        messages.push(message);
        if (message.type === "ready") {
          send({
            protocol: PROTOCOL_VERSION,
            type: "document",
            content: SEED,
            docVersion: 1,
            themeKind: theme,
            canWrite: true,
            eol: "\n",
            externalEpoch: 0,
            epochGeneration: 1,
            settledEditId: 0,
          });
        }
      },
    }),
  });
  const script = win.document.createElement("script");
  script.type = "module";
  script.src = "/__quoll-production/index.js";
  win.document.body.append(script);
  await expect.poll(() => win.document.querySelector(".cm-content")?.textContent).toBeTruthy();
  await expect
    .poll(() => win.document.querySelector(".cm-content")?.getAttribute("contenteditable"))
    .toBe("true");
  return {
    frame,
    win,
    send,
    kept: () => messages.filter((m): m is KeptTextMessage => m.type === "kept-text"),
    async type(text: string) {
      const content = win.document.querySelector<HTMLElement>(".cm-content") as HTMLElement;
      content.focus();
      expect(win.document.execCommand("insertText", false, text)).toBe(true);
      // CodeMirror reads the DOM change one task later.
      await expect
        .poll(() => EditorView.findFromDOM(content)?.state.doc.toString())
        .toContain(text);
    },
  };
}

const keptKeys = () =>
  [localStorage, sessionStorage].flatMap((storage) =>
    Object.keys(storage).filter((key) => key.startsWith("quoll.kept."))
  );

describe("kept text between pages", () => {
  it("goes from a closed page to the next one, and is gone once its host took it", async () => {
    const a = await openPage();
    await a.type("TYPED ");
    a.frame.remove();
    expect(keptKeys()).toHaveLength(1);

    const b = await openPage();
    await expect.poll(() => b.kept().length).toBe(1);
    const [message] = b.kept();
    expect(message).toMatchObject({
      name: "notes/a.md",
      texts: [`TYPED ${SEED}`],
      complete: true,
    });
    b.send(buildKeptTextDoneMessage(message?.id ?? "", true));
    await expect.poll(keptKeys).toEqual([]);
  });

  it("reaches a living page at the next `alive`, and another one when its host fails", async () => {
    const b = await openPage();
    const c = await openPage();
    const a = await openPage();
    await a.type("TYPED ");
    // The third look stores it while the page lives: nobody may take it yet.
    await expect.poll(keptKeys, { timeout: 6000 }).toHaveLength(1);
    b.send(buildAliveMessage());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(b.kept()).toEqual([]);

    a.frame.remove();
    // The lock is freed when the page ends, a moment after the frame is gone.
    await expect
      .poll(() => {
        b.send(buildAliveMessage());
        return b.kept().length;
      })
      .toBe(1);
    const id = b.kept()[0]?.id ?? "";
    c.send(buildAliveMessage());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(c.kept()).toEqual([]);

    b.send(buildKeptTextDoneMessage(id, false));
    await expect
      .poll(() => {
        b.send(buildAliveMessage());
        c.send(buildAliveMessage());
        return c.kept().length;
      })
      .toBe(1);
    expect(b.kept()).toHaveLength(1);
    c.send(buildKeptTextDoneMessage(id, true));
    await expect.poll(keptKeys).toEqual([]);
  });

  it("is free again when its receiver ends without an answer", async () => {
    const a = await openPage();
    await a.type("TYPED ");
    a.frame.remove();
    const b = await openPage();
    await expect.poll(() => b.kept().length).toBe(1);
    b.frame.remove();
    const c = await openPage();
    await expect
      .poll(() => {
        c.send(buildAliveMessage());
        return c.kept().length;
      })
      .toBe(1);
  });
});

/** WCAG contrast of the banner's text on its own background. */
function contrast(win: Window & typeof globalThis, element: Element): number {
  const canvas = win.document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
  const paint = (color: string) => {
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
  };
  const luminance = () => {
    const [r = 0, g = 0, b = 0] = [...canvas.getImageData(0, 0, 1, 1).data]
      .slice(0, 3)
      .map((c) => c / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const style = win.getComputedStyle(element);
  const page = win.getComputedStyle(win.document.body).backgroundColor;
  paint("white");
  paint(page);
  paint(style.backgroundColor);
  const back = luminance();
  paint(style.color);
  const front = luminance();
  return (Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05);
}

describe("the banner that no copy can be kept", () => {
  it.each([...THEME_KINDS] as ThemeKind[])("is readable in %s", async (theme) => {
    const { win } = await openPage({ place: "", theme });
    const banner = win.document.querySelector(".quoll-banner");
    expect(banner?.textContent).toContain("cannot keep a recovery copy");
    expect(banner?.getBoundingClientRect().height).toBeGreaterThan(10);
    expect(contrast(win, banner as Element)).toBeGreaterThanOrEqual(4.5);
  });
});
