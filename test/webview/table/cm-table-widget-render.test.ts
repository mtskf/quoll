// @vitest-environment happy-dom
// What `toDOM` produces and what a click on it does: DOM shape, cell escaping,
// the offset stamps, the link/image URL gates, the resource-base threading that
// resolves a relative in-cell image, and the caret and link activation
// routing of clicks. Fixtures live in helpers/widget-fixtures.ts.
import { EditorState, type Extension, type Transaction } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";

import { parseTable } from "../../../src/markdown/table/index.js";
import {
  MAX_HREF_LENGTH,
  PROTOCOL_VERSION,
  type WebviewToHost,
} from "../../../src/shared/protocol.js";
import {
  quollTableLinkOpen,
  quollTableLinkOpener,
  tryOpenLinkAt,
} from "../../../src/webview/cm/link-handlers.js";
import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";
import { tableBlockField } from "../../../src/webview/cm/table/table-field.js";
import { TableBlockWidget } from "../../../src/webview/cm/table/table-widget.js";
import type { PostMessageHost } from "../../../src/webview/safe-post-message.js";
import { settledState } from "../helpers/settled-state.js";
import { settledMount } from "../helpers/settled-view.js";
import { makeWidget, mockView, SRC, stubView } from "./helpers/widget-fixtures.js";

