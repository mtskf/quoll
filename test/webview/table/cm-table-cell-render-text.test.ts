// @vitest-environment happy-dom
// What a cell renders when nothing special is going on: plain text, inline code
// spans, backslash escapes, HTML-escaping of raw `<`/`>`/`&`, and mixed content
// in source order.
// The second describe pins those same renders through the one property innerHTML
// CANNOT see — that adjacent text, escape, inert-source and leftover-delimiter
// runs collapse into ONE text node. `a\|b` appears in both: above as the markup
// `a|b`, below as a single text node. A renderer that emitted three nodes whose
// text happened to concatenate to `a|b` would satisfy the first and fail the
// second, which is why the two live together.
import { describe, expect, it, vi } from "vitest";

import { renderCellInline } from "../../../src/webview/cm/table/cell-render.js";
import { html, htmlWithoutTooltip } from "./helpers/cell-render-fixtures.js";

describe("renderCellInline — text, code spans and escapes", () => {
  it("renders plain text as a single text node", () => {
    const nodes = renderCellInline("hello");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0].textContent).toBe("hello");
  });

  it("returns an empty array for an empty string", () => {
    expect(renderCellInline("")).toEqual([]);
  });

  it("renders inline `code` as <code>", () => {
    const nodes = renderCellInline("use `git diff`");
    expect(html(nodes)).toBe("use <code>git diff</code>");
  });

  // CommonMark §6.1 code spans. Every expected render below is what
  // commonmark.js 0.31.2 produces for the same source: a span opens on a
  // backtick run of ANY length and closes only on the next run of exactly the
  // same length; a run with no such closer is literal text as a whole.
  it.each([
    // An unmatched run stays literal — no empty <code>.
    ["``", "``"],
    ["a `` b", "a `` b"],
    ["`a``", "`a``"],
    // A run of a different length is not a closer; it is span content.
    ["`a``b`", "<code>a``b</code>"],
    ["``a`b``", "<code>a`b</code>"],
    ["``x``` y``", "<code>x``` y</code>"],
    // A wider opener closes on the FIRST run of its width, not a later one.
    ["```a``` ```b```", "<code>a</code> <code>b</code>"],
    // Multi-backtick spans own their content: no emphasis, image or nested code.
    ["``x``", "<code>x</code>"],
    ["``*x*``", "<code>*x*</code>"],
    ["`` `a` ``", "<code>`a`</code>"],
    ["``![a](https://example.com/p.png)``", "<code>![a](https://example.com/p.png)</code>"],
    // One leading + trailing space is stripped when both are present and the
    // content is not all spaces.
    ["`` x ``", "<code>x</code>"],
    ["` a `", "<code>a</code>"],
    ["``  x  ``", "<code> x </code>"],
    ["` a`", "<code> a</code>"],
    ["`  `", "<code>  </code>"],
    // An escaped backtick is not part of the opener run.
    ["\\```x``", "`<code>x</code>"],
  ])("renders %s as commonmark.js does", (raw, expected) => {
    expect(html(renderCellInline(raw))).toBe(expected);
  });

  // GFM tables (spec example 200): `\|` is the cell's pipe even inside a code
  // span, so only the `|` renders — for every fence width.
  it.each([
    ["`a\\|b`", "<code>a|b</code>"],
    ["``a\\|b``", "<code>a|b</code>"],
    ["`\\|\\|`", "<code>||</code>"],
  ])("renders the pipe escape in code span %s as |", (raw, expected) => {
    expect(html(renderCellInline(raw))).toBe(expected);
  });

  // Each code span's search for `\|` must stay inside that span's content, or
  // many short spans before a late escape cost a suffix scan apiece (quadratic).
  // Wall-clock cannot separate the two (a suffix indexOf is too fast at testable
  // sizes), so this counts the characters the `\|` searches examine.
  it("bounds the pipe-escape search work of many code spans to the cell length", () => {
    const raw = `${"`a` ".repeat(1000)}\`x\\|y\``;
    let work = 0;
    const indexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ): number {
      const found = indexOf.call(this, search, from);
      if (search === "\\|") {
        // Characters this search examined, up to its match or the end.
        work += (found === -1 ? this.length : found + 1) - Math.max(0, from ?? 0);
      }
      return found;
    });
    try {
      expect(html(renderCellInline(raw))).toContain("<code>x|y</code>");
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * raw.length);
  });

  it("decodes escaped pipe `\\|` to a literal `|` in text", () => {
    const nodes = renderCellInline("a\\|b");
    expect(html(nodes)).toBe("a|b");
  });

  it("HTML-escapes raw `<` / `>` / `&` in plain text", () => {
    const nodes = renderCellInline("a < b & c > d");
    expect(html(nodes)).toBe("a &lt; b &amp; c &gt; d");
  });

  it("renders mixed content in source order", () => {
    const nodes = renderCellInline("pre [link](https://e.test) mid `code` end");
    expect(htmlWithoutTooltip(nodes)).toBe(
      'pre <a href="https://e.test" rel="noopener noreferrer">link</a> mid <code>code</code> end'
    );
  });
});

// renderReadonly merging is the part innerHTML CANNOT see — adjacent text /
// escape / inert-source / leftover-delimiter runs must collapse to ONE text
// node. Pin it by node count, not innerHTML (Codex plan review Conf 92).
describe("renderReadonly text-node topology (merging is not vacuous)", () => {
  it("merges an escape into surrounding text (`a\\|b` -> one text node `a|b`)", () => {
    const nodes = renderCellInline("a\\|b");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0].textContent).toBe("a|b");
  });
  it("merges an inert unsafe construct into surrounding text (one node)", () => {
    const nodes = renderCellInline("x[bad](javascript:1)y");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].textContent).toBe("x[bad](javascript:1)y");
  });
  it("merges unmatched delimiters into text (`x**unclosed` -> one node)", () => {
    const nodes = renderCellInline("x**unclosed");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].textContent).toBe("x**unclosed");
  });
  it("merges an escaped pipe inside emphasis into one text child of <em>", () => {
    const nodes = renderCellInline("*a\\|b*");
    expect(nodes).toHaveLength(1);
    expect((nodes[0] as Element).tagName).toBe("EM");
    expect(nodes[0].childNodes).toHaveLength(1);
    expect(nodes[0].textContent).toBe("a|b");
  });
});
