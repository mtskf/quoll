// @vitest-environment happy-dom
// The destination gate: which URLs the table-cell renderer turns into a live
// `<a href>` / `<img src>` / autolink, and what it renders instead when it
// refuses. Four arms of one contract — the scheme allowlist (with the entity and
// backslash bypasses that made it necessary), CommonMark destination parsing,
// the MAX_HREF_LENGTH render cap, and relative-image directory containment.
// Refusal always takes the same shape, the construct's own source rendered inert
// as text, which is why so many expectations here are the input string back.
// The cap lives here rather than with the click routing because it decides
// whether an anchor is created at all: an over-cap URL never becomes a live
// `<a>`, so no native gesture (Open Link, middle-click, drag-to-address-bar) can
// reach a URL the host's open-external sink would reject. The absolute at-cap row
// keeps its modifier-click loop because the clicks suite only ever uses short
// URLs: it is the sole pin that an at-cap href still routes through the widget
// root handler under BOTH modifiers. The autolink at-cap row asserts liveness only.
// What a link does once it IS live is cm-table-cell-render-clicks.test.ts; how
// the delimiters around it pair is cm-table-cell-render-emphasis.test.ts.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { MAX_HREF_LENGTH, PROTOCOL_VERSION } from "../../../src/shared/protocol.js";
import { quollTableLinkOpener } from "../../../src/webview/cm/link-handlers.js";
import { renderCellInline } from "../../../src/webview/cm/table/cell-render.js";
import { html, htmlWithoutTooltip } from "./helpers/cell-render-fixtures.js";
import { makeWidget } from "./helpers/widget-fixtures.js";