describe("TableBlockWidget.toDOM", () => {
  it("renders a wrapper <div> containing <table> with <thead>, <tbody>, and one <tr> per row", () => {
    const src = "| H1 | H2 |\n| -- | -- |\n| a1 | a2 |\n| b1 | b2 |";
    const dom = makeWidget(src).toDOM(mockView);
    // Widget root is a <div> wrapper (NOT <table>) — see table-widget.ts
    // for rationale (margin→padding to align CM measure with click target).
    expect(dom.tagName).toBe("DIV");
    expect(dom.classList.contains("quoll-table-block")).toBe(true);
    // Block-widget marker (CL slice): the `quoll-block` class is the hook
    // for the `margin: 0` measurement invariant (styles.css, widget
    // layer). Pinned here so a future refactor that drops the marker fails
    // loudly instead of silently regressing click→caret accuracy.
    expect(dom.classList.contains("quoll-block")).toBe(true);
    expect(dom.querySelector("table")).not.toBeNull();
    const thead = dom.querySelector("thead");
    const tbody = dom.querySelector("tbody");
    expect(thead).not.toBeNull();
    expect(tbody).not.toBeNull();
    expect(thead?.querySelectorAll("tr").length).toBe(1);
    expect(thead?.querySelectorAll("th").length).toBe(2);
    expect(tbody?.querySelectorAll("tr").length).toBe(2);
    expect(tbody?.querySelectorAll("td").length).toBe(4);
  });

  it("writes header cell text into <th>", () => {
    const src = "| Name | Role |\n| - | - |\n| a | b |";
    const dom = makeWidget(src).toDOM(mockView);
    const ths = dom.querySelectorAll("th");
    expect(ths[0].textContent).toBe("Name");
    expect(ths[1].textContent).toBe("Role");
  });

  it("applies per-column text-align from delimiter alignment", () => {
    const src = "| L | C | R |\n| :- | :-: | -: |\n| 1 | 2 | 3 |";
    const dom = makeWidget(src).toDOM(mockView);
    const ths = dom.querySelectorAll("th");
    expect(ths[0].style.textAlign).toBe("left");
    expect(ths[1].style.textAlign).toBe("center");
    expect(ths[2].style.textAlign).toBe("right");
    const tds = dom.querySelectorAll<HTMLElement>("tbody td");
    expect(tds[0].style.textAlign).toBe("left");
    expect(tds[1].style.textAlign).toBe("center");
    expect(tds[2].style.textAlign).toBe("right");
  });

  it("omits text-align for default-aligned columns", () => {
    const src = "| A | B |\n| - | - |\n| 1 | 2 |";
    const dom = makeWidget(src).toDOM(mockView);
    const ths = dom.querySelectorAll("th");
    expect(ths[0].style.textAlign).toBe("");
    expect(ths[1].style.textAlign).toBe("");
  });

  it("routes safe in-cell URLs through renderCellInline (live <a href>)", () => {
    const src = "| Link |\n| - |\n| [docs](https://example.com) |";
    const dom = makeWidget(src).toDOM(mockView);
    const a = dom.querySelector("tbody a");
    expect(a).not.toBeNull();
    expect(a?.getAttribute("href")).toBe("https://example.com");
    expect(a?.textContent).toBe("docs");
  });

  it("keeps in-cell links tabbable (no tabindex=-1 on <a>)", () => {
    // Contract pin: renderCellInline must never set tabindex=-1 on anchors.
    const src = "| [home](https://example.com) | b |\n| - | - |\n| c | d |";
    const dom = makeWidget(src).toDOM(mockView);
    const anchors = dom.querySelectorAll("a");
    expect(anchors.length).toBeGreaterThan(0);
    for (const a of anchors) {
      expect(a.getAttribute("tabindex")).not.toBe("-1");
    }
  });

  it("renders an unsafe in-cell URL as inert text (no <a>, no <img>)", () => {
    const src = "| Link |\n| - |\n| [x](javascript:alert(1)) |";
    const dom = makeWidget(src).toDOM(mockView);
    expect(dom.querySelector("tbody a")).toBeNull();
    expect(dom.querySelector("tbody img")).toBeNull();
    expect(dom.querySelector("tbody td")?.textContent).toBe("[x](javascript:alert(1))");
  });

  it("renders `**bold**` / `*em*` cell content as live <strong> / <em> (widget-level C6b scope)", () => {
    const src = "| **bold** |\n| - |\n| *em* |";
    const dom = makeWidget(src).toDOM(mockView);
    const headerStrong = dom.querySelector("thead th strong");
    const bodyEm = dom.querySelector("tbody td em");
    expect(headerStrong).not.toBeNull();
    expect(headerStrong?.textContent).toBe("bold");
    expect(bodyEm).not.toBeNull();
    expect(bodyEm?.textContent).toBe("em");
    expect(dom.querySelector("thead th")?.textContent).toBe("bold");
    expect(dom.querySelector("tbody td")?.textContent).toBe("em");
  });

  it("renders `_em_` cell content as a live <em> (C6c-prereq delimiter-stack)", () => {
    const src = "| _em_ |\n| - |\n| plain |";
    const dom = makeWidget(src).toDOM(mockView);
    const headerEm = dom.querySelector("thead th em");
    expect(headerEm).not.toBeNull();
    expect(headerEm?.textContent).toBe("em");
    expect(dom.querySelector("thead th")?.textContent).toBe("em");
  });

  it("marks header cells with scope=col (native column-header association)", () => {
    const src = "| A | B |\n| - | - |\n| 1 | 2 |";
    const dom = makeWidget(src).toDOM(mockView);
    const ths = dom.querySelectorAll("thead th");
    expect(ths.length).toBe(2);
    for (const th of ths) {
      expect(th.getAttribute("scope")).toBe("col");
    }
    for (const td of dom.querySelectorAll("tbody td")) {
      expect(td.getAttribute("scope")).toBeNull();
    }
  });

  it("ignoreEvent() returns true so CodeMirror does not synthesise state updates from widget DOM", () => {
    const src = "| A |\n| - |\n| 1 |";
    expect(makeWidget(src).ignoreEvent()).toBe(true);
  });

  it("estimatedHeight grows with the row count (header row + body rows + block padding)", () => {
    // 30 px per rendered row plus 24 px of block padding — the default theme,
    // unwrapped cells. The browser suite checks it against a real render.
    const header = "| A | B |\n| - | - |";
    expect(makeWidget(header).estimatedHeight).toBe(30 + 24);
    const body = Array.from({ length: 12 }, (_, i) => `| ${i} | x |`).join("\n");
    expect(makeWidget(`${header}\n${body}`).estimatedHeight).toBe(30 * 13 + 24);
  });

  it("eq() is true for the same slice and node offset and false when slice differs", () => {
    const src = "| A |\n| - |\n| 1 |";
    const a = makeWidget(src, 2);
    const parsed = parseTable(src, 0, src.length);
    if (parsed === null) {
      throw new Error("fixture must parse");
    }
    const b = new TableBlockWidget(parsed, src, 2);
    expect(a.eq(b)).toBe(true);
    const otherSrc = "| A |\n| - |\n| 2 |";
    const parsedOther = parseTable(otherSrc, 0, otherSrc.length);
    if (parsedOther === null) {
      throw new Error("fixture must parse");
    }
    const c = new TableBlockWidget(parsedOther, otherSrc, 2);
    expect(a.eq(c)).toBe(false);
  });

  // The `other instanceof TableBlockWidget` short-circuit is a defensive
  // invariant: CM6's RangeSet eq() pipeline can call eq() across
  // heterogeneous widget types when block widgets share the same range.
  it("eq() returns false when other is a different WidgetType subclass (instanceof guard)", () => {
    class OtherWidget extends WidgetType {
      toDOM(): HTMLElement {
        return document.createElement("span");
      }
    }
    const a = makeWidget("| A |\n| - |\n| 1 |", 0);
    expect(a.eq(new OtherWidget())).toBe(false);
  });

  it("eq() is reflexive for the same instance", () => {
    const a = makeWidget("| A |\n| - |\n| 1 |", 0);
    expect(a.eq(a)).toBe(true);
  });

  it("eq() is false for the same slice at different node offsets", () => {
    const src = "| A |\n| - |\n| 1 |";
    expect(makeWidget(src).eq(makeWidget(src, 2))).toBe(false);
  });

  it("renders a row whose cell count differs from the header (no padding, no truncation)", () => {
    const src = "| A | B |\n| - | - |\n| only-one |";
    const dom = makeWidget(src).toDOM(mockView);
    const tds = dom.querySelectorAll("tbody td");
    expect(tds.length).toBe(1);
    expect(tds[0].textContent).toBe("only-one");
  });

  it("renders a header-only table (zero body rows) with an empty <tbody>", () => {
    const src = "| H |\n| - |";
    const dom = makeWidget(src).toDOM(mockView);
    expect(dom.querySelector("thead tr th")?.textContent).toBe("H");
    const tbody = dom.querySelector("tbody");
    expect(tbody).not.toBeNull();
    expect(tbody?.querySelectorAll("tr").length).toBe(0);
  });

  it("stamps each cell with its block-relative LF-internal source offset (data-cell-from)", () => {
    const src = "| a | b |\n| - | - |\n| c | d |";
    const table = parseTable(src, 0, src.length);
    if (!table) {
      throw new Error("fixture parse failed");
    }
    const dom = new TableBlockWidget(table, src, 0).toDOM(mockView);
    const head = dom.querySelectorAll("thead th");
    expect((head[0] as HTMLElement).dataset.cellFrom).toBe("2"); // 'a' at "| a"→2
    expect((head[1] as HTMLElement).dataset.cellFrom).toBe("6"); // 'b' at "| a | b"→6
  });

  it("click on a cell dispatches a caret at that cell's source offset", () => {
    const src = "| a | b |\n| - | - |\n| c | d |";
    const table = parseTable(src, 0, src.length);
    if (!table) {
      throw new Error("fixture parse failed");
    }
    const dispatched: unknown[] = [];
    const stub = stubView(dispatched);
    const dom = new TableBlockWidget(table, src, 0).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const bodyCells = dom.querySelectorAll("tbody td");
    const expected = Number((bodyCells[1] as HTMLElement).dataset.cellFrom); // 'd'
    (bodyCells[1] as HTMLElement).click();
    expect(dispatched).toEqual([{ selection: { anchor: expected } }]);
  });

  it("click on the widget margin (no cell) falls back to the block start", () => {
    const src = "| a |\n| - |";
    const table = parseTable(src, 0, src.length);
    if (!table) {
      throw new Error("fixture parse failed");
    }
    const dispatched: unknown[] = [];
    const stub = stubView(dispatched, undefined, undefined, 7);
    const dom = new TableBlockWidget(table, src, 0).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    dom.click(); // the root div, not a cell
    expect(dispatched).toEqual([{ selection: { anchor: 7 } }]);
  });

  it("includes the node offset for a cell click and uses the block start for a margin click", () => {
    const src = "| a |\n| - |";
    const table = parseTable(src, 0, src.length);
    if (!table) {
      throw new Error("fixture parse failed");
    }
    const dispatched: unknown[] = [];
    const stub = stubView(dispatched);
    const dom = new TableBlockWidget(table, src, 2).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const th = dom.querySelector("thead th") as HTMLElement;
    expect(th.dataset.cellFrom).toBe("4");
    th.click();
    dom.click();
    expect(dispatched).toEqual([{ selection: { anchor: 4 } }, { selection: { anchor: 0 } }]);
  });

  // C6b smoke #5 follow-up — plain click on a widget-internal link must NOT
  // navigate the browser. cell-render's `<a>` listener swallows the default,
  // and the bubbled click then triggers the widget's caret-dispatch path so
  // reveal-on-caret fires and the user can edit the link source.
  it("plain click on an <a> inside the widget DISPATCHES caret to the containing cell offset (reveal-on-caret takes over)", () => {
    const src = "| Link |\n| - |\n| [docs](https://example.com) |";
    const dispatched: Array<{ selection?: { anchor: number } }> = [];
    const stub = stubView(dispatched, undefined, undefined, 17);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    expect(a).not.toBeNull();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    a?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    // The dispatch lands at the containing cell's data-cell-from offset.
    const td = a?.closest("td") as HTMLElement | null;
    const expected = 17 + Number(td?.dataset.cellFrom);
    const sel = dispatched.find((tr) => tr.selection)?.selection;
    expect(sel).toEqual({ anchor: expected });
  });

  it("Cmd/Ctrl-click on an absolute https <a> routes through the sink (no caret dispatch)", () => {
    const src = "| Link |\n| - |\n| [docs](https://example.com) |";
    const dispatched: unknown[] = [];
    const opened: string[] = [];
    const stub = stubView(dispatched, undefined, opened);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    expect(a).not.toBeNull();
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      opened.length = 0;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      a?.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true); // native nav suppressed
      expect(opened).toEqual(["https://example.com"]); // routed through the host gate
    }
    expect(dispatched).toEqual([]);
  });

  it("Cmd/Ctrl-click on an absolute mailto <a> routes through the sink", () => {
    const src = "| Link |\n| - |\n| [mail](mailto:a@b.test) |";
    const dispatched: unknown[] = [];
    const opened: string[] = [];
    const stub = stubView(dispatched, undefined, opened);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    expect(a?.getAttribute("href")).toBe("mailto:a@b.test");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
    a?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(opened).toEqual(["mailto:a@b.test"]);
    expect(dispatched).toEqual([]);
  });

  it("Cmd/Ctrl-click places the caret when the opener facet is unbound", () => {
    const src = "| Link |\n| - |\n| [doc](./readme.md) |";
    const dispatched: Array<{ selection?: { anchor: number } }> = [];
    const stub = stubView(dispatched, undefined, undefined, 23);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    expect(a).not.toBeNull();
    expect(a?.getAttribute("href")).toBe("./readme.md");
    const td = a?.closest("td") as HTMLElement | null;
    const expected = 23 + Number(td?.dataset.cellFrom);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      dispatched.length = 0;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      a?.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      const sel = dispatched.find((tr) => tr.selection)?.selection;
      expect(sel).toEqual({ anchor: expected });
    }
  });

  // Widget-level pin parallel to the inline-link Cmd/Ctrl test above.
  it("Cmd/Ctrl-click on a CHILD element inside an autolink <a> routes through the sink (closest('a'))", () => {
    const src = "| Link |\n| - |\n| <https://example.com> |";
    const dispatched: unknown[] = [];
    const opened: string[] = [];
    const stub = stubView(dispatched, undefined, opened);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    if (a === null) {
      throw new Error("anchor must exist");
    }
    expect(a.getAttribute("href")).toBe("https://example.com");
    const child = document.createElement("span");
    child.textContent = a.textContent ?? "";
    a.textContent = "";
    a.appendChild(child);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      opened.length = 0;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      child.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(opened).toEqual(["https://example.com"]);
    }
    expect(dispatched).toEqual([]);
  });

  // Descendant-safe modifier-click guard.
  it("Cmd/Ctrl-click on a CHILD element inside <a> routes through the sink (closest('a') guard)", () => {
    const src = "| Link |\n| - |\n| [docs](https://example.com) |";
    const dispatched: unknown[] = [];
    const opened: string[] = [];
    const stub = stubView(dispatched, undefined, opened);
    const dom = makeWidget(src).toDOM(stub);
    stub.contentDOM.appendChild(dom);
    const a = dom.querySelector("a");
    if (a === null) {
      throw new Error("anchor must exist");
    }
    const child = document.createElement("span");
    child.textContent = "docs";
    a.textContent = "";
    a.appendChild(child);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      opened.length = 0;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      child.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(opened).toEqual(["https://example.com"]);
    }
    expect(dispatched).toEqual([]);
  });
});

