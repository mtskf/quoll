// @vitest-environment happy-dom

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { gfmParser } from "../../../src/markdown/gfm-parser.js";
import { MAX_HREF_LENGTH } from "../../../src/shared/protocol.js";
import { createClipboardPaste } from "../../../src/webview/cm/paste/clipboard-paste.js";

import { decideTablePaste } from "../../../src/webview/cm/paste/html-table-paste.js";
import { htmlToMarkdown } from "../../../src/webview/cm/paste/html-to-markdown.js";
import { htmlTableToGfm } from "../../../src/webview/cm/paste/index.js";
import { renderCellInline } from "../../../src/webview/cm/table/cell-render.js";
import { linkTargets } from "./link-targets.js";

const IDSP = String.fromCharCode(0x3000);
const NNBSP = String.fromCharCode(0x202f);

describe("htmlTableToGfm — structure", () => {
  it("converts a thead + tbody table to GFM", () => {
    const html =
      "<table><thead><tr><th>A</th><th>B</th></tr></thead>" +
      "<tbody><tr><td>1</td><td>2</td></tr></tbody></table>";
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });

  it("uses the first row as the header when there is no thead", () => {
    const html = "<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>";
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });

  it("pads ragged body rows to the widest row without truncating", () => {
    const html =
      "<table><tr><td>a</td><td>b</td></tr>" +
      "<tr><td>c</td></tr>" + // short
      "<tr><td>d</td><td>e</td><td>f</td></tr></table>"; // wide → sets width 3
    expect(htmlTableToGfm(html)).toBe(
      "| a | b |  |\n| --- | --- | --- |\n| c |  |  |\n| d | e | f |"
    );
  });

  it("returns null when there is no table", () => {
    expect(htmlTableToGfm("<p>hello</p>")).toBeNull();
    expect(htmlTableToGfm("")).toBeNull();
  });

  it("returns null for an empty table", () => {
    expect(htmlTableToGfm("<table></table>")).toBeNull();
  });

  it("does not throw on malformed HTML", () => {
    expect(() => htmlTableToGfm("<table><tr><td>a")).not.toThrow();
    expect(htmlTableToGfm("<table><tr><td>a")).toBe("| a |\n| --- |");
  });
});

describe("htmlTableToGfm — caption & section order", () => {
  it("emits a <caption> as a paragraph above the table (not dropped)", () => {
    const html = "<table><caption>Sales 2024</caption><tr><td>A</td><td>B</td></tr></table>";
    expect(htmlTableToGfm(html)).toBe("Sales 2024\n\n| A | B |\n| --- | --- |");
  });

  it("omits a whitespace-only caption", () => {
    const table = (caption: string) =>
      `<table><caption>${caption}</caption><tr><td>A</td></tr></table>`;
    expect(htmlTableToGfm(table(IDSP))).toBe("| A |\n| --- |");
    expect(htmlTableToGfm(table(`${IDSP}<br>${NNBSP}`))).toBe("| A |\n| --- |");
  });

  it("escapes leading block markers in a caption (emitted at line start)", () => {
    // A caption is a line-start paragraph, so block constructs (heading, bullet,
    // ordered-list, thematic-break) would activate — escape the leading marker.
    expect(htmlTableToGfm("<table><caption># Q3</caption><tr><td>A</td></tr></table>")).toBe(
      "\\# Q3\n\n| A |\n| --- |"
    );
    expect(htmlTableToGfm("<table><caption>1. first</caption><tr><td>A</td></tr></table>")).toBe(
      "1\\. first\n\n| A |\n| --- |"
    );
    expect(htmlTableToGfm("<table><caption>- item</caption><tr><td>A</td></tr></table>")).toBe(
      "\\- item\n\n| A |\n| --- |"
    );
  });

  it("orders rows thead → tbody → tfoot even when tfoot precedes tbody in source", () => {
    // HTML 4 required <tfoot> before <tbody>; browsers keep source order in the
    // DOM but render the footer last. Row order must follow render order.
    const html =
      "<table><thead><tr><td>H</td></tr></thead>" +
      "<tfoot><tr><td>F</td></tr></tfoot>" +
      "<tbody><tr><td>B1</td></tr></tbody></table>";
    expect(htmlTableToGfm(html)).toBe("| H |\n| --- |\n| B1 |\n| F |");
  });

  it("does not promote a tfoot-first footer row to the GFM header (no thead)", () => {
    const html =
      "<table><tfoot><tr><td>F</td></tr></tfoot>" +
      "<tbody><tr><td>B1</td></tr><tr><td>B2</td></tr></tbody></table>";
    // header must be the first BODY row, footer stays last
    expect(htmlTableToGfm(html)).toBe("| B1 |\n| --- |\n| B2 |\n| F |");
  });
});