describe("renderCellInline — the destination gate", () => {
  it("renders an inline link [text](url) as <a href> when URL is allowed", () => {
    const nodes = renderCellInline("see [docs](https://example.com)");
    // Strip `title="…"` before comparing — the discoverability tooltip
    // resolves "Cmd" vs "Ctrl" at module load via `navigator.platform`,
    // so pinning it inline makes the snapshot platform-dependent. The
    // dedicated tooltip test (clicks suite) uses an environment-safe regex; the
    // structural snapshot should be platform-agnostic.
    expect(htmlWithoutTooltip(nodes)).toBe(
      'see <a href="https://example.com" rel="noopener noreferrer">docs</a>'
    );
  });

  it("renders an unsafe inline link as inert text", () => {
    const nodes = renderCellInline("[bad](javascript:alert(1))");
    expect(html(nodes)).toBe("[bad](javascript:alert(1))");
  });

  // CommonMark §2.4: only ASCII punctuation is backslash-escapable. In
  // `[a](x\ y)` the `\ ` is a literal backslash, so the unescaped space
  // terminates the bare destination and this is NOT a link — matching the
  // shared GFM parse. The escaped-punctuation case (`\)`) must still
  // suppress the paren so a genuine escape keeps the link live.
  it("renders `[a](x\\ y)` as literal text (`\\ ` is not an escape)", () => {
    expect(html(renderCellInline("[a](x\\ y)"))).toBe("[a](x\\ y)");
  });

  it("keeps `[a](x\\)y)` a live link (punctuation escape suppresses the paren)", () => {
    expect(htmlWithoutTooltip(renderCellInline("[a](x\\)y)"))).toBe(
      '<a href="x)y" rel="noopener noreferrer">a</a>'
    );
  });

  // CommonMark backslash + HTML-entity bypass. Without decoding the
  // destination before the allowlist gate, `javascript&#58;…`
  // and `javascript\:…` look schemeless to the regex in `isAllowedUrl`,
  // get classified as "relative", and ship as a live `<a href>` that the
  // browser then resolves to `javascript:…` → XSS.
  it("blocks `[bad](javascript&#58;alert(1))` (HTML-entity scheme bypass)", () => {
    const nodes = renderCellInline("[bad](javascript&#58;alert(1))");
    expect(html(nodes)).toBe("[bad](javascript&amp;#58;alert(1))");
  });

  it("blocks `[bad](javascript\\:alert(1))` (backslash-escape scheme bypass)", () => {
    const nodes = renderCellInline("[bad](javascript\\:alert(1))");
    expect(html(nodes)).toBe("[bad](javascript\\:alert(1))");
  });

  it("blocks `[bad](javascript&colon;alert(1))` (named-entity scheme bypass)", () => {
    const nodes = renderCellInline("[bad](javascript&colon;alert(1))");
    expect(html(nodes)).toBe("[bad](javascript&amp;colon;alert(1))");
  });

  it("renders an inline image ![alt](url) as <img src> with alt", () => {
    const nodes = renderCellInline("![logo](https://x.test/a.png)");
    expect(html(nodes)).toBe('<img src="https://x.test/a.png" alt="logo">');
  });

  it("CommonMark-normalizes an image alt (![*em*](url) -> alt=em)", () => {
    const nodes = renderCellInline("![*em*](https://x.test/a.png)");
    expect(html(nodes)).toBe('<img src="https://x.test/a.png" alt="em">');
  });

  it("decodes an entity in an image alt (![a&amp;b](url) -> alt=a&b)", () => {
    const nodes = renderCellInline("![a&amp;b](https://x.test/a.png)");
    // innerHTML re-encodes & in the attribute, so assert via the DOM node.
    expect((nodes[0] as HTMLImageElement).alt).toBe("a&b");
  });

  // GFM example 200: a cell's `\|` is its pipe before inline parsing, so a
  // code span in a cell image's alt yields `|` (the block-image alt keeps `\|`).
  it("unescapes a cell pipe inside a code span in an image alt (``a\\|b`` -> alt=a|b)", () => {
    const nodes = renderCellInline("![``a\\|b``](https://x.test/a.png)");
    expect((nodes[0] as HTMLImageElement).alt).toBe("a|b");
  });

  // The unescape runs on the whole label (cmark-gfm order), so a literal
  // construct such as an autolink yields the pipe too.
  it("unescapes a cell pipe inside an autolink in an image alt (<…a\\|b> -> alt=…a|b)", () => {
    const nodes = renderCellInline("![<https://x.test/a\\|b>](https://x.test/a.png)");
    expect((nodes[0] as HTMLImageElement).alt).toBe("https://x.test/a|b");
  });

  // CommonMark §6.1/§6.3: code spans and backslash escapes bind tighter than
  // link brackets, so a `]` inside either does not close the alt.
  it("keeps a `]` inside a code span in the alt (![`x]y`](url) -> alt=x]y)", () => {
    const nodes = renderCellInline("![`x]y`](https://e.test/p.png)");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="x]y">');
  });

  it("keeps a backslash-escaped `]` in the alt (![a\\]b](url) -> alt=a]b)", () => {
    const nodes = renderCellInline("![a\\]b](https://e.test/p.png)");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="a]b">');
  });

  // An autolink binds tighter than link brackets too, so its backtick does not
  // open a code span (it would pair with the trailing one and swallow the `]`).
  it("keeps an image whose alt holds an autolink with a backtick (![<…`>](url) `)", () => {
    const nodes = renderCellInline("![<https://e.test/`>](https://e.test/p.png) `");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="https://e.test/`"> `');
  });

  it("keeps a `]` inside an autolink in the alt (![<…a]b>](url) -> alt=…a]b)", () => {
    const nodes = renderCellInline("![<https://e.test/a]b>](https://e.test/p.png)");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="https://e.test/a]b">');
  });

  // Links do not nest, so an autolink in a label renders its URL as plain text
  // inside the outer <a> rather than as a second anchor.
  it("lets an ordinary link label hold a `]` inside an autolink", () => {
    const nodes = renderCellInline("[<https://e.test/a]b>](https://e.test/)");
    expect(htmlWithoutTooltip(nodes)).toBe(
      '<a href="https://e.test/" rel="noopener noreferrer">https://e.test/a]b</a>'
    );
  });

  // A refused autolink in a label renders its whole source, brackets included,
  // as a refused URL does anywhere else; the outer link stays live.
  it.each([["<javascript:foo>"], [`<https://e.test/${"a".repeat(MAX_HREF_LENGTH)}>`]])(
    "keeps a refused autolink's source inside a live link label (%#)",
    (autolink) => {
      expect(htmlWithoutTooltip(renderCellInline(`[${autolink}](u)`))).toBe(
        `<a href="u" rel="noopener noreferrer">${autolink.replace("<", "&lt;").replace(">", "&gt;")}</a>`
      );
    }
  );

  // Links do not nest at any depth: an autolink under emphasis in a label is
  // plain text too, not an anchor inside the outer one.
  it("renders an autolink under emphasis in a label as plain text", () => {
    expect(htmlWithoutTooltip(renderCellInline("[**<https://e.test/a>**](https://e.test/)"))).toBe(
      '<a href="https://e.test/" rel="noopener noreferrer"><strong>https://e.test/a</strong></a>'
    );
  });

  // A cell's `\|` is its pipe before inline parsing (GFM example 200), so an
  // autolink shows it as `|`, in a link label or on its own.
  it.each([
    ["[<https://e.test/a\\|b>](u)", '<a href="u" rel="noopener noreferrer">https://e.test/a|b</a>'],
    [
      "<https://e.test/a\\|b>",
      '<a href="https://e.test/a|b" rel="noopener noreferrer">https://e.test/a|b</a>',
    ],
  ])("shows a cell's escaped pipe in an autolink as a pipe (%s)", (raw, expected) => {
    expect(htmlWithoutTooltip(renderCellInline(raw))).toBe(expected);
  });

  // A `]` belongs to the nearest open `[` (CommonMark §6.3): the code span hides
  // its `]`, so the next `]` closes `[good`, and that link deactivates the outer
  // `[` (links do not nest), leaving a later `](…)` literal.
  it.each([
    ["", ""],
    ["](https://outer.test/)", "](https://outer.test/)"],
  ])("leaves a later link's closer to its own opener ([stray `]` [good](url)%s)", (tail, out) => {
    const nodes = renderCellInline(`[stray \`]\` [good](https://e.test/)${tail}`);
    expect(htmlWithoutTooltip(nodes)).toBe(
      `[stray <code>]</code> <a href="https://e.test/" rel="noopener noreferrer">good</a>${out}`
    );
  });

  // CommonMark examples 518–519: an inner link deactivates every earlier `[`.
  it.each([
    [
      "[a [b](https://u.test/) c](https://v.test/)",
      '[a <a href="https://u.test/" rel="noopener noreferrer">b</a> c](https://v.test/)',
    ],
    [
      "[[a](https://u.test/)](https://v.test/)",
      '[<a href="https://u.test/" rel="noopener noreferrer">a</a>](https://v.test/)',
    ],
  ])("does not nest links (%s)", (raw, expected) => {
    expect(htmlWithoutTooltip(renderCellInline(raw))).toBe(expected);
  });

  // The destination is never label text: its `]` cannot close the outer `![`.
  it("skips an inner link's destination when closing the alt", () => {
    const nodes = renderCellInline("![see [x](https://e.test/a]b)](https://e.test/p.png)");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="see x">');
  });

  // An image does not deactivate the outer `[`, so a linked image stays one link,
  // and its label renders as the image itself rather than as `![a](src)`.
  it("renders a linked image as an <img> inside the link ([![a](img)](href))", () => {
    const nodes = renderCellInline("[![a](https://e.test/p.png)](https://e.test/)");
    expect(htmlWithoutTooltip(nodes)).toBe(
      '<a href="https://e.test/" rel="noopener noreferrer">' +
        '<img src="https://e.test/p.png" alt="a"></a>'
    );
  });

  // A link label is inline content, so its formatting renders inside the <a>
  // instead of showing its markup.
  it.each([
    ["[**b**](u)", '<a href="u" rel="noopener noreferrer"><strong>b</strong></a>'],
    [
      "[`DefaultAzureCredential`](https://e.test/)",
      '<a href="https://e.test/" rel="noopener noreferrer"><code>DefaultAzureCredential</code></a>',
    ],
    [
      "[a *b* \\| c](https://e.test/)",
      '<a href="https://e.test/" rel="noopener noreferrer">a <em>b</em> | c</a>',
    ],
  ])("renders a link label's inline formatting (%s)", (raw, expected) => {
    expect(htmlWithoutTooltip(renderCellInline(raw))).toBe(expected);
  });

  // An emphasis run cannot pair across a link's brackets: the label's delimiters
  // resolve inside it, so an outer `*` stays literal (CommonMark §6.3).
  it("keeps a label's delimiters out of the outer emphasis (*[a*](u))", () => {
    expect(htmlWithoutTooltip(renderCellInline("*[a*](https://e.test/)"))).toBe(
      '*<a href="https://e.test/" rel="noopener noreferrer">a*</a>'
    );
  });

  // A linked image's image passes the same gates as a standalone cell image
  // (`safeUrl`, then `resolveAgainstBase`); when it fails, the image keeps its
  // source text and the link stays live around it.
  describe("linked image gates", () => {
    const BASE = "https://csp/ws/notes/a.md";
    const A = '<a href="https://e.test/" rel="noopener noreferrer">';
    it.each([
      ["./img.png", BASE, `${A}<img src="https://csp/ws/notes/img.png" alt="x"></a>`],
      ["./img.png", "", `${A}![x](./img.png)</a>`],
      ["../secret.png", BASE, `${A}![x](../secret.png)</a>`],
      ["javascript:alert(1)", BASE, `${A}![x](javascript:alert(1))</a>`],
    ])("gates the image %s (base %j)", (dest, base, expected) => {
      const nodes = renderCellInline(`[![x](${dest})](https://e.test/)`, base);
      expect(htmlWithoutTooltip(nodes)).toBe(expected);
    });

    it("keeps a linked image's link inert when the link's own URL is refused", () => {
      const raw = "[![x](https://e.test/p.png)](javascript:alert(1))";
      expect(html(renderCellInline(raw, BASE))).toBe(raw);
    });
  });

  // Raw HTML tags bind tighter than link brackets (CommonMark §6.6): a `[` in a
  // tag's attribute is no opener. The tag still renders as literal source.
  it("keeps an image whose alt holds an HTML tag with a `[` attribute", () => {
    const nodes = renderCellInline('![<span title="[">cat</span>](https://e.test/p.png)');
    expect(nodes).toHaveLength(1);
    const img = nodes[0] as HTMLImageElement;
    expect([img.src, img.alt]).toEqual(["https://e.test/p.png", '<span title="[">cat</span>']);
  });

  // A label's neighbours are its `[` and `]`, which are punctuation, so a
  // delimiter run at either edge of an alt flanks against punctuation, not
  // against whitespace. Each expected alt is commonmark.js 0.31.2's.
  it.each([
    ["![*.a**](https://e.test/p.png)", "*.a**"],
    ["![**a.*](https://e.test/p.png)", "**a.*"],
    ["![_.a__](https://e.test/p.png)", "_.a__"],
    ["![[*.a\\]b**](u)](https://e.test/p.png)", "*.a]b**"],
    ["![[**b\\]a.*](u)](https://e.test/p.png)", "**b]a.*"],
  ])("flanks an alt's edge delimiter run against its bracket (%s)", (raw, alt) => {
    const nodes = renderCellInline(raw);
    expect(nodes).toHaveLength(1);
    const img = nodes[0] as HTMLImageElement;
    expect([img.src, img.alt]).toEqual(["https://e.test/p.png", alt]);
  });

  // A `]` with no destination pops its opener without forming a link, and a
  // link formed inside it deactivated only the openers below itself — so the
  // next top-level `[` is still a live opener.
  it("keeps a link live after an unmatched bracket pair that holds a link", () => {
    expect(
      htmlWithoutTooltip(renderCellInline("[x [a](https://u.test/)] [b](https://v.test/)"))
    ).toBe(
      '[x <a href="https://u.test/" rel="noopener noreferrer">a</a>] ' +
        '<a href="https://v.test/" rel="noopener noreferrer">b</a>'
    );
  });

  // Every raw HTML kind hides its brackets: comment, processing instruction,
  // CDATA, declaration.
  it.each(["<!-- [ -->", "<?x [ ?>", "<![CDATA[ [ ]]>", "<!X [ >"])(
    "keeps an image whose alt holds raw HTML %s",
    (html_) => {
      const nodes = renderCellInline(`![${html_}cat](https://e.test/p.png)`);
      expect(nodes).toHaveLength(1);
      const img = nodes[0] as HTMLImageElement;
      expect([img.src, img.alt]).toEqual(["https://e.test/p.png", `${html_}cat`]);
    }
  );

  // Raw HTML is literal source, except a whole cell's `\|`: GFM makes it a pipe
  // before inline parsing, so it still shows as `|`.
  it("shows a cell's escaped pipe inside an HTML tag as a pipe", () => {
    const nodes = renderCellInline('<span title="a\\|b">');
    expect(nodes.map((n) => n.textContent).join("")).toBe('<span title="a|b">');
  });

  // Any other backslash in a whole cell's tag is literal: it is shown, not
  // consumed as an escape.
  it.each(['<span title="a\\*b">', '<span title="a\\]b">'])(
    "keeps a non-pipe backslash inside a whole cell's HTML tag literal: %s",
    (raw) => {
      const nodes = renderCellInline(raw);
      expect(nodes.map((n) => n.textContent).join("")).toBe(raw);
    }
  );

  // The pipe is the only escape raw HTML has. Any other backslash there is
  // literal, as in commonmark.js 0.31.2, so a `\]` neither ends the alt nor
  // loses its backslash.
  it.each([
    ['![<span title="a\\]b">cat](https://e.test/p.png)', '<span title="a\\]b">cat'],
    ['![<span title="a\\*b">cat](https://e.test/p.png)', '<span title="a\\*b">cat'],
    ['![<span title="a\\|b">cat](https://e.test/p.png)', '<span title="a|b">cat'],
  ])("keeps a backslash inside an alt's HTML tag literal, bar the cell pipe: %s", (raw, alt) => {
    const nodes = renderCellInline(raw);
    expect(nodes).toHaveLength(1);
    expect((nodes[0] as HTMLImageElement).alt).toBe(alt);
  });

  // A `<` inside a recognised raw HTML span is part of it, not a new opener: it
  // must not stretch the span to a later closer and swallow a live link.
  it("keeps a link after raw HTML whose body holds another opener", () => {
    const nodes = renderCellInline("<!-- <? --> [a](https://e.test/) ?>");
    expect(htmlWithoutTooltip(nodes)).toBe(
      '&lt;!-- &lt;? --&gt; <a href="https://e.test/" rel="noopener noreferrer">a</a> ?&gt;'
    );
  });

  it("ends an alt's raw HTML at its own closer, not a nested opener's", () => {
    const nodes = renderCellInline("![<!-- <? -->cat](https://e.test/p.png) ?>");
    expect(html(nodes)).toBe('<img src="https://e.test/p.png" alt="<!-- <? -->cat"> ?&gt;');
  });

  // A backtick inside raw HTML is literal, like its brackets: a code span opened
  // there would run past the tag's end and swallow the image's `](`.
  it("keeps a backtick inside an HTML tag in an alt literal", () => {
    const nodes = renderCellInline('![<span title="`">cat](https://e.test/p.png) `');
    expect(html(nodes)).toBe(
      '<img src="https://e.test/p.png" alt="<span title=&quot;`&quot;>cat"> `'
    );
  });

  // A `<` inside raw HTML opens no autolink either; recognition resumes after
  // the tag closes.
  it("keeps an autolink inside an HTML tag attribute literal", () => {
    const raw = '<span title="`<https://e.test/>`">x</span> <https://e.test/after>';
    const nodes = renderCellInline(raw);
    expect(nodes.map((n) => n.textContent).join("")).toBe(
      '<span title="`<https://e.test/>`">x</span> https://e.test/after'
    );
    const anchors = nodes.flatMap((n) =>
      n instanceof HTMLAnchorElement
        ? [n]
        : n instanceof Element
          ? [...n.querySelectorAll("a")]
          : []
    );
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual(["https://e.test/after"]);
  });

  // Delimiters inside raw HTML are literal too: they must not pair into
  // emphasis that eats characters out of the displayed tag. Formatting resumes
  // after the tag closes.
  it.each([
    ['<span title="<javascript:*x*>">', "*x*"],
    ['<span title="~~x~~">', "~~x~~"],
    ['<span title="==x==">', "==x=="],
  ])("keeps delimiters inside the HTML tag %s literal", (tag) => {
    const nodes = renderCellInline(`${tag} *y*`);
    const tagNodes = nodes.slice(0, -1);
    expect(tagNodes.map((n) => n.textContent).join("")).toBe(`${tag} `);
    const formatted = tagNodes.filter(
      (n) =>
        n instanceof Element &&
        (n.matches("em, strong, del, mark") || n.querySelector("em, strong, del, mark") !== null)
    );
    expect(formatted).toEqual([]);
    const last = nodes.at(-1);
    expect(last instanceof Element && last.tagName).toBe("EM");
    expect(last?.textContent).toBe("y");
  });

  // `<!-->` and `<!--->` are complete comments (CommonMark 0.31): a later `-->`
  // does not extend them over a live link.
  it.each(["<!-->", "<!--->"])("ends the short comment %s at its own `>`", (open) => {
    const nodes = renderCellInline(`${open} [a](https://e.test/) -->`);
    const anchors = nodes.filter((n): n is HTMLAnchorElement => n instanceof HTMLAnchorElement);
    expect(anchors.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["a", "https://e.test/"],
    ]);
  });

  // A second span of the same kind must find its own closer, not reuse the
  // first span's remembered one.
  it.each([
    ["<!-- a --> ", "<!-- [ -->cat"],
    ["<!X a> ", "<!X [ >cat"],
  ])("re-finds the closer for a second raw HTML span (%s![%s](…))", (lead, alt) => {
    const imgs = renderCellInline(`${lead}![${alt}](https://e.test/p.png)`).filter(
      (n): n is HTMLImageElement => n instanceof HTMLImageElement
    );
    expect(imgs.map((img) => [img.src, img.alt])).toEqual([["https://e.test/p.png", alt]]);
  });

  // Form feed separates tag attributes, as in commonmark.js.
  it("accepts a form feed between an HTML tag's name and attribute", () => {
    const nodes = renderCellInline('![<a\ftitle="[">cat](https://e.test/p.png)');
    expect(nodes).toHaveLength(1);
    const img = nodes[0] as HTMLImageElement;
    expect([img.src, img.alt]).toEqual(["https://e.test/p.png", '<a\ftitle="[">cat']);
  });

  it("renders an HTML tag in cell text as literal source", () => {
    const nodes = renderCellInline('a <span title="[">b</span> [c](https://e.test/)');
    expect(htmlWithoutTooltip(nodes)).toBe(
      'a &lt;span title="["&gt;b&lt;/span&gt; <a href="https://e.test/" rel="noopener noreferrer">c</a>'
    );
  });

  // `[a](b` never closes, but its walk already matched the inner `(`…`)`; the
  // inner link is then answered from that memo and must get the same `)`.
  it("links an inner destination answered by an earlier failed walk", () => {
    const nodes = renderCellInline("[a](b[c](https://e.test/x(y)z)");
    expect(htmlWithoutTooltip(nodes)).toBe(
      '[a](b<a href="https://e.test/x(y)z" rel="noopener noreferrer">c</a>'
    );
  });

  it("lets a code span that swallows the `](` win over the link ([a`](u)` -> code)", () => {
    const nodes = renderCellInline("[a`](https://e.test/)`");
    expect(html(nodes)).toBe("[a<code>](https://e.test/)</code>");
  });

  it("renders an unsafe inline image as inert text", () => {
    const nodes = renderCellInline("![x](javascript:1)");
    expect(html(nodes)).toBe("![x](javascript:1)");
  });

  it("blocks `![x](javascript&#58;1)` image (HTML-entity scheme bypass)", () => {
    const nodes = renderCellInline("![x](javascript&#58;1)");
    expect(html(nodes)).toBe("![x](javascript&amp;#58;1)");
  });

  it("does not cap image src at MAX_HREF_LENGTH (images are exempt — no open-external round-trip)", () => {
    const longUrl = `https://x.test/${"a".repeat(9000)}.png`; // > MAX_HREF_LENGTH
    const nodes = renderCellInline(`![x](${longUrl})`);
    const [img] = nodes as HTMLImageElement[];
    expect(img).toBeInstanceOf(HTMLImageElement);
    expect(img.src).toBe(longUrl);
  });

  // ── Consolidated table-cell URL-gate semantics (shared decode→gate) ─────────
  // After routing through the shared renderSafeMarkdownDestination, these inputs
  // are gated identically to the block-image widget. The
  // first four were LIVE <a>/<img> under the old local decoder (which left the
  // encoded form literal / required a trailing `;` / was case-sensitive); the
  // shared canonical decoder resolves or NUL-substitutes them → blocked.
  it("blocks `[bad](javascript&unknownentity;:1)` (unknown-entity bypass → NUL)", () => {
    expect(html(renderCellInline("[bad](javascript&unknownentity;:1)"))).toBe(
      "[bad](javascript&amp;unknownentity;:1)"
    );
  });

  it("blocks `[bad](javascript&#58alert(1))` (semicolonless numeric ref decodes to `:`)", () => {
    expect(html(renderCellInline("[bad](javascript&#58alert(1))"))).toBe(
      "[bad](javascript&amp;#58alert(1))"
    );
  });

  it("blocks `[bad](javascript&COLON;alert(1))` (uppercase named ref, case-insensitive)", () => {
    expect(html(renderCellInline("[bad](javascript&COLON;alert(1))"))).toBe(
      "[bad](javascript&amp;COLON;alert(1))"
    );
  });

  it("blocks `[bad](java&tab;script:1)` (control entity decodes to TAB → C0 reject)", () => {
    expect(html(renderCellInline("[bad](java&tab;script:1)"))).toBe("[bad](java&amp;tab;script:1)");
  });

  // Benign URLs still render live — the named-entity arm requires a trailing `;`,
  // so plain query params survive, and `&amp;` decodes to `&` and stays safe.
  it("keeps a plain multi-param query link live (`[x](https://x.test/?a=1&b=2)`)", () => {
    expect(htmlWithoutTooltip(renderCellInline("[x](https://x.test/?a=1&b=2)"))).toBe(
      '<a href="https://x.test/?a=1&amp;b=2" rel="noopener noreferrer">x</a>'
    );
  });

  it("keeps a `&amp;`-bearing query link live (`[x](https://x.test/?q=a&amp;b)`)", () => {
    expect(htmlWithoutTooltip(renderCellInline("[x](https://x.test/?q=a&amp;b)"))).toBe(
      '<a href="https://x.test/?q=a&amp;b" rel="noopener noreferrer">x</a>'
    );
  });

  // OVER-BLOCK POLICY (Codex Conf 95): a safe-scheme URL carrying a non-curated
  // semicolon-terminated named entity (`&copy;`) is undecodable → NUL → blocked.
  // This was a LIVE link under the old local decoder; the consolidation makes
  // table-cell rendering match the block-image render gate.
  it("blocks `[x](https://x.test/?q=a&copy;b)` (non-curated entity over-block policy)", () => {
    expect(html(renderCellInline("[x](https://x.test/?q=a&copy;b)"))).toBe(
      "[x](https://x.test/?q=a&amp;copy;b)"
    );
  });

  it("renders an autolink <https://…> as <a href> when allowed", () => {
    const nodes = renderCellInline("see <https://example.com>");
    expect(htmlWithoutTooltip(nodes)).toBe(
      'see <a href="https://example.com" rel="noopener noreferrer">https://example.com</a>'
    );
  });

  it("leaves an unsafe autolink as inert text", () => {
    const nodes = renderCellInline("<javascript:alert(1)>");
    expect(html(nodes)).toBe("&lt;javascript:alert(1)&gt;");
  });

  // error-handler re-review Conf 82 — balanced parens in URLs (CommonMark §6.6).
  // Without depth-aware parsing, Wikipedia / MDN URLs containing `(...)` would
  // truncate at the first `)` and ship a broken href.
  it("preserves balanced parens in a URL (CommonMark §6.6)", () => {
    const nodes = renderCellInline(
      "[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))"
    );
    expect(htmlWithoutTooltip(nodes)).toBe(
      '<a href="https://en.wikipedia.org/wiki/Rust_(programming_language)" rel="noopener noreferrer">Rust</a>'
    );
  });

  it("preserves a backslash-escaped `)` inside the URL", () => {
    const nodes = renderCellInline("[x](https://e.test/a\\)b)");
    // The decoded URL is `https://e.test/a)b`. allowlist passes (https scheme).
    expect(htmlWithoutTooltip(nodes)).toBe(
      '<a href="https://e.test/a)b" rel="noopener noreferrer">x</a>'
    );
  });

  it("rejects an unescaped `<` or `>` inside the URL (CommonMark §6.3)", () => {
    // `[x](foo<bar)` is not a well-formed link — destination must not contain
    // bare `<` / `>`. Falls back to literal text.
    expect(html(renderCellInline("[x](foo<bar)"))).toBe("[x](foo&lt;bar)");
    expect(html(renderCellInline("[x](foo>bar)"))).toBe("[x](foo&gt;bar)");
  });

  // Over-cap containment (render-layer MAX_HREF_LENGTH gate). An allowlist-safe
  // but over-length URL is capped at RENDER time — it never becomes a live
  // `<a href>` — so NO native gesture (right-click "Open Link", middle-click,
  // drag-to-address-bar) can open a URL the host `open-external` sink would
  // reject. This is the sandbox-independent close for the context-menu bypass:
  // whatever the native menu can reach is byte-identical to what the host sink
  // would open, so `contextmenu` can stay un-suppressed (a11y). Rendered inert,
  // it merges into surrounding text like any non-allowlisted URL.
  it("renders an over-length allowlist-safe link inert (no live <a> — unreachable by native Open Link)", () => {
    const longUrl = `https://example.com/${"a".repeat(9000)}`; // > MAX_HREF_LENGTH (8192)
    const src = `[x](${longUrl})`;
    const nodes = renderCellInline(src);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0].textContent).toBe(src); // inert source slice, no anchor
  });

  it("absolute href at exactly MAX_HREF_LENGTH renders live and modifier-click is preventDefault'd (at-cap boundary)", () => {
    const prefix = "https://x.example.com/";
    const atCap = `${prefix}${"a".repeat(MAX_HREF_LENGTH - prefix.length)}`;
    expect(atCap.length).toBe(MAX_HREF_LENGTH); // guard against miscalc
    const [a] = renderCellInline(`[x](${atCap})`) as HTMLAnchorElement[];
    expect(a).toBeInstanceOf(HTMLAnchorElement); // at cap → still a live link
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      a.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it("absolute href one over MAX_HREF_LENGTH renders inert (just-over-cap boundary)", () => {
    const prefix = "https://x.example.com/";
    const overCap = `${prefix}${"a".repeat(MAX_HREF_LENGTH - prefix.length + 1)}`;
    expect(overCap.length).toBe(MAX_HREF_LENGTH + 1);
    const src = `[x](${overCap})`;
    const nodes = renderCellInline(src);
    // Render-layer cap: one byte over → no live <a>, inert source text.
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
    expect(nodes[0].textContent).toBe(src);
  });

  it("renders an over-length allowlist-safe autolink inert (parity with inline links)", () => {
    const src = `<https://example.com/${"a".repeat(9000)}>`;
    const nodes = renderCellInline(src);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
    // Autolink inert path HTML-escapes the angle brackets (matches the unsafe
    // autolink case above); assert via textContent to stay escaping-agnostic.
    expect(nodes[0].textContent).toBe(src);
  });

  it("autolink href at exactly MAX_HREF_LENGTH renders live (at-cap boundary, autolink arm)", () => {
    const prefix = "https://x.example.com/";
    const atCap = `${prefix}${"a".repeat(MAX_HREF_LENGTH - prefix.length)}`;
    expect(atCap.length).toBe(MAX_HREF_LENGTH);
    const [a] = renderCellInline(`<${atCap}>`) as HTMLAnchorElement[];
    expect(a).toBeInstanceOf(HTMLAnchorElement);
  });

  it("autolink href one over MAX_HREF_LENGTH renders inert (just-over-cap boundary, autolink arm)", () => {
    const prefix = "https://x.example.com/";
    const overCap = `${prefix}${"a".repeat(MAX_HREF_LENGTH - prefix.length + 1)}`;
    expect(overCap.length).toBe(MAX_HREF_LENGTH + 1);
    const src = `<${overCap}>`;
    const nodes = renderCellInline(src);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].nodeType).toBe(Node.TEXT_NODE);
  });

  // ── Relative-image containment (resolveAgainstBase parity with the block-
  // image widget) ─────────────────────────────────────────────────────────────
  // A schemeless relative destination passes the scheme allowlist, but the
  // <img src> must NOT ship raw: it resolves against the document's resource
  // base and passes resolveTrustedResourceUrl's directory containment, exactly
  // like image/image-field.ts. Without a base (default ""), fail closed.
  describe("relative image containment", () => {
    const BASE = "https://csp/ws/notes/a.md";

    it("resolves a sibling ./img.png against the resource base", () => {
      const nodes = renderCellInline("![x](./img.png)", BASE);
      expect(html(nodes)).toBe('<img src="https://csp/ws/notes/img.png" alt="x">');
    });

    it("renders ../secret.png as inert text (directory escape)", () => {
      const nodes = renderCellInline("![x](../secret.png)", BASE);
      expect(html(nodes)).toBe("![x](../secret.png)");
    });

    it("renders ..%2fsecret.png as inert text (encoded dot-segment smuggle)", () => {
      const nodes = renderCellInline("![x](..%2fsecret.png)", BASE);
      expect(html(nodes)).toBe("![x](..%2fsecret.png)");
    });

    it("renders a relative image as inert text when no base is provided", () => {
      const nodes = renderCellInline("![x](./img.png)");
      expect(html(nodes)).toBe("![x](./img.png)");
    });

    it("passes an absolute https image through unchanged (base present)", () => {
      const nodes = renderCellInline("![x](https://x.test/a.png)", BASE);
      expect(html(nodes)).toBe('<img src="https://x.test/a.png" alt="x">');
    });

    it("renders a fragment-only image destination as inert text", () => {
      const nodes = renderCellInline("![x](#frag)", BASE);
      expect(html(nodes)).toBe("![x](#frag)");
    });

    it("threads the base through emphasis recursion (*![x](./img.png)*)", () => {
      const nodes = renderCellInline("*![x](./img.png)*", BASE);
      expect(html(nodes)).toBe('<em><img src="https://csp/ws/notes/img.png" alt="x"></em>');
    });
  });
});