describe("table link activation in EditorView", () => {
  const primaryClicks = [{}, { metaKey: true }, { ctrlKey: true }];

  function mountLink(href: string, opener: Extension, label = "target") {
    const link = `[${label}](${href})`;
    const doc = `Intro.\n\n| Link |\n| --- |\n| ${link} |\n\n# Heading\n`;
    const view = settledMount({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [quollMarkdownLanguage(), tableBlockField, opener],
      }),
    });
    return { view, cellFrom: doc.indexOf(link), headingFrom: doc.indexOf("# Heading") };
  }

  function clickLink(anchor: HTMLAnchorElement, keys: MouseEventInit) {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...keys });
    anchor.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }

  it.each([
    ["workspace Markdown", "other.md", "open-link"],
    ["workspace source file", "./foo.ts", "open-link"],
    ["HTTPS", "https://example.com", "open-external"],
    ["mailto", "mailto:a@b.test", "open-external"],
  ] as const)("%s modifier-click posts exactly one message for %s", (_kind, href, type) => {
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view } = mountLink(href, quollTableLinkOpener({ postMessage }));
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.getAttribute("href")).toBe(href);
      for (const keys of [{ metaKey: true }, { ctrlKey: true }]) {
        postMessage.mockClear();
        clickLink(anchor, keys);
        expect(postMessage).toHaveBeenCalledExactlyOnceWith({
          protocol: PROTOCOL_VERSION,
          type,
          href,
        });
        expect(view.state.selection.main.head).toBe(0);
      }
    } finally {
      view.destroy();
    }
  });

  it("opens an entity-space-prefixed https URL externally, trimmed, like prose", () => {
    const href = "&#32;https://example.com";
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view } = mountLink(href, quollTableLinkOpener({ postMessage }), "site");
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      clickLink(anchor, { metaKey: true });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        protocol: PROTOCOL_VERSION,
        type: "open-external",
        href: "https://example.com",
      });
      expect(anchor.title).toMatch(/^(Cmd|Ctrl)\+click to open$/);
    } finally {
      view.destroy();
    }
  });

  it("opens an at-cap https URL behind an entity space with one trimmed post", () => {
    const atCap = `https://example.com/${"a".repeat(MAX_HREF_LENGTH - "https://example.com/".length)}`;
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view } = mountLink(`&#32;${atCap}`, quollTableLinkOpener({ postMessage }), "site");
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.title).toMatch(/^(Cmd|Ctrl)\+click to open$/);
      clickLink(anchor, { metaKey: true });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        protocol: PROTOCOL_VERSION,
        type: "open-external",
        href: atCap,
      });
    } finally {
      view.destroy();
    }
  });

  it("posts the same decoded destination with leading space as prose", () => {
    const href = "&#32;notes.md";
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view } = mountLink(href, quollTableLinkOpener({ postMessage }), "note");
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.getAttribute("href")).toBe("notes.md");
      clickLink(anchor, { metaKey: true });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        protocol: PROTOCOL_VERSION,
        type: "open-link",
        href: " notes.md",
      });

      const prose = settledState(
        EditorState.create({ doc: `See [note](${href})`, extensions: [quollMarkdownLanguage()] })
      );
      const prosePost = vi.fn<PostMessageHost["postMessage"]>();
      expect(tryOpenLinkAt(prose, 6, { postMessage: prosePost }, () => {})).toBe(true);
      expect(prosePost.mock.calls).toEqual(postMessage.mock.calls);
    } finally {
      view.destroy();
    }
  });

  it("omits the tooltip when decoded whitespace pushes a destination over the activation limit", () => {
    const safeHref = "a".repeat(MAX_HREF_LENGTH);
    const { view } = mountLink(`&#32;${safeHref}`, []);
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.getAttribute("href")).toBe(safeHref);
      expect(anchor.hasAttribute("title")).toBe(false);
    } finally {
      view.destroy();
    }
  });

  it("matching fragment moves the caret to the heading, requests scrolling, and focuses the editor", () => {
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const transactions: Transaction[] = [];
    const { view, headingFrom } = mountLink("#heading", [
      quollTableLinkOpener({ postMessage }),
      EditorView.updateListener.of((update) => transactions.push(...update.transactions)),
    ]);
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.getAttribute("href")).toBe("#heading");
      transactions.length = 0;
      expect(view.hasFocus).toBe(false);
      clickLink(anchor, { metaKey: true });
      expect(postMessage).not.toHaveBeenCalled();
      expect(view.state.selection.main.head).toBe(headingFrom);
      expect(view.state.selection.main.empty).toBe(true);
      expect(transactions.flatMap((transaction) => transaction.effects)).toContainEqual(
        EditorView.scrollIntoView(headingFrom, { y: "start" })
      );
      expect(view.hasFocus).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it.each([
    ["missing fragment", "#missing", { ctrlKey: true }],
    ["plain click", "https://example.com", {}],
  ] as const)("%s places the caret without posting", (_kind, href, keys) => {
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view, cellFrom } = mountLink(href, quollTableLinkOpener({ postMessage }));
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      expect(anchor.getAttribute("href")).toBe(href);
      clickLink(anchor, keys);
      expect(postMessage).not.toHaveBeenCalled();
      expect(view.state.selection.main.head).toBe(cellFrom);
      expect(view.state.selection.main.empty).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it.each(["other.md", "./foo.ts", "https://example.com", "mailto:a@b.test", "#heading"])(
    "cancels native clicks on %s when the opener declines or is unbound",
    (href) => {
      const decline = vi.fn(() => false);
      for (const extension of [[], quollTableLinkOpen.of(decline)]) {
        const { view, cellFrom } = mountLink(href, extension);
        try {
          for (const keys of primaryClicks) {
            view.dispatch({ selection: { anchor: 0 } });
            // Caret placement reveals the source, so resetting it mounts a fresh anchor.
            const anchor = view.contentDOM.querySelector(
              ".quoll-table-block a"
            ) as HTMLAnchorElement;
            clickLink(anchor, keys);
            expect(view.state.selection.main.head).toBe(cellFrom);
          }
        } finally {
          view.destroy();
        }
      }
      expect(decline.mock.calls).toHaveLength(2);
    }
  );

  it.each(["other.md", "./foo.ts", "https://example.com", "mailto:a@b.test"])(
    "cancels native clicks and places the caret when posting %s throws",
    (href) => {
      const postMessage = vi.fn((_message: WebviewToHost) => {
        throw new Error("transport detached");
      });
      const { view, cellFrom } = mountLink(href, quollTableLinkOpener({ postMessage }));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const keys of primaryClicks) {
          view.dispatch({ selection: { anchor: 0 } });
          // Caret placement reveals the source, so resetting it mounts a fresh anchor.
          const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
          postMessage.mockClear();
          clickLink(anchor, keys);
          expect(postMessage).toHaveBeenCalledTimes("metaKey" in keys || "ctrlKey" in keys ? 1 : 0);
          expect(view.state.selection.main.head).toBe(cellFrom);
        }
        expect(error).toHaveBeenCalledTimes(2);
      } finally {
        error.mockRestore();
        view.destroy();
      }
    }
  );

  it("opens the original destination after the DOM href is tampered with", () => {
    const postMessage = vi.fn<PostMessageHost["postMessage"]>();
    const { view } = mountLink("https://example.com", quollTableLinkOpener({ postMessage }));
    try {
      const anchor = view.contentDOM.querySelector(".quoll-table-block a") as HTMLAnchorElement;
      anchor.setAttribute("href", "javascript:alert(1)");
      clickLink(anchor, { metaKey: true });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        protocol: PROTOCOL_VERSION,
        type: "open-external",
        href: "https://example.com",
      });
      expect(view.state.selection.main.head).toBe(0);
    } finally {
      view.destroy();
    }
  });
});