describe("htmlTableToGfm — cell escaping", () => {
  it("escapes pipes and backslashes so cells round-trip literally", () => {
    expect(htmlTableToGfm("<table><tr><td>a|b</td><td>c</td></tr></table>")).toContain("| a\\|b |");
    expect(htmlTableToGfm("<table><tr><td>a\\b</td><td>c</td></tr></table>")).toContain(
      "| a\\\\b |"
    );
    // literal backslash-pipe → escaped backslash + escaped pipe
    expect(htmlTableToGfm("<table><tr><td>a\\|b</td><td>c</td></tr></table>")).toContain(
      "| a\\\\\\|b |"
    );
  });

  it("neutralises explicit link/code/emphasis syntax in cell text", () => {
    expect(htmlTableToGfm("<table><tr><td>[x](y)</td><td>c</td></tr></table>")).toContain(
      "\\[x\\](y)"
    );
    expect(htmlTableToGfm("<table><tr><td>`c`</td><td>d</td></tr></table>")).toContain("\\`c\\`");
    expect(htmlTableToGfm("<table><tr><td>*b*</td><td>d</td></tr></table>")).toContain("\\*b\\*");
  });

  it("escapes underscore, tilde and angle-bracket so emphasis/strike/HTML stay literal", () => {
    // _ (emphasis), ~ (GFM strikethrough), < (raw-HTML / autolink) must not
    // re-activate as live formatting when a cell round-trips as literal text.
    expect(htmlTableToGfm("<table><tr><td>_i_</td><td>c</td></tr></table>")).toContain("\\_i\\_");
    expect(htmlTableToGfm("<table><tr><td>~~s~~</td><td>c</td></tr></table>")).toContain(
      "\\~\\~s\\~\\~"
    );
    // `a<x>b`: DOMParser drops the unknown `<x>` element (no text), leaving `ab`
    // — so use a bare `<` that survives as text to assert the angle-bracket escape.
    expect(htmlTableToGfm("<table><tr><td>a &lt; b</td><td>c</td></tr></table>")).toContain("\\<");
  });

  it("escapes `=` so a pasted cell with literal ==x== stays literal (not a highlight)", () => {
    // `==…==` is Quoll's inline highlight mark (like `~~` for strikethrough), so
    // a cell containing literal `==x==` must round-trip escaped, not as a live
    // highlight. Each `=` is backslash-escaped (mirrors the `~` handling above).
    expect(htmlTableToGfm("<table><tr><td>==x==</td><td>c</td></tr></table>")).toContain(
      "\\=\\=x\\=\\="
    );
  });

  it("escapes ampersand so an entity-looking cell round-trips literally", () => {
    // `&copy; 2024` (from a text node) would otherwise resolve to `© 2024` in a
    // GFM renderer, breaking the literal round-trip. Escaping keeps it verbatim.
    expect(htmlTableToGfm("<table><tr><td>&amp;copy; 2024</td><td>c</td></tr></table>")).toContain(
      "\\&copy; 2024"
    );
  });

  it("leaves line-start-only constructs literal (not inline-active in a cell)", () => {
    const out = htmlTableToGfm("<table><tr><td># x</td><td>1.5</td><td>- y</td></tr></table>");
    expect(out).toContain("# x");
    expect(out).toContain("1.5");
    expect(out).toContain("- y");
    // deliberately NOT escaped
    expect(out).not.toContain("\\#");
    expect(out).not.toContain("1\\.5");
  });
});

/** Paste `text` as a cell and as a caption; return both Markdown strings. */
function pasteText(text: string): { cell: string; caption: string } {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    cell: htmlTableToGfm(`<table><tr><td>${esc}</td><td>c</td></tr></table>`) ?? "",
    caption:
      htmlTableToGfm(`<table><caption>${esc}</caption><tr><td>A</td><td>B</td></tr></table>`) ?? "",
  };
}