describe("table destinations from stored Markdown", () => {
  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///tmp/x",
    "//evil.test/x",
    "javascript&#58;alert(1)",
    "javascript\\&colon;alert(1)",
    "xmpp:user@example.com",
    "https://example.com/path?q=1&b=2",
  ])("gates link, image and autolink %j", (url) => {
    for (const source of [
      `[target](${url})`,
      `![target](${url})`,
      `<${url}>`,
      `*[target](${url})*`,
    ]) {
      const root = document.createElement("div");
      root.append(...renderCellInline(source));
      const safe = url.startsWith("https:");
      expect(root.querySelectorAll("a[href], img[src]").length).toBe(safe ? 1 : 0);
      if (safe) {
        expect(
          root.querySelector("a, img")?.getAttribute(source.startsWith("!") ? "src" : "href")
        ).toBe(url);
      }
    }
  });
});

describe("table reference forms stay inert", () => {
  it.each([
    "javascript:1",
    "data:image/png,x",
    "file:///tmp/x",
    "//evil.test/x",
    "https://example.com",
  ])("does not resolve definitions for %j", (url) => {
    for (const form of ["[target][id]", "[id][]", "[id]", "![target][id]", "![id][]", "![id]"]) {
      const root = document.createElement("div");
      root.append(...renderCellInline(`${form}\n\n[id]: ${url}`));
      expect(root.querySelector("a[href], img[src]")).toBeNull();
    }
  });
});