describe("resource-base threading (relative in-cell images)", () => {
  const BASE = "https://csp/ws/notes/a.md";

  it("toDOM resolves a relative in-cell image against the facet base", () => {
    const src = "| ![p](./img.png) |\n| - |";
    const dom = makeWidget(src).toDOM(stubView([], BASE));
    const img = dom.querySelector<HTMLImageElement>("th img");
    expect(img?.getAttribute("src")).toBe("https://csp/ws/notes/img.png");
  });

  it("toDOM renders a traversal in-cell image inert (../ escape)", () => {
    const src = "| ![p](../x.png) |\n| - |";
    const dom = makeWidget(src).toDOM(stubView([], BASE));
    expect(dom.querySelector("img")).toBeNull();
    expect(dom.querySelector("th")?.textContent).toBe("![p](../x.png)");
  });

  it("toDOM renders a relative in-cell image inert when no base facet is set", () => {
    const src = "| ![p](./img.png) |\n| - |";
    const dom = makeWidget(src).toDOM(stubView([]));
    expect(dom.querySelector("img")).toBeNull();
    expect(dom.querySelector("th")?.textContent).toBe("![p](./img.png)");
  });

  it("updateDOM (patchRow) resolves a relative image added by a cell edit", () => {
    const srcA = "| a |\n| - |\n| plain |";
    const srcB = "| a |\n| - |\n| ![p](./img.png) |";
    const view = stubView([], BASE);
    const widgetA = makeWidget(srcA);
    const dom = widgetA.toDOM(view);
    expect(makeWidget(srcB).updateDOM(dom, view, widgetA)).toBe(true);
    const img = dom.querySelector<HTMLImageElement>("td img");
    expect(img?.getAttribute("src")).toBe("https://csp/ws/notes/img.png");
  });
});