describe("htmlTableToGfm — raw URLs", () => {
  it.each([
    ["a query", "https://e.test/?q=a&b=c", "https://e.test/?q=a&b=c"],
    ["a query right after the host", "https://e.test?q=a", "https://e.test?q=a"],
    ["underscores", "https://e.test/a_b_c", "https://e.test/a_b_c"],
    ["inline marks", "http://e.test/_x_/~~y~~/==z==/*w*/v", "http://e.test/_x_/~~y~~/==z==/*w*/v"],
    ["a character reference", "https://e.test/?a=1&copy;=2", "https://e.test/?a=1&copy;=2"],
    ["a numeric reference", "https://e.test/?a&#61;b", "https://e.test/?a&#61;b"],
    ["a pipe", "https://e.test/a|b", "https://e.test/a|b"],
    ["a backslash", "https://e.test/a\\_b", "https://e.test/a\\_b"],
    ["balanced brackets", "https://e.test/(a_b)?x[]=1", "https://e.test/(a_b)?x[]=1"],
    [
      "nested brackets",
      "https://e.test/?b=[[1,2],[3,4]]&z=1",
      "https://e.test/?b=[[1,2],[3,4]]&z=1",
    ],
    ["an unmatched opening bracket", "https://e.test/?q=[abc", "https://e.test/?q=[abc"],
    ["an unmatched closing bracket", "https://e.test/?q=a]b", "https://e.test/?q=a]b"],
    ["a trailing apostrophe", "https://e.test/?q=a_b'", "https://e.test/?q=a_b'"],
    ["a greater-than sign", "https://e.test/?q>a_b", "https://e.test/?q>a_b"],
    ["parentheses and a reference", "https://e.test/(a&lt;b)", "https://e.test/(a&lt;b)"],
    [
      "user information and an encoded host",
      "https://user@%65xample.com/a_b",
      "https://user@%65xample.com/a_b",
    ],
    ["a host without a dot", "http://localhost:3000/a_b", "http://localhost:3000/a_b"],
    ["quotes around it", "'https://e.test/a_b'", "https://e.test/a_b"],
    ["an exclamation mark before it", "!https://e.test/a\\b", "https://e.test/a\\b"],
    ["brackets opened earlier", "[see https://e.test/a_b]", "https://e.test/a_b"],
    ["an apostrophe in an earlier word", "don't https://e.test/?q=a_b'", "https://e.test/?q=a_b'"],
    ["a quotation before it", "'x' https://e.test/?q=a_b'", "https://e.test/?q=a_b'"],
    ["brackets closed before it", "[note] https://e.test/?q=a]b", "https://e.test/?q=a]b"],
    ["code closed before it", "`x` https://e.test/a`b", "https://e.test/a`b"],
    ["a quotation around the sentence", "'see it's https://e.test/a_b'", "https://e.test/a_b"],
    ["double backticks around it", "``https://e.test/a_b``", "https://e.test/a_b"],
    ["triple backticks around it", "```https://e.test/a_b```", "https://e.test/a_b"],
    ["a backtick inside double backticks", "``https://e.test/a`b``", "https://e.test/a`b"],
    ["three backticks inside double ones", "``https://e.test/a```b``", "https://e.test/a```b"],
    ["double quotes right after a letter", '参照"https://e.test/a_b"', "https://e.test/a_b"],
    ["single quotes right after a letter", "参照'https://e.test/a_b'", "https://e.test/a_b"],
    ["text right after its double quotes", '"https://e.test/a_b"を参照', "https://e.test/a_b"],
    ["an inch mark before it", '5" https://e.test/?q=a_b"', 'https://e.test/?q=a_b"'],
    ["a less-than sign before it", "1 < 2 https://e.test/?q=a_b>c", "https://e.test/?q=a_b>c"],
    ["a trailing &#X reference", "https://e.test/a_b&#X41;", "https://e.test/a_b&#X41;"],
    ["another www. address inside it", "https://www.e.test/a\\b", "https://www.e.test/a\\b"],
    ["surrounding prose", "see https://e.test/a_b, ok", "https://e.test/a_b"],
    ["parentheses around it", "(https://e.test/a_b).", "https://e.test/a_b"],
    ["square brackets around it", "[https://e.test/a]", "https://e.test/a"],
    ["emphasis marks around it", "**https://e.test/a**", "https://e.test/a"],
    ["backticks around it", "`https://e.test/a`", "https://e.test/a"],
    ["angle brackets around it", "<https://e.test/a>", "https://e.test/a"],
    ["a trailing character reference", "https://e.test/a_b&copy;", "https://e.test/a_b"],
    ["a www. address", "www.e.test/?q=a", "http://www.e.test/?q=a"],
  ])("keeps the link target of a URL with %s", (_name, text, target) => {
    const { cell, caption } = pasteText(text);
    // GFM reads a cell's `\|` as `|` before it parses the inline content.
    expect(linkTargets(cell).map((url) => url.replaceAll("\\|", "|"))).toEqual([target]);
    expect(linkTargets(caption)).toEqual([target]);
  });

  it("keeps both targets when one run of text holds two URLs", () => {
    const { cell, caption } = pasteText("[https://a.test/x_y](https://b.test/?q=1)");
    const targets = ["https://a.test/x_y", "https://b.test/?q=1"];
    expect(linkTargets(cell)).toEqual(targets);
    expect(linkTargets(caption)).toEqual(targets);
  });

  it.each([
    ["https://e.test/_x_/?q===y==", "https://e.test/_x_/?q===y=="],
    ["https://e.test/?a=1&copy;=2", "https://e.test/?a=1&copy;=2"],
    ["https://e.test/a\\_b", "https://e.test/a\\_b"],
    ["https://e.test/(a|b)&#61;c", "https://e.test/(a|b)&#61;c"],
    ["http://localhost:3000/a_b", "http://localhost:3000/a_b"],
    ["www.e.test/?q=a_b", "http://www.e.test/?q=a_b"],
  ])("shows %s in the table widget as one link with its text unchanged", (text, target) => {
    const cell = pasteText(text).cell.split("\n")[0].slice(2, -" | c |".length);
    const host = document.createElement("div");
    host.append(...renderCellInline(cell));
    expect(host.textContent).toBe(text);
    const links = host.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe(text);
    expect(links[0].getAttribute("href")).toBe(target);
  });

  it.each([
    ["_b", 1],
    ["_b", 0],
    ["&copy;", 1],
    ["&copy;", 0],
  ])(
    "links a URL ending in %s only up to the length the widget accepts (over by %i)",
    (end, over) => {
      const start = "https://e.test/";
      const text = `${start + "a".repeat(MAX_HREF_LENGTH + over - start.length - end.length - 1) + end}z`;
      const cell = pasteText(text).cell.split("\n")[0].slice(2, -" | c |".length);
      const host = document.createElement("div");
      host.append(...renderCellInline(cell));
      expect(host.textContent).toBe(text);
      expect(host.querySelectorAll("a")).toHaveLength(over ? 0 : 1);
    }
  );

  it("writes a URL whose only special character is a pipe with no raw pipe", () => {
    const link = "[https\\://e\\.test/a\\|b](https://e.test/a&#124;b)";
    const { cell, caption } = pasteText("https://e.test/a|b");
    expect(cell.split("\n")).toEqual([`| ${link} | c |`, "| --- | --- |"]);
    expect(caption.split("\n")[0]).toBe(link);
    expect(linkTargets(cell)).toEqual(["https://e.test/a|b"]);
    const host = document.createElement("div");
    host.append(...renderCellInline(link));
    expect(host.textContent).toBe("https://e.test/a|b");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://e.test/a|b");
  });

  it("keeps marks literal in the label of a URL that needs an encoded destination", () => {
    const { cell, caption } = pasteText("https://e.test/a^b^~c~:x:*d*&copy;=2");
    const nodes = new Set<string>();
    for (const md of [cell, caption]) {
      gfmParser.parse(md).iterate({ enter: (node) => void nodes.add(node.name) });
    }
    expect(nodes).toContain("Link");
    for (const name of ["Superscript", "Subscript", "Emoji", "Emphasis"]) {
      expect(nodes).not.toContain(name);
    }
  });

  it.each([
    ["/var/www.example.com/access_log", "/var/www\\.example\\.com/access\\_log"],
    ["ftp://www.e.test/a_b", "ftp\\://www\\.e\\.test/a\\_b"],
    ["old-www.e.test/a_b", "old-www\\.e\\.test/a\\_b"],
    ["x_www.e.test/a_b", "x\\_www.e.test/a\\_b"],
    ["www.my_file", "www.my\\_file"],
  ])("does not link the www. in %s", (text, cell) => {
    const md = pasteText(text).cell;
    expect(md).toContain(`| ${cell} |`);
    expect(linkTargets(md)).toEqual([]);
    const host = document.createElement("div");
    host.append(...renderCellInline(cell));
    expect(host.textContent).toBe(text);
    expect(host.querySelector("a")).toBeNull();
  });

  it("escapes the text around a URL", () => {
    expect(pasteText("==x== https://e.test/a_b &copy; a_b").cell).toContain(
      "| \\=\\=x\\=\\= <https://e.test/a_b> \\&copy; a\\_b |"
    );
  });

  it("leaves a URL bare when nothing in its run of text needs escaping", () => {
    expect(pasteText("https://e.test/a?b").cell).toContain("| https://e.test/a?b |");
  });

  it("escapes text that only contains a scheme or sits inside a word", () => {
    expect(pasteText("https://_x_").cell).toContain("| https://\\_x\\_ |");
    expect(pasteText("xhttps://e.test/a_b").cell).toContain("| xhttps://e.test/a\\_b |");
  });

  // The first four hold many URLs in one token; the others, one long URL.
  it.each([
    ["URLs", "", "[https://a/]"],
    ["URLs with a semicolon", "", "[https://a/;]"],
    ["URLs written with a label", "", "[!www.a.b/c]"],
    ["www. addresses in code", "", "`www.a.b/`"],
    ["open brackets", "https://a/_", "["],
    ["closing parentheses", "https://a/_", ")"],
    ["quotes", "'https://a/_", "'"],
    ["backticks", `${"`".repeat(9)}https://a/_`, "a`"],
    ["character references", "https://a/_", "&a;"],
  ])("converts a long run of %s in linear time", (_name, prefix, unit) => {
    const text = (prefix + unit.repeat(500_000 / unit.length)).replace(/&/g, "&amp;");
    const start = performance.now();
    expect(htmlTableToGfm(`<table><tr><td>${text}</td></tr></table>`)).not.toBeNull();
    // On one machine: linear 0.02-0.25 s, quadratic 3-8 s, depending on its load.
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe("htmlTableToGfm — cell text extraction", () => {
  it("turns <br> and inner newlines into a single space", () => {
    expect(htmlTableToGfm("<table><tr><td>a<br>b</td><td>c</td></tr></table>")).toContain(
      "| a b |"
    );
    expect(htmlTableToGfm("<table><tr><td>a\n  b</td><td>c</td></tr></table>")).toContain(
      "| a b |"
    );
  });

  it("keeps U+3000 and U+202F inside a cell while folding ASCII whitespace", () => {
    expect(
      htmlTableToGfm(`<table><tr><td><b>東京${IDSP}大阪</b>  \n 10${NNBSP}%</td></tr></table>`)
    ).toContain(`| 東京${IDSP}大阪 10${NNBSP}% |`);
  });

  it("keeps Unicode spaces at cell edges and in an otherwise empty cell", () => {
    const html = `<table><tr><td><br> \t${IDSP}本文${IDSP} <br></td><td>${IDSP}</td><td> ${NNBSP}B${NNBSP} </td></tr></table>`;
    expect(htmlTableToGfm(html)).toBe(
      `| ${IDSP}本文${IDSP} | ${IDSP} | ${NNBSP}B${NNBSP} |\n| --- | --- | --- |`
    );
    const spacer = htmlToMarkdown(`<table><tr><td>${IDSP}</td></tr></table>`);
    expect(spacer).toEqual({ markdown: `| ${IDSP} |\n| --- |`, emittedMarkdownSyntax: false });
  });

  it("drops U+200B and U+FEFF but keeps ZWJ in cells and prose", () => {
    const zwsp = String.fromCharCode(0x200b);
    const bom = String.fromCharCode(0xfeff);
    const zwj = String.fromCharCode(0x200d);
    const source = `a${zwsp}b${bom}c${zwj}d`;
    const expected = `abc${zwj}d`;
    expect(htmlTableToGfm(`<table><tr><td>${source}</td></tr></table>`)).toBe(
      `| ${expected} |\n| --- |`
    );
    expect(htmlToMarkdown(`<p>${source}</p>`)?.markdown).toBe(expected);
  });

  it("separates block-element boundaries so text does not glue", () => {
    expect(
      htmlTableToGfm("<table><tr><td><div>a</div><div>b</div></td><td>c</td></tr></table>")
    ).toContain("| a b |");
  });

  it("treats <center> as a block boundary inside a cell (does not glue)", () => {
    // <center> is block-level in every browser and common in newsletter/email HTML;
    // omitting it from BLOCK_TAGS glued adjacent sections into one word.
    expect(
      htmlTableToGfm("<table><tr><td><center>a</center><center>b</center></td></tr></table>")
    ).toContain("| a b |");
  });

  it("does not leak <script>/<style> text into a cell", () => {
    const out = htmlTableToGfm(
      "<table><tr><td><script>alert(1)</script>foo</td><td><style>.x{}</style>bar</td></tr></table>"
    );
    expect(out).toContain("| foo | bar |");
    expect(out).not.toContain("alert");
    expect(out).not.toContain(".x{");
  });

  it("excludes form-control values (textarea/select) from a cell", () => {
    const gfm = htmlTableToGfm(
      "<table><tr><td>a<textarea>secret</textarea></td>" +
        "<td>b<select><option>x</option></select></td></tr></table>"
    );
    expect(gfm).toBe("| a | b |\n| --- | --- |");
  });

  it("excludes nested-table rows and cells", () => {
    const html =
      "<table><tr><th>H1</th><th>H2</th></tr>" +
      "<tr><td>a</td><td>b<table><tr><td>NESTED</td></tr></table></td></tr></table>";
    const out = htmlTableToGfm(html);
    // exactly 3 output lines: header, delimiter, one body row (nested row excluded)
    expect(out?.split("\n").length).toBe(3);
    expect(out).toBe("| H1 | H2 |\n| --- | --- |\n| a | b NESTED |");
  });
});

describe("htmlTableToGfm — mixed-content fragments", () => {
  it("returns null when prose precedes the table (defer, do not drop the prose)", () => {
    expect(htmlTableToGfm("<p>intro</p><table><tr><td>A</td><td>B</td></tr></table>")).toBeNull();
  });

  it("returns null when prose follows the table", () => {
    expect(htmlTableToGfm("<table><tr><td>A</td><td>B</td></tr></table><p>outro</p>")).toBeNull();
  });

  it("returns null when the fragment carries two top-level tables", () => {
    expect(
      htmlTableToGfm("<table><tr><td>A</td></tr></table><table><tr><td>B</td></tr></table>")
    ).toBeNull();
  });

  it("still converts a plain single table wrapped in <meta>/whitespace", () => {
    // The browser wraps a table copy in <meta>/<style>; those carry no prose
    // (no text node / SKIP_TAGS), so a normal single-table copy still converts.
    const html = "<meta charset='utf-8'>\n  <table><tr><td>A</td><td>B</td></tr></table>\n  ";
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |");
  });

  it("still converts when SKIP_TAGS siblings (<style>/<script>) carry non-empty text", () => {
    // Pins the SKIP_TAGS skip branch of hasTextOutsideTable: <style>/<script>
    // text must NOT be treated as prose (else a browser-wrapped copy would defer).
    // The <meta> case above is a void element and would pass even without the
    // skip — this uses text-bearing SKIP_TAGS to actually exercise it.
    const html =
      "<style>.x{color:red}</style><table><tr><td>A</td><td>B</td></tr></table>" +
      "<script>var y=1;</script>";
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |");
  });

  it("still converts when a text-less sibling element (<img>/<hr>) sits beside the table", () => {
    // Deliberate text-only boundary (Codex review): a media/void sibling does NOT
    // defer. Deferring would be strictly worse — plain-text paste preserves the
    // <img> no better AND loses the table structure. Pin the intended behaviour.
    const html =
      "<table><tr><td>A</td><td>B</td></tr></table><img src='https://example.com/x.png'><hr>";
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |");
  });
});

describe("htmlTableToGfm — colspan / rowspan spread", () => {
  it("expands colspan into empty cells keeping columns aligned", () => {
    const html =
      "<table><tr><td colspan='2'>X</td><td>Y</td></tr>" +
      "<tr><td>a</td><td>b</td><td>c</td></tr></table>";
    expect(htmlTableToGfm(html)).toBe("| X |  | Y |\n| --- | --- | --- |\n| a | b | c |");
  });

  it("spreads a rowspan with an empty placeholder so lower rows do not shift", () => {
    const html = "<table><tr><td>A</td><td rowspan='2'>B</td></tr>" + "<tr><td>C</td></tr></table>";
    // C must stay under A (col 0); an empty placeholder sits under B (col 1)
    expect(htmlTableToGfm(html)).toBe("| A | B |\n| --- | --- |\n| C |  |");
  });

  it("drains non-contiguous pending columns (empty gap between two rowspans)", () => {
    const html =
      "<table><tr><td rowspan='2'>A</td><td>B</td><td rowspan='2'>C</td></tr>" +
      "<tr><td>M</td></tr></table>";
    // M lands in the middle column; col 0 and col 2 are placeholders
    expect(htmlTableToGfm(html)).toBe("| A | B | C |\n| --- | --- | --- |\n|  | M |  |");
  });

  it("treats colspan=0 / rowspan=0 as 1 (no span-to-end)", () => {
    expect(htmlTableToGfm("<table><tr><td colspan='0'>X</td><td>Y</td></tr></table>")).toBe(
      "| X | Y |\n| --- | --- |"
    );
  });

  it("spreads a cell with both colspan and rowspan (2x2 merge block)", () => {
    // The most common merged-cell shape from spreadsheets. The 2x2 region is the
    // anchor + three empty cells; the next row's cell must land in column 2.
    const html =
      "<table><tr><td colspan='2' rowspan='2'>M</td><td>X</td></tr>" +
      "<tr><td>Y</td></tr>" +
      "<tr><td>a</td><td>b</td><td>c</td></tr></table>";
    expect(htmlTableToGfm(html)).toBe(
      "| M |  | X |\n| --- | --- | --- |\n|  |  | Y |\n| a | b | c |"
    );
  });

  it("degrades a colspan overrunning a pending column without crashing", () => {
    // Dirty HTML: a rowspan from row 0 and a colspan in row 1 overlap.
    const html =
      "<table><tr><td rowspan='2'>A</td><td>B</td></tr>" +
      "<tr><td colspan='2'>M</td></tr></table>";
    const out = htmlTableToGfm(html);
    expect(out).not.toBeNull();
    expect(out?.split("\n").length).toBe(3);
  });
});

describe("htmlTableToGfm — caps", () => {
  it("returns null for over-length input", () => {
    const huge = `<table><tr><td>${"x".repeat(2 * 1024 * 1024)}</td></tr></table>`;
    expect(htmlTableToGfm(huge)).toBeNull();
  });

  it("returns null when rectangular padding would exceed the cell cap", () => {
    // one 1000-col header row + 60 single-cell rows → 61 * 1000 = 61000 > 50000
    const wide = `<tr>${"<td>x</td>".repeat(1000)}</tr>`;
    const narrow = "<tr><td>y</td></tr>".repeat(60);
    expect(htmlTableToGfm(`<table>${wide}${narrow}</table>`)).toBeNull();
  });

  it("returns null when the row count exceeds the cap inside one tbody", () => {
    // 5001 > MAX_HTML_TABLE_ROWS (5000), all in a single browser-implicit tbody:
    // the running cap must fire INSIDE the section, not only per top-level child.
    const rows = "<tr><td>x</td></tr>".repeat(5001);
    expect(htmlTableToGfm(`<table><tbody>${rows}</tbody></table>`)).toBeNull();
  });

  it("returns null when a single row exceeds the column cap", () => {
    // 1001 > MAX_HTML_TABLE_COLS (1000): exercises the in-loop col cap + placed guard.
    const row = `<tr>${"<td>x</td>".repeat(1001)}</tr>`;
    expect(htmlTableToGfm(`<table>${row}</table>`)).toBeNull();
  });

  it("returns null when empty rows drain-balloon past the cell cap", () => {
    // One 1000-wide row makes pending.length 1000, so every later EMPTY <tr> drains
    // to width 1000. 1000 wide + 60 empty rows → 61 * 1000 > 50000. Pins the
    // running (incremental) rectangle cap that bounds drain/skip cells, which the
    // `placed` counter never sees.
    const wide = `<tr>${"<td>x</td>".repeat(1000)}</tr>`;
    const empties = "<tr></tr>".repeat(60);
    expect(htmlTableToGfm(`<table>${wide}${empties}</table>`)).toBeNull();
  });
});

describe("htmlTableToGfm — security", () => {
  it("drops a link href (only the visible text survives)", () => {
    const out = htmlTableToGfm(
      "<table><tr><td><a href='javascript:alert(1)'>click</a></td><td>ok</td></tr></table>"
    );
    expect(out).toContain("click");
    expect(out).not.toContain("javascript");
  });

  it("drops an image src/alt (cell is empty)", () => {
    const out = htmlTableToGfm(
      "<table><tr><td><img src='https://evil.test/x.png' alt='pic'></td><td>ok</td></tr></table>"
    );
    expect(out).toBe("|  | ok |\n| --- | --- |");
    expect(out).not.toContain("evil");
    expect(out).not.toContain("pic");
  });

  it("escapes Markdown syntax in table cells", () => {
    // A cell full of gate-adjacent characters: --- , pipes, a would-be link.
    const html =
      "<table><tr><td>---</td><td>a|b</td></tr>" +
      "<tr><td>[x](javascript:alert(1))</td><td>c</td></tr></table>";
    const gfm = htmlTableToGfm(html);
    expect(gfm).toBe("| --- | a\\|b |\n| --- | --- |\n| \\[x\\](javascript:alert(1)) | c |");
  });
});

// --- Handler ---

function mount(doc: string, canWrite = true) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        EditorState.readOnly.of(!canWrite),
        createClipboardPaste({ canWrite: () => canWrite, post: () => {}, onFailure: () => {} })
          .extension,
      ],
    }),
  });
  return view;
}

function firePaste(view: EditorView, data: { html?: string; text?: string }): Event {
  const store = new Map<string, string>();
  if (data.html !== undefined) {
    store.set("text/html", data.html);
  }
  if (data.text !== undefined) {
    store.set("text/plain", data.text);
  }
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: (type: string) => store.get(type) ?? "" },
  });
  view.contentDOM.dispatchEvent(event);
  return event;
}

describe("clipboard paste — table", () => {
  it("inserts a GFM table for an HTML-table paste and consumes the event", () => {
    const view = mount("");
    const event = firePaste(view, {
      html: "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
    });
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toContain("| A | B |");
    expect(view.state.doc.toString()).toContain("| --- | --- |");
    view.destroy();
  });

  it("blank-line separates a table pasted mid-content", () => {
    const view = mount("hello");
    view.dispatch({ selection: { anchor: 5 } });
    firePaste(view, { html: "<table><tr><td>A</td><td>B</td></tr></table>" });
    expect(view.state.doc.toString()).toBe("hello\n\n| A | B |\n| --- | --- |\n");
    view.destroy();
  });

  it("blank-line separates a table pasted between existing text (non-empty after)", () => {
    // Caret in the MIDDLE: `after` = "world" (no leading newline) exercises the
    // blockSuffix `else → "\n\n"` branch, which the end-anchored case never hits.
    const view = mount("helloworld");
    view.dispatch({ selection: { anchor: 5 } });
    firePaste(view, { html: "<table><tr><td>A</td><td>B</td></tr></table>" });
    expect(view.state.doc.toString()).toBe("hello\n\n| A | B |\n| --- | --- |\n\nworld");
    view.destroy();
  });

  it("uses a single newline suffix when one blank line already follows (\\n branch)", () => {
    // `after` starts with a single "\n" → blockSuffix returns "\n" (not "\n\n").
    const view = mount("hello\nworld");
    view.dispatch({ selection: { anchor: 5 } }); // caret right before the "\n"
    firePaste(view, { html: "<table><tr><td>A</td><td>B</td></tr></table>" });
    expect(view.state.doc.toString()).toBe("hello\n\n| A | B |\n| --- | --- |\n\nworld");
    view.destroy();
  });

  it("preserves prose alongside a converted table", () => {
    const view = mount("");
    firePaste(view, {
      html: "<p>intro</p><table><tr><td>A</td><td>B</td></tr></table>",
      text: "intro\nA\tB",
    });
    expect(view.state.doc.toString()).toBe("intro\n\n| A | B |\n| --- | --- |\n");
    view.destroy();
  });

  it("defers a non-table HTML paste (does not convert)", () => {
    const view = mount("");
    firePaste(view, { html: "<p>rich text</p>", text: "rich text" });
    expect(view.state.doc.toString()).not.toContain("---");
    view.destroy();
  });

  it("defers when there is no text/html flavour (no GFM table produced)", () => {
    const view = mount("");
    firePaste(view, { text: "plain" });
    // The handler stayed out (returned false); CM's own plain-text paste may run,
    // but no GFM table was produced.
    expect(view.state.doc.toString()).not.toContain("| --- |");
    view.destroy();
  });

  it("swallows a table paste in a read-only editor without inserting", () => {
    const view = mount("", false);
    const event = firePaste(view, {
      html: "<table><tr><td>A</td><td>B</td></tr></table>",
    });
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("");
    view.destroy();
  });
});

it("table decision preserves framing and surrounding prose", () => {
  const state = EditorState.create({
    doc: "beforeTARGETafter",
    selection: { anchor: 6, head: 12 },
  });
  const decision = decideTablePaste(state, "<table><tr><td>A</td></tr></table>");
  expect(decision).not.toBeNull();
  const { from, to } = decision!;
  expect({ from, to }).toEqual({ from: 6, to: 12 });
  const insert = decision!.render(state, from, to);
  expect(state.update({ changes: { from, to, insert } }).state.doc.toString()).toBe(
    "before\n\n| A |\n| --- |\n\nafter"
  );
  const live = state.update({ changes: { from: 0, insert: "intro\n\n" } }).state;
  expect(decision!.render(live, from + 7, to + 7)).toBe(insert);
});
