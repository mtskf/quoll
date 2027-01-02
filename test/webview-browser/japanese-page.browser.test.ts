// The page with the shipped Japanese table, through the production bundle: the
// controls are in Japanese, and the longer or wider texts still fit where the column
// and the sidebar are at their narrowest.
import { afterEach, expect, it } from "vitest";
import ja from "../../l10n/bundle.l10n.ja.json";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { settled } from "./helpers/frames.js";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

let fixture: Awaited<ReturnType<typeof productionPasteFixture>> | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

async function mount(width: number, doc = `# 見出し\n\n${"fox ".repeat(1200)}\n`) {
  fixture = await productionPasteFixture(doc, "\n", true, "MacIntel", ja);
  fixture.frame.style.cssText += `;width:${width}px;height:600px`;
  const { win } = fixture;
  const get = (selector: string): HTMLElement => {
    const el = win.document.querySelector<HTMLElement>(selector);
    if (!el) {
      throw new Error(`${selector} not found`);
    }
    return el;
  };
  return { ...fixture, get };
}

/** Everything a control says: its own text, tooltip, placeholder and name. */
function textsOf(root: HTMLElement): string[] {
  return [root, ...root.querySelectorAll<HTMLElement>("*")].flatMap((el) => [
    ...[...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? ""),
    ...["title", "placeholder", "aria-label"].map((name) => el.getAttribute(name) ?? ""),
  ]);
}
const english = (root: HTMLElement) =>
  textsOf(root).filter((text) => /[A-Za-z]{2,}/.test(text) && !/[ぁ-んァ-ヶ一-龠]/.test(text));

/** The texts of `els` that reach out of their own element or out of `box`. */
function overflowing(box: HTMLElement, els: Iterable<HTMLElement>): string[] {
  const outer = box.getBoundingClientRect();
  return [...els]
    .filter((el) => {
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      const text = range.getBoundingClientRect();
      const own = el.getBoundingClientRect();
      return (
        text.left < own.left - 0.5 ||
        text.right > own.right + 0.5 ||
        own.left < outer.left ||
        own.right > outer.right
      );
    })
    .map((el) => el.textContent ?? "");
}

it("fits the outline and its settings in the narrowest sidebar (180px)", async () => {
  const f = await mount(600);
  f.get(".quoll-editor").style.setProperty("--quoll-outline-sidebar-width", "180px");
  f.get(".quoll-outline-toggle").click();
  f.get(".quoll-outline-pin").click();
  f.get(".quoll-outline-settings").click();
  await settled();
  const sidebar = f.get(".quoll-outline-sidebar");
  expect(sidebar.getBoundingClientRect().width).toBeCloseTo(181, 0); // and its border
  // "Aa" and "A" are samples of a typeface and a size.
  expect(english(sidebar).filter((text) => text !== "Aa")).toEqual([]);
  expect(f.get(".quoll-settings-label").textContent).toBe("フォント");

  const popover = f.get(".quoll-settings-popover");
  const texts = popover.querySelectorAll<HTMLElement>("button, .quoll-settings-heading");
  expect(texts).toHaveLength(19);
  expect(overflowing(popover, texts)).toEqual([]);
  expect(popover.scrollWidth).toBeLessThanOrEqual(popover.clientWidth);
});

// 400px: the count is at its narrowest beside the field. 300px: on a line of its own.
it.each([800, 400, 300])("shows the whole match count in a %ipx window", async (width) => {
  const f = await mount(width);
  const key = { key: "ƒ", code: "KeyF", metaKey: true, altKey: true, bubbles: true };
  const event = new f.win.KeyboardEvent("keydown", key);
  Object.defineProperty(event, "keyCode", { value: 70 });
  f.view.contentDOM.dispatchEvent(event);
  const widget = f.get(".quoll-find-widget");
  const input = f.get('[aria-label="検索"]') as HTMLInputElement;
  const count = f.get(".quoll-find-count");
  const search = async (text: string) => {
    input.value = text;
    input.dispatchEvent(new f.win.Event("input", { bubbles: true }));
    await settled();
  };
  await search("fox");
  await expect.poll(() => count.textContent).toBe("? / 1200");
  expect(english(widget).filter((text) => !["Aa", "ab"].includes(text))).toEqual([]);
  expect(overflowing(widget, [count])).toEqual([]);
  await search("no such text");
  await expect.poll(() => count.textContent).toBe("結果なし");
  expect(overflowing(widget, [count])).toEqual([]);
  // The browser has its reason in English only.
  f.get('[aria-label="正規表現を使用する"]').click();
  await search("(");
  expect(f.get(".quoll-find-error").textContent).toBe("正規表現が無効です");
  expect(input.title).toBe("正規表現が無効です");
  // The longest counts that English has room for.
  for (const key of ["{0} of {1}", "{0} of {1}+"] as const) {
    count.textContent = ja[key].replace("{0}", "?").replace("{1}", "19999");
    expect(overflowing(widget, [count])).toEqual([]);
  }
});

it("marks the page as Japanese, but not the text of the document", async () => {
  const f = await mount(600);
  f.get(".quoll-outline-toggle").click();
  await settled();
  expect(f.win.document.documentElement.lang).toBe("ja");
  expect(f.view.contentDOM.getAttribute("lang")).toBe("");
  expect(f.view.contentDOM.getAttribute("spellcheck")).toBe("true");
  expect(f.get(".quoll-outline-item").getAttribute("lang")).toBe("");
});

it("has CodeMirror's go-to-line dialog in Japanese", async () => {
  const f = await mount(600);
  const event = new f.win.KeyboardEvent("keydown", {
    key: "©",
    code: "KeyG",
    metaKey: true,
    altKey: true,
    bubbles: true,
  });
  Object.defineProperty(event, "keyCode", { value: 71 });
  f.view.contentDOM.dispatchEvent(event);
  expect(f.get(".cm-goto-line").textContent).toBe("移動先の行:  移動×");
  expect(english(f.get(".cm-goto-line"))).toEqual([]);
});

it("shows a notice in Japanese", async () => {
  const f = await mount(600, "# one\n");
  f.send({ protocol: PROTOCOL_VERSION, type: "format-document" });
  const notice = f.get(".quoll-notice-host");
  await expect
    .poll(() => notice.textContent)
    .toBe("ドキュメントのフォーマット: 変更は必要ありませんでした。×");
  expect(english(notice)).toEqual([]);
});

it("shows a lint message in Japanese, in the tooltip and to the host", async () => {
  const f = await mount(600, "# one\n\n### three\n");
  const message =
    "見出しのレベルは 1 つずつ増やしてください。h1 の次に h3 があります (h2 までを想定)。";
  await expect
    .poll(() => f.messages.flatMap((m) => (m.type === "lint-diagnostics" ? m.diagnostics : [])))
    .toContainEqual(expect.objectContaining({ code: "heading-increment", message }));
  const mark = f.get(".quoll-lint-mark-warning");
  const box = mark.getBoundingClientRect();
  mark.dispatchEvent(
    new f.win.MouseEvent("mousemove", {
      bubbles: true,
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    })
  );
  await expect
    .poll(() => f.win.document.querySelector(".quoll-lint-tooltip")?.textContent)
    .toBe(`${message} (heading-increment)`);
});