describe("table clicks in EditorView", () => {
  it.each(["cell", "margin"])(
    "a %s click uses the shifted block position on the same root",
    (target) => {
      const doc = `Intro.\n\nSeparated prose.\n\n${SRC}\n\nTail.`;
      const state = EditorState.create({
        doc,
        extensions: [quollMarkdownLanguage(), tableBlockField],
      });
      const view = settledMount({ state, parent: document.body });
      const patch = vi.spyOn(
        TableBlockWidget.prototype as unknown as { patchDOM: () => boolean },
        "patchDOM"
      );
      const root = () => view.contentDOM.querySelector<HTMLElement>(".quoll-table-block")!;
      try {
        const before = root();
        expect(before).not.toBeNull();
        expect(view.posAtDOM(before)).toBe(doc.indexOf(SRC));
        view.dispatch({ changes: { from: 1, insert: "new" } });
        expect(root()).toBe(before);
        expect(view.posAtDOM(before)).toBe(doc.indexOf(SRC) + 3);
        expect(patch).not.toHaveBeenCalled();
        (target === "cell" ? before.querySelector("td")! : before).click();
        expect(view.state.selection.main.anchor).toBe(
          3 + (target === "cell" ? doc.indexOf("alpha") : doc.indexOf(SRC))
        );
      } finally {
        patch.mockRestore();
        view.destroy();
      }
    }
  );

  // An indented (list-nested) table starts its widget at the line start but its
  // cells two columns in; the field's per-block `nodeOffset` is what closes that
  // gap, so a click must land on the cell content, not two bytes early.
  it.each([
    ["header", "th", "A"],
    ["body", "td", "1"],
  ] as const)(
    "a %s cell click in a list-nested table lands on the cell content",
    (_which, tag, text) => {
      const doc = "- item intro:\n\n  | A | B |\n  |---|---|\n  | 1 | 2 |\n\nTail.";
      const state = EditorState.create({
        doc,
        extensions: [quollMarkdownLanguage(), tableBlockField],
      });
      const view = settledMount({ state, parent: document.body });
      try {
        const root = view.contentDOM.querySelector<HTMLElement>(".quoll-table-block");
        expect(root).not.toBeNull();
        root!.querySelector<HTMLElement>(tag)!.click();
        expect(view.state.selection.main.anchor).toBe(doc.indexOf(text));
      } finally {
        view.destroy();
      }
    }
  );
});
