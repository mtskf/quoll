// The handover of kept text with real frames, real Web Locks and real storage:
// happy-dom has no locks, and no page that ends. Also the banners, and the pause of a
// page whose host is lost.

import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import ja from "../../l10n/bundle.l10n.ja.json";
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

/** A Quoll page whose host seeds it and answers no Edit. Nor does it post `alive` by
 *  itself: the tests do. With `manualClock` the page's 1 s clocks run through `tick`. */
async function openPage({
  place = "local",
  theme = "light" as ThemeKind,
  manualClock = false,
  japanese = false,
  size = "width:600px;height:300px",
} = {}) {
  const frame = document.createElement("iframe");
  frame.style.cssText = `${size};border:0`;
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
  if (japanese) {
    (win.document.getElementById("root") as HTMLElement).dataset.l10n = JSON.stringify(ja);
  }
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
  const clocks: Array<() => void> = [];
  if (manualClock) {
    const { setInterval } = win;
    Object.defineProperty(win, "setInterval", {
      value: (run: () => void, ms: number) =>
        ms === 1000 ? clocks.push(run) : setInterval.call(win, run, ms),
    });
  }
  const script = win.document.createElement("script");
  script.type = "module";
  script.src = "/__quoll-production/index.js";
  win.document.body.append(script);
  await expect.poll(() => win.document.querySelector(".cm-content")?.textContent).toBeTruthy();
  await expect
    .poll(() => win.document.querySelector(".cm-content")?.getAttribute("contenteditable"))
    .toBe("true");
  const content = win.document.querySelector<HTMLElement>(".cm-content") as HTMLElement;
  return {
    frame,
    win,
    content,
    send,
    tick(times: number) {
      expect(clocks.length).toBeGreaterThan(0);
      for (let i = 0; i < times; i++) {
        for (const run of clocks) {
          run();
        }
      }
    },
    kept: () => messages.filter((m): m is KeptTextMessage => m.type === "kept-text"),
    async type(text: string) {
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

/** WCAG contrast of the element's text on what is painted behind it. */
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
  const behind: Element[] = [];
  for (let e: Element | null = element; e !== null; e = e.parentElement) {
    behind.unshift(e);
  }
  paint("white");
  for (const e of behind) {
    paint(win.getComputedStyle(e).backgroundColor);
  }
  const back = luminance();
  paint(win.getComputedStyle(element).color);
  const front = luminance();
  return (Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05);
}

describe("the banners", () => {
  it.each([...THEME_KINDS] as ThemeKind[])(
    "are readable together in %s: a lost host, and no copy that can be kept",
    async (theme) => {
      const { win, tick } = await openPage({ place: "", theme, manualClock: true });
      const banners = () => [...win.document.querySelectorAll(".quoll-banner")];
      expect(banners().map((b) => b.textContent)).toEqual([
        expect.stringContaining("cannot keep a recovery copy"),
      ]);
      tick(15);
      expect(banners().map((b) => b.textContent)).toEqual([
        expect.stringContaining("editing is paused"),
        expect.stringContaining("cannot keep a recovery copy"),
      ]);
      const [pause, storage] = banners() as [Element, Element];
      const button = pause.querySelector("button") as HTMLButtonElement;
      for (const element of [pause, storage, button]) {
        expect(element.getBoundingClientRect().height).toBeGreaterThan(10);
        expect(contrast(win, element)).toBeGreaterThanOrEqual(4.5);
      }
      expect(storage.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        pause.getBoundingClientRect().bottom
      );
      if (theme.startsWith("hc-")) {
        const { borderTopWidth, borderTopStyle, borderTopColor } = win.getComputedStyle(button);
        const probe = win.document.body.appendChild(win.document.createElement("i"));
        probe.style.color = "var(--vscode-contrastBorder)";
        const contrastBorder = win.getComputedStyle(probe).color;
        expect([borderTopWidth, borderTopStyle, borderTopColor]).toEqual([
          ...["1px", "solid", contrastBorder],
        ]);
      }
      const right = pause.getBoundingClientRect().right;
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(right);
    }
  );

  it("fit a narrow window in Japanese, with the button through a copy", async () => {
    const { win, tick } = await openPage({
      place: "",
      manualClock: true,
      japanese: true,
      size: "width:300px;height:600px",
    });
    tick(15);
    const [pause, storage] = win.document.querySelectorAll<HTMLElement>(".quoll-banner");
    expect(pause?.textContent).toContain("編集を一時停止しています");
    expect(storage?.textContent).toContain("復旧用のコピーを残せません");
    const button = pause?.querySelector("button") as HTMLButtonElement;
    /** At least so many characters in a line, and nothing cut off or overlapping. */
    const fits = (characters: number) => {
      const range = win.document.createRange();
      range.selectNode(pause?.firstChild as Text);
      const text = range.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const fontSize = Number.parseFloat(win.getComputedStyle(pause as Element).fontSize);
      expect(text.width).toBeGreaterThanOrEqual(characters * fontSize);
      expect(text.left).toBeGreaterThanOrEqual(0);
      expect(text.right).toBeLessThanOrEqual(box.left);
      expect(box.right).toBeLessThanOrEqual(300);
      expect(text.bottom).toBeLessThanOrEqual(600);
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
    };
    expect(button.textContent).toBe("下書きをコピー");
    fits(10);
    // The longest label.
    Object.defineProperty(win.navigator, "clipboard", {
      value: { writeText: () => Promise.reject(new Error("no")) },
    });
    button.click();
    await expect.poll(() => button.textContent).toBe("コピーできませんでした");
    fits(8);
  });
});

describe("a page whose host is lost", () => {
  it("refuses keys but moves its caret, and takes keys again after the next message", async () => {
    const page = await openPage({ manualClock: true });
    await page.type("BEFORE ");
    const view = EditorView.findFromDOM(page.content) as EditorView;
    page.tick(15);
    expect(page.win.document.activeElement).toBe(page.content);
    await userEvent.keyboard("lost{Enter}{Backspace}");
    expect(view.state.doc.toString()).toBe(`BEFORE ${SEED}`);
    expect(page.content.textContent).toBe(`BEFORE ${SEED}`.trim());
    const { head } = view.state.selection.main;
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => view.state.selection.main.head).toBe(head - 1);

    page.send(buildAliveMessage());
    await expect.poll(() => page.win.document.querySelector(".quoll-banner")).toBeNull();
    await userEvent.keyboard("!");
    await expect.poll(() => view.state.doc.toString()).toBe(`BEFORE! ${SEED}`);
  });

  it("copies the draft by keyboard alone, and gives the focus back when it goes on", async () => {
    const page = await openPage({ manualClock: true });
    await page.type("TYPED ");
    const copied: string[] = [];
    Object.defineProperty(page.win.navigator, "clipboard", {
      value: { writeText: async (text: string) => copied.push(text) },
    });
    page.tick(15);
    const button = page.win.document.querySelector<HTMLButtonElement>(".quoll-banner button");
    // From the caret backwards: the banner stands above the editor.
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(page.win.document.activeElement).toBe(button);
    expect(page.win.getComputedStyle(button as Element).outlineStyle).not.toBe("none");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => button?.textContent).toBe("Copied");
    expect(copied).toEqual([`TYPED ${SEED}`]);

    page.send(buildAliveMessage());
    await expect.poll(() => button?.isConnected).toBe(false);
    await userEvent.keyboard("!");
    const view = EditorView.findFromDOM(page.content) as EditorView;
    await expect.poll(() => view.state.doc.toString()).toBe(`TYPED !${SEED}`);
  });
});