describe("table widget URL sinks through CodeMirror", () => {
  for (const url of [
    "javascript:1",
    "data:image/png,x",
    "file:///tmp/x",
    "//evil.test/x",
    "javascript&#58;1",
    "xmpp:user@example.com",
    "https://example.com",
  ]) {
    for (const form of [
      `[target](${url})`,
      `![target](${url})`,
      `<${url}>`,
      "[target][id]",
      "[id][]",
      "[id]",
      "![target][id]",
      "![id][]",
      "![id]",
    ]) {
      it(`renders and clicks ${form} with ${url}`, () => {
        const posted: unknown[] = [];
        const parent = document.createElement("div");
        document.body.append(parent);
        const view = new EditorView({
          parent,
          state: EditorState.create({
            extensions: [quollTableLinkOpener({ postMessage: (m) => posted.push(m) })],
          }),
        });
        const widget = makeWidget(`| Link |\n| --- |\n| ${form} |\n\n[id]: ${url}`);
        const dom = widget.toDOM(view);
        try {
          const inline = form.includes("](") || form.startsWith("<");
          const safe = url.startsWith("https:") && inline;
          expect(dom.querySelectorAll("a[href], img[src]").length).toBe(safe ? 1 : 0);
          const target = dom.querySelector("a") ?? dom.querySelector("td");
          for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
            posted.length = 0;
            target?.dispatchEvent(
              new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier })
            );
            const opens = safe && !form.startsWith("!");
            expect(posted).toEqual(
              opens ? [{ protocol: PROTOCOL_VERSION, type: "open-external", href: url }] : []
            );
          }
        } finally {
          widget.destroy(dom);
          view.destroy();
          parent.remove();
        }
      });
    }
  }
});

it("a bare GFM xmpp destination in a table cell has no live target", () => {
  const root = document.createElement("div");
  root.append(...renderCellInline("xmpp:user@evil.example/resource"));
  expect(root.querySelector("a[href], img[src]")).toBeNull();
});
