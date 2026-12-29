// @vitest-environment happy-dom
import { markdownLanguage } from "@codemirror/lang-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlToMarkdown } from "../../../src/webview/cm/paste/html-to-markdown.js";
import { HEAVY_FIXTURE_TIMEOUT_MS } from "../../shared/heavy-fixture-timeout.js";

// The converter returns a discriminated result; these tests predate that and
// assert on the Markdown alone. `emittedMarkdownSyntax` is covered by its own describe
// block below.
const convert = (html: string): string | null => htmlToMarkdown(html)?.markdown ?? null;

// Built from code points, never pasted in as literal characters: an invisible byte
// sitting in a fixture cannot be reviewed, and an editor or a copy/paste edit can
// drop it without anyone noticing the test stopped testing anything.
const ZWSP = String.fromCharCode(0x200b); // U+200B ZERO WIDTH SPACE
const NBSP = String.fromCharCode(0xa0); // U+00A0 NO-BREAK SPACE
const ZWJ = String.fromCharCode(0x200d); // U+200D ZERO WIDTH JOINER (load-bearing: emoji glue)
const ZWNJ = String.fromCharCode(0x200c); // U+200C ZERO WIDTH NON-JOINER (load-bearing: orthography)
const WJ = String.fromCharCode(0x2060); // U+2060 WORD JOINER (load-bearing: no-break glue)
const SHY = String.fromCharCode(0x00ad); // U+00AD SOFT HYPHEN (invisible unless line-wrapped)
const VS16 = String.fromCharCode(0xfe0f); // U+FE0F VARIATION SELECTOR-16 (emoji presentation)
const HEART = String.fromCharCode(0x2764); // U+2764 HEAVY BLACK HEART (base for ❤️)
const IDSP = String.fromCharCode(0x3000); // U+3000 IDEOGRAPHIC SPACE (full-width CJK space)
const NNBSP = String.fromCharCode(0x202f); // U+202F NARROW NO-BREAK SPACE (French / Mongolian)
const LS = String.fromCharCode(0x2028); // U+2028 LINE SEPARATOR (a line start for a regex's `m` flag)

/** True when `md` parses (under Quoll's shipped GFM parser) to a tree containing a
 *  node named `name` — used to prove a converted construct actually renders as the
 *  intended Markdown node (emphasis pairs, a marker is a real ListMark) rather than
 *  degrading to literal characters. */
function parsesToNode(md: string, name: string): boolean {
  let found = false;
  markdownLanguage.parser.parse(md).iterate({
    enter: (n) => {
      if (n.name === name) {
        found = true;
      }
    },
  });
  return found;
}

/** True when `md` parses to a tree containing a `Table` node — used to prove
 *  pasted prose does not fabricate one. */
function formsGfmTable(md: string): boolean {
  return parsesToNode(md, "Table");
}

describe("block baseline pins", () => {
  it("segments sibling breaks across comments and skipped elements, but not empty inline elements", () => {
    expect(convert("<p>a<br><!-- comment --><br>b</p>")).toBe("a\n\nb");
    expect(convert("<p>a<br><style>x</style><br>b</p>")).toBe("a\n\nb");
    expect(convert("<p>a<br><span></span><br>b</p>")).toBe("a\\\n\\\nb");
  });
  it("reports the repair cap before a later failing table", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      htmlToMarkdown(`<p><a href="u">${"&".repeat(1_100_000)}</a>a<b>.</b>a</p><table></table>`)
    ).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "[quoll] rich paste: emphasis repair cap exceeded"
    );
    warn.mockRestore();
  });
  it("keeps a literal backslash beside a break", () => {
    expect(convert("<p>a\\<br>b</p>")).toBe("a\\\\\\\nb");
  });
  it("drops an invisible wrapper with an interior break", () => {
    expect(
      htmlToMarkdown(
        "<p>plain</p><blockquote><span><span><hr></span></span>&#8205;<br>&#8205;</blockquote>"
      )
    ).toEqual({ markdown: "plain", emittedMarkdownSyntax: false });
  });
});

describe("wrapper residue and richness", () => {
  it.each([
    ["heading", "<h1>", "</h1>", "# `x`"],
    ["quote", "<blockquote>", "</blockquote>", "> `x`"],
    ["list item", "<ul><li>", "</li></ul>", "- `x`"],
  ])("drops blank %s residue but keeps readable code", (_label, open, close, expected) => {
    const prefix = "<p>plain</p>";
    const buriedRule = "<span><span><hr></span></span>";
    expect(htmlToMarkdown(`${prefix}${open}${buriedRule}<b>&#8205;</b>${close}`)).toEqual({
      markdown: "plain",
      emittedMarkdownSyntax: false,
    });
    expect(htmlToMarkdown(`${prefix}${open}${buriedRule}<code>x</code>${close}`)).toEqual({
      markdown: `plain\n\n${expected}`,
      emittedMarkdownSyntax: true,
    });
  });
});

describe("htmlToMarkdown — inline constructs", () => {
  it("converts bold (<strong> and <b>)", () => {
    expect(convert("<p><strong>a</strong> <b>c</b></p>")).toBe("**a** **c**");
  });
  it("converts italic (<em> and <i>)", () => {
    expect(convert("<p><em>a</em> <i>c</i></p>")).toBe("*a* *c*");
  });
  it("hoists trailing space outside bold markers (CommonMark flanking)", () => {
    // `**foo **` would NOT close (a `**` after a space is not right-flanking) and
    // the literal `**` would show; the space must sit OUTSIDE the markers.
    expect(convert("<p><strong>foo </strong>bar</p>")).toBe("**foo** bar");
  });
  it("hoists leading and trailing space outside italic markers", () => {
    expect(convert("<p>a<em> b </em>c</p>")).toBe("a *b* c");
  });
  it("hoists leading-only space outside bold markers", () => {
    expect(convert("<p>a<strong> foo</strong></p>")).toBe("a **foo**");
  });
  it("pins the hoisted emphasis renders as emphasis, not literal markers", () => {
    // Behavioural pin: the shipped GFM parser must see a StrongEmphasis node — i.e.
    // the markers actually pair — for the whitespace-edged span.
    const md = convert("<p><strong>foo </strong>bar</p>") as string;
    expect(parsesToNode(md, "StrongEmphasis")).toBe(true);
  });
  it("hoists a <br> hard break out of an emphasis edge so it still renders", () => {
    // A `<br>` (`\\\n`) at the edge must be hoisted as a WHOLE token: `**foo\\\n**`
    // would not close (the closing `**` is newline-preceded → not right-flanking),
    // and a naive whitespace strip would split the escaping `\` from its newline.
    const md = convert("<p><strong>foo<br></strong>bar</p>") as string;
    expect(md).toBe("**foo**\\\nbar");
    expect(parsesToNode(md, "StrongEmphasis")).toBe(true);
  });
  it("hoists a leading <br> hard break out of an emphasis edge", () => {
    const md = convert("<p>a<em><br>foo</em></p>") as string;
    expect(md).toBe("a\\\n*foo*");
    expect(parsesToNode(md, "Emphasis")).toBe(true);
  });
  it("leaves an all-whitespace emphasis span unwrapped", () => {
    expect(convert("<p>a<strong> </strong>b</p>")).toBe("a b");
  });
  it("leaves a <br>-only emphasis span unwrapped (bare hard break, no markers)", () => {
    // The docblock's named case: an emphasis span whose only content is a `<br>`
    // must emit a bare hard break, never an empty `**\\\n**` (whose markers cannot
    // pair). The `start >= end` guard returns `inner` unwrapped.
    const md = convert("<p>a<strong><br></strong>b</p>") as string;
    expect(md).toBe("a\\\nb");
    expect(parsesToNode(md, "StrongEmphasis")).toBe(false);
  });
  it("hoists a <br> off BOTH edges of an emphasis span", () => {
    // Both breaks are hoisted OUTSIDE the markers (that is what keeps them
    // pairable). The leading one then sits at the start of the paragraph segment,
    // where pushInlineBlocks drops it — it would otherwise render as a line
    // holding nothing but the escaping backslash. The trailing one has "bar"
    // after it, so it stays a real hard break.
    const md = convert("<p><strong><br>foo<br></strong>bar</p>") as string;
    expect(md).toBe("**foo**\\\nbar");
    expect(parsesToNode(md, "StrongEmphasis")).toBe(true);
  });
  it("hoists a mixed space+<br> run at one edge (spans a token-type switch)", () => {
    const md = convert("<p><strong>foo<br> </strong>bar</p>") as string;
    expect(md).toBe("**foo**\\\n bar");
    expect(parsesToNode(md, "StrongEmphasis")).toBe(true);
  });
  it("keeps an interior (non-edge) <br> inside the emphasis markers", () => {
    const md = convert("<p><strong>foo<br>bar</strong></p>") as string;
    expect(md).toBe("**foo\\\nbar**");
    expect(parsesToNode(md, "StrongEmphasis")).toBe(true);
  });
  it("hoists a long <br> run fenced by text on both sides in linear time", () => {
    // Regression pin for the O(n²) backtracking a `^edge*? core edge*$` regex hit
    // on this exact shape (a long <br> run bounded by non-hoistable text). The
    // linear-scan hoist keeps it O(n).
    // Pin the GROWTH, not a wall-clock bound: an absolute ms limit goes red on a
    // loaded machine, while load slows both sizes alike and leaves their ratio
    // alone. For 4x the input, the linear scan measured 2.0–5.0x the time and the
    // O(n²) regex 13.1–13.6x (16x diluted by the linear DOM parse), so 8 separates
    // them. The fastest sample per size is the least load-disturbed one, and the
    // sizes are sampled INTERLEAVED so one load burst slows both alike. Five rounds,
    // because interleaved min-of-3 still read 8.6x in a parallel unit+browser run.
    // Not process CPU time: it counts the parallel GC threads, which the large input
    // keeps busier, and put the idle ratio at 4.5–8.6x.
    const K = 10000;
    const sampleMs = (k: number): number => {
      const html = `<p><strong>x${"<br>".repeat(k)}x</strong>y</p>`;
      const t0 = performance.now();
      expect(convert(html)).not.toBeNull();
      return performance.now() - t0;
    };
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 5; i++) {
      small = Math.min(small, sampleMs(K));
      large = Math.min(large, sampleMs(4 * K));
    }
    expect(large / small).toBeLessThan(8);
  }, 30_000); // ~1 s idle: the default 5 s would be the wall-clock bound this test avoids
  it("converts inline code and does NOT escape its content", () => {
    expect(convert("<p><code>a*b_c</code></p>")).toBe("`a*b_c`");
  });
  it("wraps inline code containing a backtick with a longer fence", () => {
    expect(convert("<p><code>a`b</code></p>")).toBe("`` a`b ``");
  });
  it("pads inline code whose body has spaces at both ends so they survive rendering", () => {
    expect(convert("<p>x<code> a </code>y</p>")).toBe("x`  a  `y");
  });
  it("converts an allowlisted link", () => {
    expect(convert('<p><a href="https://x.com">t</a></p>')).toBe("[t](https://x.com)");
  });
  it("folds a <br> inside a link label to a space, leaving no stray backslash", () => {
    // A label cannot span lines, so the hard break collapses — but it must go as a
    // WHOLE token. Removing only its newline left `[a\ b](…)`, and a backslash
    // before a space is not a CommonMark escape, so the user saw it in the label.
    expect(convert('<p><a href="https://x.com">a<br>b</a></p>')).toBe("[a b](https://x.com)");
  });

  it("degrades a disallowed-scheme link to its plain text", () => {
    expect(convert('<p><a href="javascript:alert(1)">t</a></p>')).toBe("t");
  });
  it("angle-brackets a link destination containing parens", () => {
    const md = convert('<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)">t</a></p>');
    expect(md).toBe("[t](<https://en.wikipedia.org/wiki/Foo_(bar)>)");
  });
  it("escapes markdown-active characters in text so they stay literal", () => {
    expect(convert("<p>a*b_c[d]e`f</p>")).toBe("a\\*b\\_c\\[d\\]e\\`f");
  });
  it("does not break a bare URL autolink (schemes stay intact)", () => {
    expect(convert("<p>see https://x.com now</p>")).toBe("see https://x.com now");
  });
  it("converts <br> to a hard line break inside a paragraph", () => {
    expect(convert("<p>a<br>b</p>")).toBe("a\\\nb");
  });
  it("escapes a block-start marker smuggled onto a line after <br>", () => {
    // The core security property: a marker on ANY line — not just line 1 — is escaped.
    expect(convert("<p>a<br>- b</p>")).toBe("a\\\n\\- b");
  });
  it("deletes a zero-width character instead of collapsing it to a space", () => {
    // U+200B has no width, so `a<ZWSP>b` reads "ab". Folding it into the whitespace
    // run (the other way to neutralise it) would insert a gap between two letters
    // that touch in the source — the emptiness fix must not cost text fidelity.
    expect(convert(`<p>a${ZWSP}b</p>`)).toBe("ab");
  });
  it("preserves U+200D (ZWJ) that glues an emoji sequence, through rich markup", () => {
    // The emit path must NOT strip joiners — deleting U+200D splits a family emoji
    // into three separate people, permanently, on disk. Landing it through a heading
    // and a bold run proves the fidelity holds where the flag is set (rich → inserted).
    const family = `👨${ZWJ}👩${ZWJ}👧`;
    const dev = `👩${ZWJ}💻`;
    expect(convert(`<h1>${family}</h1>`)).toBe(`# ${family}`);
    expect(convert(`<p><strong>${dev}</strong></p>`)).toBe(`**${dev}**`);
  });
  it("preserves U+200C (ZWNJ) required by Persian orthography, through rich markup", () => {
    // U+200C is required orthography — stripping it misspells the word. Persian می‌روم
    // ("I go") becomes میروم without it.
    const word = `می${ZWNJ}روم`;
    expect(convert(`<h2>${word}</h2>`)).toBe(`## ${word}`);
  });
  it("keeps U+3000 and U+202F as text — HTML folds only its own whitespace", () => {
    // HTML collapses ASCII whitespace; U+3000 / U+202F are visible-width characters the
    // browser renders as written, so folding them into one ASCII space rewrites the text.
    const md = convert(`<p><strong>東京${IDSP}${IDSP}大阪</strong> 10${NNBSP}%  \t\n a</p>`);
    expect(md).toBe(`**東京${IDSP}${IDSP}大阪** 10${NNBSP}% a`);
    expect(parsesToNode(md as string, "StrongEmphasis")).toBe(true);
    // U+00A0 keeps folding: clipboard serialisers write `&nbsp;` to protect spaces.
    expect(convert(`<p>a${NBSP} b</p>`)).toBe("a b");
  });
  it("keeps paragraph-edge U+3000 and U+202F outside strong emphasis", () => {
    const md = convert(`<p><br> \t${IDSP}<b>本文</b>${NNBSP} <br></p>`);
    expect(md).toBe(`${IDSP}**本文**${NNBSP}`);
    expect(parsesToNode(md as string, "StrongEmphasis")).toBe(true);
    expect(convert(`<p><b> ${NNBSP}本文${IDSP} </b></p>`)).toBe(`${NNBSP}**本文**${IDSP}`);
  });
  it("keeps U+3000 and U+202F at heading edges", () => {
    expect(convert(`<h2><br> ${IDSP}見出し${NNBSP} <br></h2>`)).toBe(`## ${IDSP}見出し${NNBSP}`);
  });
  it("drops whitespace-only paragraphs and headings", () => {
    expect(convert(`<p>${IDSP}</p>`)).toBeNull();
    expect(convert(`<p>${IDSP}<br>${NNBSP}</p>`)).toBeNull();
    expect(convert(`<h2>${IDSP}</h2>`)).toBeNull();
  });
  it("keeps a leading U+3000 on a table caption in rich HTML", () => {
    const html = `<table><caption> ${IDSP}# caption${NNBSP} </caption><tr><td>A</td></tr></table>`;
    expect(convert(html)).toBe(`${IDSP}# caption${NNBSP}\n\n| A |\n| --- |`);
  });
  it("still drops emphasis that would close against a U+3000 edge (flanking)", () => {
    // Markdown's flanking rules still read U+3000 as whitespace: a styled run that ends
    // on one must not put its closer after it.
    const md = convert(`<p><em>東京${IDSP}</em>大阪</p>`);
    expect(md).toBe(`*東京*${IDSP}大阪`);
    expect(parsesToNode(md as string, "Emphasis")).toBe(true);
  });
  it("collapses a text-node newline to a space (no indented code, no smuggled marker)", () => {
    expect(convert("<p>a\n    - b</p>")).toBe("a - b");
  });
  it("escapes pipes so pasted prose cannot fabricate a GFM table", () => {
    // A pipe line followed by a delimiter-shaped line (here split by <br>) would
    // otherwise parse as a GFM table header+delimiter — pasted prose must remain a
    // paragraph. escapeText (raw-url-text.ts) must escape `|` to prevent it.
    const md = convert("<p>h1 | h2<br>:-|:-</p>");
    expect(md).toBe("h1 \\| h2\\\n:-\\|:-");
    // Behavioural pin against Quoll's shipped GFM parser: no Table node forms.
    expect(md).not.toBeNull();
    expect(formsGfmTable(md as string)).toBe(false);
  });
  it("writes angle brackets in a link destination as character references", () => {
    // isAllowedUrl accepts the raw href (scheme-only check, no normalisation), so a
    // `<`/`>`-bearing allowed URL reaches the destination encoder. The angle form
    // cannot hold a raw bracket (`>` ends it, `<` voids it), so the encoder writes
    // both as references in either form — this href stays bare, where a raw bracket
    // would have parsed. Percent-encoding would change the href the link opens.
    const md = convert('<p><a href="https://x.com/a<b>c">t</a></p>');
    expect(md).toBe("[t](https://x.com/a&lt;b&gt;c)");
  });
  it("angle-brackets a link destination containing a space", () => {
    const md = convert('<p><a href="https://x.com/a b">t</a></p>');
    expect(md).toBe("[t](<https://x.com/a b>)");
  });
  it("angle-wraps a destination with both a space and angle brackets", () => {
    const md = convert('<p><a href="https://x.com/a b<c>d">t</a></p>');
    expect(md).toBe("[t](<https://x.com/a b&lt;c&gt;d>)");
  });
  it("keeps a literal entity, a backslash, and a numeric reference in an href intact", () => {
    // The href ATTRIBUTE value below is what the DOM hands the converter after its
    // own entity decode: `&amp;amp;` in markup is the literal text `&amp;` in the URL.
    // Markdown would decode that text a second time unless the destination escapes it.
    const md = convert(
      '<p><a href="https://x.com/?a=1&amp;amp;b=2&amp;copy;&amp;#58;\\_c">t</a></p>'
    );
    expect(md).toBe("[t](https://x.com/?a=1&amp;amp;b=2&amp;copy;&amp;#58;&#92;_c)");
    // Escaping preserves the literal entity in the converted destination.
  });
  it("escapes a blockquote `>` marker at a line start", () => {
    expect(convert("<p>> not a quote</p>")).toBe("\\> not a quote");
  });
  it("escapes a `+` bullet marker at a line start", () => {
    expect(convert("<p>+ not a bullet</p>")).toBe("\\+ not a bullet");
  });
  it("escapes an ordered-list marker smuggled onto a line after <br>", () => {
    // Pins escapeMarkers' ordered-marker regex on the multiline (post-<br>) path,
    // distinct from the `-`/`#` single-line cases already covered.
    expect(convert("<p>a<br>1. b</p>")).toBe("a\\\n1\\. b");
  });
  it("escapes a block-start marker after line separators and spaces", () => {
    expect(convert(`<p>a${LS}${LS} - b${LS}1. c</p>`)).toBe(`a${LS}${LS} \\- b${LS}1\\. c`);
  });
  it.each([
    ["invisible characters", `${ZWJ.repeat(10_000)}x`],
    ["line separators", `x${LS.repeat(100_000)}y`],
  ])("keeps a long run of %s, in linear time", (_name, text) => {
    const from = performance.now();
    expect(convert(`<p>${text}</p>`) === text).toBe(true); // not toBe(text): a huge diff
    // Far over the linear time (a few ms), so that a loaded machine does not fail it.
    expect(performance.now() - from).toBeLessThan(2_000);
  });
  it("returns null (never throws) on pathologically deep inline nesting", () => {
    const deep = `${"<b>".repeat(300)}x${"</b>".repeat(300)}`;
    expect(convert(deep)).toBeNull();
  });
  it("drops unsafe link targets while preserving surrounding text", () => {
    const md = convert('<p><a href="javascript:alert(1)">x</a> a|b ---</p>');
    expect(md).toBe("x a\\|b ---");
  });
});

describe("htmlToMarkdown — block constructs", () => {
  it("converts headings h1..h6", () => {
    expect(convert("<h1>A</h1><h3>B</h3>")).toBe("# A\n\n### B");
  });
  it("folds a <br> inside a heading to a space, leaving no stray backslash", () => {
    // A heading is single-line; a `<br>` must fold to a space as a WHOLE token —
    // collapseWs alone eats the token's `\n` but leaves its escaping `\`, so a
    // trailing-`<br>` heading (what contenteditables produce) rendered `# a\`.
    expect(convert("<h1>a<br></h1>")).toBe("# a");
    expect(convert("<h2>Sub<br>title</h2>")).toBe("## Sub title");
    expect(convert("<h1><br>a</h1>")).toBe("# a");
  });
  it("separates paragraphs with a blank line", () => {
    expect(convert("<p>a</p><p>b</p>")).toBe("a\n\nb");
  });
  it("converts an unordered list", () => {
    expect(convert("<ul><li>a</li><li>b</li></ul>")).toBe("- a\n- b");
  });
  it("converts an ordered list honouring start", () => {
    expect(convert('<ol start="2"><li>a</li><li>b</li></ol>')).toBe("2. a\n3. b");
  });
  it("clamps a negative start to 0 (a valid ordinal, not `-3.`)", () => {
    // `-3.` is not a list marker → the item would degrade to a paragraph.
    expect(convert('<ol start="-3"><li>a</li><li>b</li></ol>')).toBe("0. a\n1. b");
  });
  it("clamps an oversized start to the 9-digit ListMark ceiling", () => {
    // A 10+-digit ordinal stops being a ListMark; clamp to MAX_LIST_NUMBER and do
    // not let the increment carry it past the ceiling either.
    expect(convert('<ol start="99999999999"><li>a</li><li>b</li></ol>')).toBe(
      "999999999. a\n999999999. b"
    );
  });
  it("falls back to 1 for a malformed (non-numeric) start", () => {
    expect(convert('<ol start="abc"><li>a</li><li>b</li></ol>')).toBe("1. a\n2. b");
  });
  it("pins a clamped ordinal as a real ListMark (negative and oversized starts)", () => {
    // Behavioural pin: the clamped marker must parse to an OrderedList under the
    // shipped GFM parser — string equality alone would not catch a future clamp or
    // parser change that quietly stopped producing a valid ListMark.
    const neg = convert('<ol start="-3"><li>a</li><li>b</li></ol>') as string;
    expect(parsesToNode(neg, "OrderedList")).toBe(true);
    const big = convert('<ol start="99999999999"><li>a</li><li>b</li></ol>') as string;
    expect(parsesToNode(big, "OrderedList")).toBe(true);
  });
  it("nests lists tightly with marker-width indentation", () => {
    expect(convert("<ul><li>a<ul><li>b</li></ul></li></ul>")).toBe("- a\n  - b");
  });
  it.each([
    // A sibling-nested list/div/p (invalid HTML but widespread in legacy CMS output;
    // the browser serialises it into the clipboard) is content serializeList's LI-only
    // walk would silently drop from an INSERTED conversion. Refuse the whole conversion
    // (the TABLE branch's policy) so the handler defers to plain paste, which keeps it.
    ["a sibling-nested <ul>", "<ul><li>a</li><ul><li>b</li></ul></ul>"],
    ["a sibling-nested <ol>", "<ol><li>a</li><ol><li>b</li></ol></ol>"],
    ["a sibling <div>", "<ul><li>a</li><div>b</div></ul>"],
    ["a sibling <p>", "<ul><li>a</li><p>b</p></ul>"],
    // A direct TEXT node with visible content — the LI-only walk read `list.children`
    // (elements), so this was never seen and its text was dropped from an INSERTED
    // conversion. Iterate `list.childNodes` and defer, both leading and trailing.
    ["a leading text node", "<ul>prefix<li>a</li></ul>"],
    ["a trailing text node", "<ul><li>a</li>tail</ul>"],
  ])("returns null rather than drop %s from a list", (_label, html) => {
    expect(convert(html)).toBeNull();
  });
  it("keeps converting when whitespace text separates the list items (pretty-printing)", () => {
    // The defer must fire only on VISIBLE direct text — the whitespace real clipboard
    // HTML pretty-prints between `<li>`s carries no prose and must stay convertible.
    expect(convert("<ul>\n  <li>a</li>\n</ul>")).toBe("- a");
  });
  it("keeps converting when a bare <br> sits between list items (contentless)", () => {
    // A <br> between <li>s is presentational spacing, carries no prose, and is what the
    // LI-only walk already dropped — so it must NOT trip the non-<li>-child throw.
    expect(convert("<ul><li>a</li><br><li>b</li></ul>")).toBe("- a\n- b");
  });
  it("does not flip the flag for a list item whose only block is a text-free grid", () => {
    // The per-<li> hasVisibleContent guard (KEPT, now SKIP_TAGS-aware) skips the
    // style-only <li>, so the list is empty and its unconditional push(list, true)
    // never runs — the flag stays false and the checklist defers, unescaped.
    const result = htmlToMarkdown(
      "<div>- [ ] task</div><ul><li><table><tr><td><style>.c{}</style></td></tr></table></li></ul>"
    );
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task");
  });
  it("unwraps a single <p> inside a list item", () => {
    expect(convert("<ul><li><p>a</p></li></ul>")).toBe("- a");
  });
  it("keeps two paragraphs in a list item as an indented loose item", () => {
    expect(convert("<ul><li><p>a</p><p>b</p></li></ul>")).toBe("- a\n\n  b");
  });
  it("keeps list-like continuation text loose", () => {
    expect(convert("<ul><li><p>a</p><p>- literal</p></li></ul>")).toBe("- a\n\n  \\- literal");
  });
  it("renders a code block inside a list item (not flattened to inline code)", () => {
    expect(convert("<ul><li><pre><code>x</code></pre></li></ul>")).toBe("- ```\n  x\n  ```");
  });
  it("keeps blank lines inside a list item's code block free of padding", () => {
    expect(convert("<ul><li><pre><code>a\n\nb</code></pre></li></ul>")).toBe(
      "- ```\n  a\n\n  b\n  ```"
    );
    expect(convert("<ul><li><p>x</p><pre><code>a\n\nb</code></pre></li></ul>")).toBe(
      "- x\n\n  ```\n  a\n\n  b\n  ```"
    );
  });
  it("renders a blockquote inside a list item", () => {
    expect(convert("<ul><li><blockquote>q</blockquote></li></ul>")).toBe("- > q");
  });
  it("converts a fenced code block from <pre>, content unescaped", () => {
    expect(convert("<pre><code>a*b\nc</code></pre>")).toBe("```\na*b\nc\n```");
  });
  it("extracts a code fence language from a language- class", () => {
    expect(convert('<pre><code class="language-ts">x</code></pre>')).toBe("```ts\nx\n```");
  });
  it("ignores a malformed / unsafe code-fence language token", () => {
    expect(convert('<pre><code class="language-a`b c">x</code></pre>')).toBe("```\nx\n```");
  });
  it("uses a longer fence when <pre> content contains a backtick fence", () => {
    expect(convert("<pre>```\nx\n```</pre>")).toBe("````\n```\nx\n```\n````");
  });
  it("converts a blockquote with two paragraphs", () => {
    expect(convert("<blockquote><p>a</p><p>b</p></blockquote>")).toBe("> a\n>\n> b");
  });
  it("converts <hr> to a thematic break", () => {
    expect(convert("<p>a</p><hr><p>b</p>")).toBe("a\n\n---\n\nb");
  });
  it("escapes block-start markers so prose stays literal", () => {
    expect(convert("<p>- not a bullet</p>")).toBe("\\- not a bullet");
    expect(convert("<p># not a heading</p>")).toBe("\\# not a heading");
    expect(convert("<p>1. not a list</p>")).toBe("1\\. not a list");
  });
  it("composes prose + table (reuses the table converter)", () => {
    const md = convert("<p>intro</p><table><tr><td>A</td><td>B</td></tr></table>");
    expect(md).toBe("intro\n\n| A | B |\n| --- | --- |");
  });
  it("defers the WHOLE fragment (null) when a table in a mixed fragment breaches its cap", () => {
    // The table exceeds the table converter's row cap → tableElementToGfm returns
    // null → the whole conversion aborts so plain-text paste preserves everything
    // (table + prose), rather than silently dropping the table.
    const bigTable = `<table>${"<tr><td>a</td></tr>".repeat(5001)}</table>`;
    expect(convert(`<p>intro</p>${bigTable}`)).toBeNull();
  });
  it("returns null for an empty / whitespace-only fragment", () => {
    expect(convert("<p>   </p>")).toBeNull();
    expect(convert("")).toBeNull();
  });
  it("returns null when the input exceeds the size cap", () => {
    expect(convert(`<p>${"a".repeat(2 * 1024 * 1024 + 1)}</p>`)).toBeNull();
  });
  it(
    "converts at the node cap and returns null one node over",
    () => {
      const maxNodes = 50_000;
      // Each shallow div counts once and contributes one character of text.
      const html = "<div>x</div>".repeat(maxNodes);
      expect(convert(html)).toBe(`${"x\n\n".repeat(maxNodes - 1)}x`);
      expect(convert(`${html}<div>x</div>`)).toBeNull();
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );
  it("returns null when the block depth cap is breached", () => {
    const nested = `${"<blockquote>".repeat(200)}x${"</blockquote>".repeat(200)}`;
    expect(convert(nested)).toBeNull();
  });
  it("returns null when table colspan expansion blows the output cap (small input, huge output)", () => {
    // Each table expands to ~1000 columns of GFM (~a few KB); ~2000 of them
    // exceed MAX_OUTPUT_CHARS while the INPUT stays well under the 2 MiB input cap
    // and the node count under MAX_NODES. The incremental output counter must
    // abort mid-build and return null (not build gigabytes then check).
    const oneTable = '<table><tr><td colspan="1000">x</td></tr></table>';
    expect(convert(oneTable.repeat(2000))).toBeNull();
  });
  // Each emphasis repair re-serialises its whole run, so the repair work is
  // bounded per conversion (MAX_REPAIR_WORK, 4M chars), not per run.
  describe("repair budget", () => {
    // Restore in afterEach so a failed assertion cannot leak the muted console.
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const CAP_WARNING = "[quoll] rich paste: emphasis repair cap exceeded";

    // Decision 1 full-region balance eliminates the old cascade's repairs.
    const cascade = (pairs: number): string =>
      `<p>a${"<b>a</b><i>a</i>".repeat(pairs)}<b>.</b></p>`;
    const para = (n: number): string => `<p><a href="u">${"&".repeat(n)}</a>a<b>.</b>a</p>`;

    it("converts the old cascade without warning", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(convert(cascade(1000))).not.toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });

    it("charges escaped link label bytes on each genuine repair pass", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(convert(para(1_100_000))).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(CAP_WARNING);
    });
    it("bounds the repair work across blocks, not per block", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // The same paragraph passes 60 times over but not 120 times: each block
      // alone is cheap, and the budget is shared by the whole conversion.
      const block = para(10_000);
      expect(convert(block.repeat(60))).not.toBeNull();
      expect(warn).not.toHaveBeenCalled();
      expect(convert(block.repeat(120))).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(CAP_WARNING);
    });
    it("converts a long run of independent repairs (one per line)", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // 600 `Note:` colons each need a demotion. Repaired one per pass, that is
      // 600 re-serialisations of the whole run, over the cap; batched, it is one.
      const md = convert(`<p>${"<b>Note:</b>text here<br>".repeat(600)}</p>`);
      expect(md).not.toBeNull();
      expect(md?.split("**Note**:text here").length).toBe(601);
      expect(parsesToNode(md ?? "", "StrongEmphasis")).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});

describe("htmlToMarkdown — emittedMarkdownSyntax discriminator", () => {
  it("is false for a text-only fragment (nothing the plain text lacks)", () => {
    const result = htmlToMarkdown("<p>- [ ] a task</p>");
    expect(result).not.toBeNull();
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("is false for a fragment whose only markup is presentational", () => {
    const result = htmlToMarkdown('<div><span style="color:red">plain</span></div>');
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("is false for a <br> hard break (line structure, not syntax)", () => {
    const result = htmlToMarkdown("one<br>two");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it.each([
    ["emphasis", "<p><strong>x</strong></p>"],
    ["italic", "<p><em>x</em></p>"],
    ["inline code", "<p><code>x</code></p>"],
    ["heading", "<h1>x</h1>"],
    ["bullet list", "<ul><li>x</li></ul>"],
    ["ordered list", "<ol><li>x</li></ol>"],
    ["blockquote", "<blockquote><p>x</p></blockquote>"],
    ["fenced code", "<pre>x</pre>"],
    ["thematic break", "<p>a</p><hr><p>b</p>"],
    ["table", "<table><tr><td>x</td></tr></table>"],
    ["allowed link", '<p><a href="https://example.com">x</a></p>'],
    ["menu list", "<menu><li>x</li></menu>"],
  ])("is true for %s", (_label, html) => {
    expect(htmlToMarkdown(html)?.emittedMarkdownSyntax).toBe(true);
  });

  it.each([
    ["empty blockquote", "<div>- [ ] task</div><blockquote></blockquote>"],
    ["whitespace-only blockquote", "<div>- [ ] task</div><blockquote>  </blockquote>"],
    ["empty pre", "<div>- [ ] task</div><pre></pre>"],
    ["empty heading", "<div>- [ ] task</div><h1></h1>"],
    ["empty list", "<div>- [ ] task</div><ul></ul>"],
    ["list of one empty item", "<div>- [ ] task</div><ul><li></li></ul>"],
    ["ordered list of empty items", "<div>- [ ] task</div><ol><li></li><li></li></ol>"],
    ["list item holding only a <br>", "<div>- [ ] task</div><ul><li><br></li></ul>"],
    ["heading holding only a <br>", "<div>- [ ] task</div><h1><br></h1>"],
    ["empty inline code span", "<div>- [ ] task</div><div><code></code></div>"],
    ["link with an empty label", '<div>- [ ] task</div><p><a href="https://t.co/x"></a></p>'],
    [
      "link wrapping only a tracking pixel",
      '<div>- [ ] task</div><p><a href="https://t.co/x"><img src="p.gif"></a></p>',
    ],
    [
      "blockquote holding only an empty list",
      "<div>- [ ] task</div><blockquote><ul><li></li></ul></blockquote>",
    ],
    // The one shape hasVisibleContent alone cannot settle: the <li> HAS text, but all
    // of it lives in a SKIP_TAGS subtree that serialisation drops. Pins the second,
    // narrower guard inside serializeListItem — without it the item falls back to a
    // bare `-` marker and the list is pushed as syntax again.
    [
      "list item holding only a <style>",
      "<div>- [ ] task</div><ul><li><style>a{}</style></li></ul>",
    ],
    // The same shape at the <a> branch, which was the one container serialising its
    // children without a "did serialisation keep anything" gate behind the
    // predicate: textContent counts the <style> text, the label does not.
    [
      "link whose label lives entirely in a <style>",
      '<div>- [ ] task</div><p><a href="https://x.test"><style>.c{}</style></a></p>',
    ],
    // ...and at the two branches that already had the residue guard but never had it
    // OBSERVED: mutating either the heading `!blankAfterInvisible(text)` or the
    // blockquote `quoted !== ""` residue away left the whole suite green. Unpinned, a
    // future edit reading the predicate as the single emptiness answer deletes them as
    // redundant and ships `# ` / `>` as syntax.
    [
      "heading whose text lives entirely in a <style>",
      "<div>- [ ] task</div><h1><style>a{}</style></h1>",
    ],
    [
      "blockquote whose text lives entirely in a <style>",
      "<div>- [ ] task</div><blockquote><style>a{}</style></blockquote>",
    ],
    // The zero-width class: U+200B is what a contenteditable (Notion / Slack /
    // Quill / ProseMirror) leaves behind in a block the user has emptied, and
    // `trim()` does not strip it. The emphasis row is the one that could NOT be
    // settled by patching the emptiness predicate — `emphasize` never consults it —
    // which is why the normalisation lives on the shared text path instead.
    // After cycle 7 EVERY emptiness check — the `hasVisibleContent` predicate AND each
    // branch's residue — is the one full-strip `blankAfterInvisible` rule, so these rows
    // no longer split into "observes the predicate" vs "settled by a `.trim()` residue".
    // What still varies is whether the EMIT path handed the check a stripped or a
    // preserved byte:
    //  - <pre>/heading ZWSP: `hasVisibleContent` (full-strip) rejects the container
    //    before its residue runs — a verbatim body never reaches the residue for ZWSP.
    //  - <code> ZWSP: `collapseWs` already stripped U+200B, so the body is ""
    //    regardless — an outcome pin, like heading/list.
    //  - the lone-JOINER rows (code here, heading below, and the hr-clause rows): the
    //    emit path PRESERVES joiners, so only a full-strip check rejects them — now the
    //    predicate AND the residue alike, which is what cycle 7 converged.
    ["<pre> holding only a zero-width space", `<div>- [ ] task</div><pre>${ZWSP}</pre>`],
    [
      "code span holding only a zero-width space",
      `<div>- [ ] task</div><div><code>${ZWSP}</code></div>`,
    ],
    // A lone joiner: emit preserves joiners, so the residue body keeps it — only the
    // full-strip predicate (via the KEPT `!hasVisibleContent` disjunct) rejects it.
    [
      "code span holding only a zero-width joiner",
      `<div>- [ ] task</div><div><code>${ZWJ}</code></div>`,
    ],
    // Predicate passes on the `<hr>` clause, but the body / label is whitespace — the
    // full-strip residue is what stops an emitted `` ` ` `` / `[  ](url)`. The `<hr>` is
    // wrapped so it is not a DIRECT child of `<code>` (which would block-walk the code).
    [
      "code span whose body is whitespace beside an <hr>",
      "<div>- [ ] task</div><div><code><span> <hr> </span></code></div>",
    ],
    [
      "link whose label is whitespace beside an <hr>",
      '<div>- [ ] task</div><p><a href="https://x.test"> <hr> </a></p>',
    ],
    // A LONE JOINER beside an <hr>: `hasVisibleContent` passes on its `<hr>` clause,
    // and the emit path preserves joiners, so the residue body/text keeps the joiner.
    // Only routing the residue through the full-strip predicate (not `.trim()`, which
    // leaves the zero-width class) rejects it. The <hr> is a direct child of the
    // heading/<pre> (consumed inline / read as verbatim body) and span-wrapped inside
    // the inline <code> so the code stays on the inline path.
    ["heading whose text is a joiner beside an <hr>", `<div>- [ ] task</div><h1><hr>${ZWJ}</h1>`],
    [
      "code span whose body is a joiner beside an <hr>",
      `<div>- [ ] task</div><div><code><span>${ZWJ}<hr></span></code></div>`,
    ],
    ["<pre> whose body is a joiner beside an <hr>", `<div>- [ ] task</div><pre><hr>${ZWJ}</pre>`],
    // BURIED <hr> + joiner in a blockquote / list item. An <hr> two inline wrappers deep
    // (or inside a SKIP_TAGS subtree like <select>) makes hasVisibleContent pass on its
    // <hr> clause, yet the buried hr serialises to nothing, leaving only the lone joiner.
    // The blockquote/list-item residues used to gate on `!== ""` (not the full-strip
    // rule), so that joiner was wrapped + flagged. Both now route through
    // blankAfterInvisible, closing the unification's last two gaps. The h1-buried row is
    // the control that already passed (its residue was already on the rule) — a
    // regression guard, proving the blockquote/list branches were the only gap.
    [
      "blockquote whose visible content is a buried <hr> beside a joiner",
      `<div>- [ ] task</div><blockquote><span><span><hr></span></span>${ZWJ}</blockquote>`,
    ],
    [
      "blockquote whose <hr> is buried in a SKIP_TAGS subtree beside a joiner",
      `<div>- [ ] task</div><blockquote><select><hr></select>${ZWJ}</blockquote>`,
    ],
    [
      "list item whose visible content is a buried <hr> beside a joiner",
      `<div>- [ ] task</div><ul><li><span><span><hr></span></span>${ZWJ}</li></ul>`,
    ],
    [
      "ordered list item whose visible content is a buried <hr> beside a joiner",
      `<div>- [ ] task</div><ol><li><span><span><hr></span></span>${ZWJ}</li></ol>`,
    ],
    [
      "heading whose visible content is a buried <hr> beside a joiner",
      `<div>- [ ] task</div><h1><span><span><hr></span></span>${ZWJ}</h1>`,
    ],
    ["heading holding only a zero-width space", `<div>- [ ] task</div><h1>${ZWSP}</h1>`],
    ["list item holding only a zero-width space", `<div>- [ ] task</div><ul><li>${ZWSP}</li></ul>`],
    [
      "emphasis span holding only a zero-width space",
      `<div>- [ ] task</div><p><strong>${ZWSP}</strong></p>`,
    ],
    // A non-breaking space is invisible-ish too and must keep the same answer. This is
    // an OUTCOME pin only, not a mechanism observer: U+00A0 is `\s`, so every full-strip
    // check (predicate and residue alike, both collapse + trim whitespace) rejects it —
    // no mutation of the collapseWs-vs-emptiness boundary can turn this row red (only the
    // ZWSP/joiner rows, whose byte survives collapseWs, can).
    ["heading holding only a non-breaking space", `<div>- [ ] task</div><h1>${NBSP}</h1>`],
    // A LONE joiner is visually empty even though the emit path preserves joiners
    // inside real text (the ZWJ-emoji fidelity fix). Emptiness is a SEPARATE
    // full-strip question — this row is green today and stays green only while the
    // predicate keeps stripping joiners; it goes red if the emit-path narrowing ever
    // leaks into the emptiness normaliser.
    ["heading holding only a zero-width joiner", `<div>- [ ] task</div><h1>${ZWJ}</h1>`],
    // Soft hyphen and variation selectors are invisible/ignorable formatting chars
    // outside the original zero-width strip set — extending blankAfterInvisible to
    // cover them keeps a lone one from flipping the flag. hasVisibleContent gates the
    // heading, so it emits nothing (no residue paragraph).
    ["heading holding only a soft hyphen", `<div>- [ ] task</div><h1>${SHY}</h1>`],
    ["heading holding only a variation selector", `<div>- [ ] task</div><h1>${VS16}</h1>`],
    // Bidi controls (LRM/RLM) and a bidi isolate (LRI) are invisible Default_Ignorable
    // format chars the hand-enumerated strip set missed — each new one used to need
    // another cycle. `blankAfterInvisible` now strips the whole Default_Ignorable
    // PROPERTY, so a heading holding only one reads empty and hasVisibleContent gates it.
    ["heading holding only a left-to-right mark (LRM)", "<div>- [ ] task</div><h1>&#x200E;</h1>"],
    ["heading holding only a right-to-left mark (RLM)", "<div>- [ ] task</div><h1>&#x200F;</h1>"],
    ["heading holding only a bidi isolate (LRI)", "<div>- [ ] task</div><h1>&#x2066;</h1>"],
    // Interlinear annotation controls (U+FFF9 ANCHOR, U+FFFA SEPARATOR) are `Cf` format
    // chars that are NOT in the Default_Ignorable property, so `\p{DI}` alone let a lone
    // one flip the flag. blankAfterInvisible now strips `\p{DI} ∪ \p{Cf}` — the whole
    // format+ignorable class — so a heading holding only one reads empty.
    [
      "heading holding only an interlinear anchor (U+FFF9)",
      "<div>- [ ] task</div><h1>&#xFFF9;</h1>",
    ],
    [
      "heading holding only an interlinear separator (U+FFFA)",
      "<div>- [ ] task</div><h1>&#xFFFA;</h1>",
    ],
  ])("is false for an %s (an empty container is not rich content)", (_label, html) => {
    // The wrapper mail clients leave behind in quoted HTML, the empty bullet a
    // contenteditable leaves behind, the tracking pixel a marketing mail wraps in a
    // link. Flipping the flag for one would defeat the handler's no-syntax defer and
    // re-escape the user's own markers — the bug this PR exists to fix.
    //
    // Every one of these renders to something NON-EMPTY when its branch decides
    // emptiness on its own output ("-", "1.\n2.", "``", "[](url)", "# \\"), which is
    // why the decision belongs to hasVisibleContent on the SOURCE element and not to
    // per-branch string tests. The container must also emit NO block.
    const result = htmlToMarkdown(html);
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task");
  });

  it("does not link a label holding only a zero-width joiner", () => {
    // The mirror of the CODE lone-joiner row, on the <a> branch: the emit path
    // preserves joiners, so a `<a href>&#8205;</a>` reaches the branch with a
    // non-empty label. `!hasVisibleContent(el)` (no <hr>, joiner-only text) and the
    // full-strip residue both reject it, so no `[‍](url)` is emitted and the flag
    // stays false. Standalone rather than an it.each row because the <a> branch
    // degrades to its LABEL text (unlike CODE, which returns ""), so the joiner
    // survives as invisible text — the markdown is not exactly the task.
    const result = htmlToMarkdown(
      '<div>- [ ] task</div><p><a href="https://x.test">&#8205;</a></p>'
    );
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).not.toContain("](");
  });

  it("does not link a label that is a joiner beside an <hr>", () => {
    // The <a> residue in its own test, not the shared it.each: unlike CODE/heading/PRE
    // (which return `""` when empty), the <a> branch degrades to its LABEL text, so a
    // joiner label survives as invisible text rather than vanishing — the markdown is
    // not exactly the task. What must hold is that NO link syntax is emitted and the
    // flag stays false; the `.trim()` residue let the joiner through the <hr> clause.
    const result = htmlToMarkdown(
      '<div>- [ ] task</div><p><a href="https://x.test"><hr>&#8205;</a></p>'
    );
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).not.toContain("](");
  });

  it("does not over-defer a real list because an invisible bidi mark sits beside its items", () => {
    // A bidi mark (LRM) as a bare text-node child of `<ul>` used to be seen as a
    // non-`<li>` direct child carrying content, so serializeList aborted the whole
    // conversion (→ null → over-defer). blankAfterInvisible now strips the whole
    // Default_Ignorable property, so the mark reads blank and the real item converts.
    expect(convert("<ul>&#x200E;<li>x</li></ul>")).toBe("- x");
  });

  it.each([
    ["a list with real items", "<ul><li>a</li></ul>", "\\- \\[ \\] task\n\n- a"],
    ["a <pre> holding real code", "<pre>x</pre>", "\\- \\[ \\] task\n\n```\nx\n```"],
    ["a heading with text", "<h1>T</h1>", "\\- \\[ \\] task\n\n# T"],
    ["a code span with content", "<div><code>x</code></div>", "\\- \\[ \\] task\n\n`x`"],
    [
      "a link with a label",
      '<p><a href="https://example.com">x</a></p>',
      "\\- \\[ \\] task\n\n[x](https://example.com)",
    ],
    ["a thematic break", "<hr>", "\\- \\[ \\] task\n\n---"],
    ["a table", "<table><tr><td>c</td></tr></table>", "\\- \\[ \\] task\n\n| c |\n| --- |"],
    ["a blockquote with text", "<blockquote>q</blockquote>", "\\- \\[ \\] task\n\n> q"],
  ])(
    "stays true for %s beside the same plain text (the emptiness guard must not over-reach)",
    (_label, rich, expected) => {
      // The other half of the guard above: making every container non-rich would
      // satisfy the empty cases and silently stop rich clipboards converting at all.
      // <hr> is the one construct that carries no text yet is real syntax, so its row
      // is what would catch a future edit routing it through hasVisibleContent. The
      // <table> row does NOT pin that — its cell holds "c", so it passes the
      // predicate either way; what it pins is that a table with cell TEXT stays rich.
      // The text-free grid, which is the shape the predicate actually decides, has
      // its own two tests below.
      const result = htmlToMarkdown(`<div>- [ ] task</div>${rich}`);
      expect(result?.emittedMarkdownSyntax).toBe(true);
      expect(result?.markdown).toBe(expected);
    }
  );

  it.each([
    ["a blockquote", "<blockquote><hr></blockquote>", "\\- \\[ \\] task\n\n> ---"],
    ["a list item", "<ul><li><hr></li></ul>", "\\- \\[ \\] task\n\n- ---"],
  ])(
    "keeps %s whose only child is an <hr> (a source with no text still renders)",
    (_label, rich, expected) => {
      // The predicate's other failure direction: deciding on TEXT alone dropped these
      // outright — content loss, and for an HTML-only clipboard nothing downstream
      // carries the rule. `<hr>` is the one text-free source element this converter
      // turns into something a reader SEES, so it is the whole of the exception — a
      // text-free <table> also emits from no text, and stays outside the clause
      // deliberately (the spacer-grid tests below).
      const result = htmlToMarkdown(`<div>- [ ] task</div>${rich}`);
      expect(result?.emittedMarkdownSyntax).toBe(true);
      expect(result?.markdown).toBe(expected);
    }
  );

  it.each([
    // The W3 controls: when the <hr> is a DIRECT child (blockquote) or under a SINGLE
    // wrapper routing it to the block path (list item), it emits `---` and the trailing
    // joiner survives as a residue block — so the wrapper stays RICH. This is the
    // over-reach guard for the buried-<hr> fix above: the residue rule must reject a
    // joiner-ONLY body without also swallowing a body that also carries a real `---`.
    [
      "a blockquote whose <hr> renders beside a trailing joiner",
      `<blockquote><hr>${ZWJ}</blockquote>`,
      `> ---\n>\n> ${ZWJ}`,
    ],
    [
      "a list item whose <hr> renders beside a trailing joiner",
      `<ul><li><span><hr></span>${ZWJ}</li></ul>`,
      `- ---\n\n  ${ZWJ}`,
    ],
  ])("keeps %s rich (the residue rule must not swallow a real ---)", (_label, rich, expected) => {
    const result = htmlToMarkdown(`<div>- [ ] task</div>${rich}`);
    expect(result?.emittedMarkdownSyntax).toBe(true);
    expect(result?.markdown).toBe(`\\- \\[ \\] task\n\n${expected}`);
  });

  it.each([
    // The clause must stay narrow. An <img> RENDERS in a browser but serialises to
    // nothing here, so counting it as visible would push an empty wrapper — the
    // over-flagging failure this guard exists to stop, re-entering through the fix
    // for the opposite one.
    ["an <img>, which serialises to nothing here", '<blockquote><img src="p.gif"></blockquote>'],
    // And the two branches that emit `el.textContent` directly need their own
    // residue check, or the <hr> clause hands them a container with nothing to emit.
    // These two rows are NOT a general ruling that a container holding an <hr> may
    // be dropped — the block above pins the opposite for <blockquote> and <li>, and
    // that is the direction a future predicate redesign should extend. They are
    // narrower: a fence and a code span emit TEXT, and there is no text here, so
    // the alternative is an empty ``` `` ``` / an empty fence, not a rule.
    ["an <hr>, which a <pre> cannot fence", "<pre><hr></pre>"],
    ["an <hr>, which an inline <code> cannot fence", "<div><code><span><hr></span></code></div>"],
  ])("still drops a container holding only %s", (_label, rich) => {
    const result = htmlToMarkdown(`<div>- [ ] task</div>${rich}`);
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task");
  });

  it("does not call a text-free spacer table rich, but still emits its grid", () => {
    // A layout/spacer grid — Outlook, mail signatures, newsletter HTML — riding
    // beside the user's own prose. Counting it as rich defeats the handler's
    // no-syntax defer and re-escapes the hand-typed markers, the bug this PR
    // exists to fix. The grid is still emitted so the sibling case below keeps it.
    const result = htmlToMarkdown(
      "<div>- [ ] task</div><table><tr><td></td><td></td></tr></table>"
    );
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task\n\n|  |  |\n| --- | --- |");
  });

  it.each([
    // Richness comes from what the CELLS hold, not the flattened grid string and not
    // hasVisibleContent(el) (whose <hr> clause would call an <hr>-only cell rich). An
    // <hr> in a cell renders to nothing in GFM, and a <style> is a non-user tag — both
    // are spacer cells. `<td><hr>` is the row that REGRESSED to rich on the predicate's
    // hr clause; `<style>` was already handled by the SKIP_TAGS-aware predicate.
    ["an <hr>-only cell", "<table><tr><td><hr></td></tr></table>"],
    ["a <style>-only cell", "<table><tr><td><style>.c{}</style></td></tr></table>"],
  ])("does not call %s rich (spacer grid), but still emits its grid", (_label, table) => {
    const result = htmlToMarkdown(`<div>- [ ] task</div>${table}`);
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task\n\n|  |\n| --- |");
  });

  it("does not call a zero-width-only cell rich (collectCellText does not strip it)", () => {
    // The emitted GFM still carries the invisible byte (harmless), but the richness
    // verdict full-strips it — otherwise a contenteditable-residue ZWSP in a spacer
    // cell would flip the flag, the exact bug this PR closes.
    const result = htmlToMarkdown(`<div>- [ ] task</div><table><tr><td>${ZWSP}</td></tr></table>`);
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it.each([
    // A text-free spacer grid stays non-rich at TOP LEVEL (the tests just above), but a
    // WRAPPER — blockquote / li — used to relabel that same grid RICH: hasVisibleContent
    // passes on the buried `<hr>`'s clause, the nested walk emits the grid with
    // `syntax:false`, and the wrapper residue then read the grid's `|`/`-` bytes as
    // non-blank and pushed `true`. The wrapper's richness is COMPOSITIONAL — it asks the
    // child walk (did anything push `syntax:true`?), not the emitted grid string — so all
    // of these defer, unescaped, exactly as the top-level grid does. `<td><hr>` is dropped
    // by collectCellText; `<select><hr>` is a SKIP_TAGS subtree; both leave the wrapper
    // text-free with only structural grid punctuation.
    [
      "a blockquote wrapping an <hr>-in-<td> spacer grid",
      "<blockquote><table><tr><td><hr></td></tr></table></blockquote>",
      "\\- \\[ \\] task\n\n> |  |\n> | --- |",
    ],
    [
      "a list item wrapping an <hr>-in-<td> spacer grid",
      "<ul><li><table><tr><td><hr></td></tr></table></li></ul>",
      "\\- \\[ \\] task\n\n- |  |\n  | --- |",
    ],
    [
      "a blockquote wrapping an nbsp spacer grid beside a <select><hr>",
      "<blockquote><table><tr><td>&nbsp;</td><td>&nbsp;</td></tr></table><select><hr></select></blockquote>",
      "\\- \\[ \\] task\n\n> |  |  |\n> | --- | --- |",
    ],
    [
      "a blockquote wrapping a spacer grid beside a span-buried <hr>",
      "<blockquote><span><span><hr></span></span><table><tr><td></td></tr></table></blockquote>",
      "\\- \\[ \\] task\n\n> |  |\n> | --- |",
    ],
    [
      "a doubly-nested blockquote wrapping an <hr>-in-<td> spacer grid",
      "<blockquote><blockquote><table><tr><td><hr></td></tr></table></blockquote></blockquote>",
      "\\- \\[ \\] task\n\n> > |  |\n> > | --- |",
    ],
  ])(
    "does not relabel %s rich (compositional wrapper richness), but still emits its grid",
    (_label, wrapped, expected) => {
      const result = htmlToMarkdown(`<div>- [ ] task</div>${wrapped}`);
      expect(result?.emittedMarkdownSyntax).toBe(false);
      expect(result?.markdown).toBe(expected);
    }
  );

  it("keeps rich siblings around a nested spacer wrapper", () => {
    const result = htmlToMarkdown(
      "<h1>before</h1><blockquote><blockquote><table><tr><td><hr></td></tr></table></blockquote></blockquote><h2>after</h2>"
    );
    expect(result?.markdown).toBe("# before\n\n> > |  |\n> > | --- |\n\n## after");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it.each([
    // Real cell/caption text made ONLY of table-grammar characters (`-`, `:`) is still
    // content — a regex on the flattened grid could not tell it from structure and
    // would DEFER, losing a real table to the plain flavour.
    [
      "a cell holding only a dash",
      "<table><tr><td>-</td></tr></table>",
      "\\- \\[ \\] task\n\n| - |\n| --- |",
    ],
    [
      "a caption holding only a colon",
      "<table><caption>:</caption><tr><td></td></tr></table>",
      "\\- \\[ \\] task\n\n:\n\n|  |\n| --- |",
    ],
  ])("keeps %s as a rich table", (_label, table, expected) => {
    const result = htmlToMarkdown(`<div>- [ ] task</div>${table}`);
    expect(result?.emittedMarkdownSyntax).toBe(true);
    expect(result?.markdown).toBe(expected);
  });

  it("keeps a text-free grid in the output when the fragment is rich for another reason", () => {
    // The other half: emitting is not the same question as being rich. Skipping the
    // grid outright (rather than only declining to call it rich) would silently drop
    // it out of a fragment that converts anyway.
    const result = htmlToMarkdown("<h1>Title</h1><table><tr><td></td></tr></table>");
    expect(result?.emittedMarkdownSyntax).toBe(true);
    expect(result?.markdown).toBe("# Title\n\n|  |\n| --- |");
  });

  it("does not advance the ordinal over an <li> that serialises away", () => {
    // The sibling of the empty-<li> skip below: this item PASSES hasVisibleContent (its
    // text lives in a SKIP_TAGS subtree) and is dropped one gate later, by
    // serializeListItem. Both skips must leave the numbering alone; advancing inside
    // the marker expression honoured only the first and emitted `1. a` / `3. b`.
    const result = htmlToMarkdown("<ol><li>a</li><li><style>x{}</style></li><li>b</li></ol>");
    expect(result?.markdown).toBe("1. a\n2. b");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("drops only the empty items from a mixed list, without advancing the ordinal", () => {
    // An empty <li> is not an item, so it must not consume a number either —
    // otherwise a contenteditable's leftover bullet renumbers everything after it.
    const result = htmlToMarkdown("<ol><li>a</li><li></li><li>b</li></ol>");
    expect(result?.markdown).toBe("1. a\n2. b");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it.each([
    ["spaces only", "<pre>  </pre>"],
    ["newline + indentation", "<pre>\n   \n</pre>"],
    ["blank lines only", "<pre>\n\n</pre>"],
  ])("is false for a whitespace-only <pre> (%s)", (_label, pre) => {
    // The richness DECISION is trim-based, so a content-free <pre> joins the empty
    // containers above: no fence is emitted and the user's hand-typed `- [ ]`
    // survives unescaped. The multi-line shapes are how this regressed — a guard
    // that stripped one trailing newline read "\n   \n" as content, flipped the
    // flag, and re-escaped the checklist this PR exists to fix.
    //
    // Whitespace-significance is an OUTPUT concern only, and is pinned separately
    // by "emits a real <pre> body verbatim" below. The two must not be conflated:
    // deciding on the trimmed body does NOT license trimming what gets emitted.
    const result = htmlToMarkdown(`<div>- [ ] task</div>${pre}`);
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task");
  });

  it("is true for a <pre> holding real code", () => {
    // The positive half of the guard above. Without it, making EVERY <pre>
    // non-rich would satisfy the whitespace cases and fenced code would silently
    // stop counting as Markdown syntax.
    const result = htmlToMarkdown("<div>- [ ] task</div><pre>x</pre>");
    expect(result?.emittedMarkdownSyntax).toBe(true);
    expect(result?.markdown).toBe("\\- \\[ \\] task\n\n```\nx\n```");
  });

  it("does not leak SKIP_TAGS text into an inline <code> body", () => {
    // The body is read through skipTagsText, so a <style>/<textarea> sitting beside the
    // real code contributes nothing — only the visible `y` is fenced, never the CSS the
    // user never saw or copied.
    const result = htmlToMarkdown("<div><code><style>.c{}</style>y</code></div>");
    expect(result?.markdown).toBe("`y`");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("does not leak SKIP_TAGS text into a fenced <pre> body", () => {
    const result = htmlToMarkdown("<pre><style>.c{}</style>y</pre>");
    expect(result?.markdown).toBe("```\ny\n```");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("emits a real <pre> body verbatim, without trimming its whitespace", () => {
    // Code is whitespace-significant: once the <pre> has content, leading
    // indentation and interior blank lines are part of it and must survive.
    expect(htmlToMarkdown("<pre>  indented\n\n  tail\n</pre>")?.markdown).toBe(
      "```\n  indented\n\n  tail\n```"
    );
  });

  it("is false for a link whose href is not allowlisted (label only, no syntax)", () => {
    const result = htmlToMarkdown('<p><a href="javascript:alert(1)">x</a></p>');
    expect(result?.markdown).toBe("x");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("is false for a Google Docs wrapper whose style cancels its own <b>", () => {
    // Google Docs wraps EVERY copy in `<b style="font-weight:normal" id="docs-internal-guid-…">`.
    // A whole-block copy puts <p>s inside it and recursion never reaches the
    // emphasis case; a PARTIAL-LINE selection puts only <span>s there, so the
    // wrapper folds into the inline run — and a checklist copied that way came back
    // as `**\- \[ \] buy milk**`: bold that is nowhere in the source, plus the flag
    // that defeats the handler's no-syntax defer.
    const result = htmlToMarkdown(
      '<p><b style="font-weight:normal" id="docs-internal-guid-x"><span>- [ ] buy milk</span></b></p>'
    );
    expect(result?.markdown).toBe("\\- \\[ \\] buy milk");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("is false for an <i> whose style cancels it (the same rule, other property)", () => {
    const result = htmlToMarkdown('<p><i style="font-style:normal">x</i></p>');
    expect(result?.markdown).toBe("x");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("finds the cancelling declaration after other properties in the style attribute", () => {
    // Pins the declaration-boundary match: producers do not put the property first,
    // and the spacing around `:` varies.
    const result = htmlToMarkdown('<p><b style="color:red; font-weight: normal">x</b></p>');
    expect(result?.markdown).toBe("x");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("stays true for a styled <b> that is still bold", () => {
    // The other half: ONLY an explicit `normal`/`400` cancels. Treating any styled
    // <b> as cancelled would stop Docs' real bold converting at all.
    const result = htmlToMarkdown('<p><b style="font-weight:700;color:red">x</b></p>');
    expect(result?.markdown).toBe("**x**");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("treats font-weight:400 as the numeric spelling of normal", () => {
    // `400` is the numeric spelling of `normal` and a common producer form of the Docs
    // wrapper; without it in EMPHASIS_CANCELLED_BY a styled-away <b> reads as bold.
    const result = htmlToMarkdown('<p><b style="font-weight:400">- [ ] x</b></p>');
    expect(result?.markdown).toBe("\\- \\[ \\] x");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("does not read a vendor-prefixed property as the cancelling declaration", () => {
    // The `(?:^|;)` boundary keeps the match to a WHOLE declaration, so a
    // `-webkit-font-weight:normal` cannot masquerade as `font-weight:normal` and
    // silently stop genuinely-bold text from converting.
    const result = htmlToMarkdown('<p><b style="-webkit-font-weight:normal">x</b></p>');
    expect(result?.markdown).toBe("**x**");
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("does not bold an emphasis span holding only a lone joiner", () => {
    // Emphasis is the one flag-recording branch that does not route through
    // hasVisibleContent, so once the emit path preserves joiners a `<strong>` wrapping
    // only a ZWJ would emit `**‍**` and flip the flag — the invisible-container bug.
    // The emptiness rule (blankAfterInvisible) in emphasize() rejects it.
    const zwj = htmlToMarkdown(`<div>- [ ] task</div><p><strong>${ZWJ}</strong></p>`);
    expect(zwj?.emittedMarkdownSyntax).toBe(false);
    expect(zwj?.markdown).not.toContain("**");
    // Fidelity guard: a joiner WITHIN visible text still bolds, joiner preserved.
    const emoji = htmlToMarkdown(`<p><strong>👨${ZWJ}👩${ZWJ}👧</strong></p>`);
    expect(emoji?.markdown).toBe(`**👨${ZWJ}👩${ZWJ}👧**`);
    expect(emoji?.emittedMarkdownSyntax).toBe(true);
  });

  it("does not bold an emphasis span holding only a joiner and a <br>", () => {
    // emphasize's emptiness gate tests the RAW serialized `inner`, whose `<br>`
    // HARD_BREAK token (`\\\n`) leaves a backslash that survives full-strip + trim —
    // so a `<strong>` wrapping only a joiner + `<br>` slipped past the gate and
    // emitted `**‍**`, flipping the flag (the invisible-container bug, one <br> short
    // of the lone-joiner case). Folding HARD_BREAK to a space before the gate (as the
    // <a> label does) closes it. Both orderings of joiner and break.
    const trailing = htmlToMarkdown(`<div>- [ ] task</div><p><strong>${ZWJ}<br></strong></p>`);
    expect(trailing?.emittedMarkdownSyntax).toBe(false);
    expect(trailing?.markdown).not.toContain("**");
    const leading = htmlToMarkdown(`<div>- [ ] task</div><p><strong><br>${ZWJ}</strong></p>`);
    expect(leading?.emittedMarkdownSyntax).toBe(false);
    expect(leading?.markdown).not.toContain("**");
    // Fidelity guard: real content plus a trailing <br> still bolds (the <br> hoisted).
    const real = htmlToMarkdown("<p><strong>x<br></strong></p>");
    expect(real?.markdown).toBe("**x**");
    expect(real?.emittedMarkdownSyntax).toBe(true);
  });

  it("does not bold an emphasis span holding only a soft hyphen, and keeps VS16 in real content", () => {
    // A soft hyphen is an invisible/ignorable formatting char now inside
    // blankAfterInvisible's strip set, so a `<strong>` wrapping only one no longer
    // emits `**­**` and flips the flag.
    const shy = htmlToMarkdown(`<div>- [ ] task</div><p><strong>${SHY}</strong></p>`);
    expect(shy?.emittedMarkdownSyntax).toBe(false);
    expect(shy?.markdown).not.toContain("**");
    // Fidelity: VS16 is stripped only in the EMPTINESS test, never on the OUTPUT path —
    // an emoji whose presentation depends on it (❤️ = U+2764 U+FE0F) still bolds with
    // the selector intact.
    const heart = htmlToMarkdown(`<p><strong>${HEART}${VS16}</strong></p>`);
    expect(heart?.markdown).toBe(`**${HEART}${VS16}**`);
    expect(heart?.emittedMarkdownSyntax).toBe(true);
  });

  it("keeps a soft hyphen in the OUTPUT when it sits within real content", () => {
    // collapseWs (the emit path) must PRESERVE U+00AD — only blankAfterInvisible (the
    // emptiness path) strips it. A soft hyphen inside a word is load-bearing (it marks a
    // legal line-break point), so `<strong>co­op</strong>` bolds as `**co­op**` with the
    // byte intact — the mirror of the VS16 heart fidelity pin above. Goes red only under
    // a mutation widening collapseWs to strip SHY.
    const result = htmlToMarkdown(`<p><strong>co${SHY}op</strong></p>`);
    expect(result?.markdown).toBe(`**co${SHY}op**`);
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("keeps a word joiner in the OUTPUT when it sits within real content", () => {
    // collapseWs (the emit path) must PRESERVE U+2060 WORD JOINER — it carries no-break
    // semantics (glue between two glyphs), so dropping it corrupts real text. Only
    // blankAfterInvisible (the emptiness path) strips it, which is why the lone-WJ
    // container below still defers. `<strong>A⁠B</strong>` bolds as `**A⁠B**` with the
    // byte intact — the mirror of the SHY / VS16 fidelity pins above.
    const result = htmlToMarkdown(`<p><strong>A${WJ}B</strong></p>`);
    expect(result?.markdown).toBe(`**A${WJ}B**`);
    expect(result?.emittedMarkdownSyntax).toBe(true);
  });

  it("still defers a container holding only a word joiner (emptiness strips it)", () => {
    // The other side of the split: WJ survives on OUTPUT, but a heading holding ONLY one
    // is still visually empty. blankAfterInvisible strips it (Default_Ignorable), so
    // hasVisibleContent gates the heading and the flag stays false.
    const result = htmlToMarkdown(`<div>- [ ] task</div><h1>${WJ}</h1>`);
    expect(result?.emittedMarkdownSyntax).toBe(false);
    expect(result?.markdown).toBe("\\- \\[ \\] task");
  });

  it("does not bold an emphasis span holding only a bidi mark (ALM)", () => {
    // The Arabic Letter Mark (U+061C) is an invisible Default_Ignorable format char the
    // hand-enumerated strip set missed. emphasize's `blankAfterInvisible` gate, now
    // stripping the whole Default_Ignorable property, rejects a `<strong>` wrapping only
    // one, so no `**‏**` is emitted and the flag stays false — the emphasis branch never
    // routes through hasVisibleContent, so this is where the property must reach it.
    const alm = htmlToMarkdown("<div>- [ ] task</div><p><strong>&#x061C;</strong></p>");
    expect(alm?.emittedMarkdownSyntax).toBe(false);
    expect(alm?.markdown).not.toContain("**");
  });

  it("does not bold an emphasis span holding only an interlinear terminator (U+FFFB)", () => {
    // The interlinear annotation terminator is a `Cf` format char that is NOT in the
    // Default_Ignorable property, so `\p{DI}` alone would let a `<strong>` wrapping only
    // one through emphasize's gate and emit `**￻**`, flipping the flag. The `\p{DI} ∪
    // \p{Cf}` union rejects it — the emphasis branch never routes through
    // hasVisibleContent, so the union must reach it here.
    const term = htmlToMarkdown("<div>- [ ] task</div><p><strong>&#xFFFB;</strong></p>");
    expect(term?.emittedMarkdownSyntax).toBe(false);
    expect(term?.markdown).not.toContain("**");
  });

  it("is false for an emphasis span that wraps nothing (all whitespace)", () => {
    const result = htmlToMarkdown("<p>a<strong> </strong>b</p>");
    expect(result?.emittedMarkdownSyntax).toBe(false);
  });

  it("still returns null when there is nothing convertible", () => {
    expect(htmlToMarkdown("   ")).toBeNull();
  });

  it("degrades a cap breach to null SILENTLY (the sentinel is the expected path)", () => {
    // The caller can consume a `null` (rich-html-paste.ts swallows one to protect a
    // selection), so an unexpected throw in the walk must leave a console trace or
    // it presents as "the paste did nothing". A cap breach is NOT that case: it is
    // the designed degradation for oversized/too-deep input and must stay quiet, or
    // every large paste would warn. Pins the discrimination, not just the return.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tooDeep = `${"<div>".repeat(40)}x${"</div>".repeat(40)}`;
      expect(htmlToMarkdown(tooDeep)).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("htmlToMarkdown — expected degradation vs. reportable fault", () => {
  // Every failure in this module returns the SAME `null`, and the caller logs one
  // outcome for all of them ("unconvertible HTML-only clipboard dropped"), which
  // blames the user's clipboard. The console line is therefore the only thing that
  // separates "this input is too big / not convertible" from "this module or its
  // environment is broken" — a dev-visible signal with two sides, so both are
  // pinned here, the way cm-table-fallback-warn.test.ts pins its fallback warning.
  //
  // Not asserted: the message text. What is contractual is WHETHER a fault leaves a
  // trace, not its wording.
  const withWarnSpy = (body: (warn: ReturnType<typeof vi.spyOn>) => void): void => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      body(warn);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  };

  it.each([
    ["input over the size cap", "x".repeat(3 * 1024 * 1024)],
    ["nothing convertible at all", "   "],
    ["a fragment past the depth cap", `${"<div>".repeat(40)}x${"</div>".repeat(40)}`],
  ])("stays silent for %s (expected degradation)", (_label, html) => {
    withWarnSpy((warn) => {
      expect(htmlToMarkdown(html)).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("warns when DOMParser itself throws", () => {
    // DOMParser is a platform global and text/html parsing does not throw on
    // malformed input, so a throw here is an environment or converter fault. It
    // used to be a bare `return null`, indistinguishable from an unconvertible
    // clipboard and invisible everywhere.
    withWarnSpy((warn) => {
      vi.stubGlobal(
        "DOMParser",
        class {
          parseFromString(): Document {
            throw new Error("parser exploded");
          }
        }
      );
      expect(htmlToMarkdown("<p>x</p>")).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it("warns when the parsed document has no body", () => {
    withWarnSpy((warn) => {
      vi.stubGlobal(
        "DOMParser",
        class {
          parseFromString(): { body: null } {
            return { body: null };
          }
        }
      );
      expect(htmlToMarkdown("<p>x</p>")).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it("warns when the walk throws something that is not a cap breach", () => {
    // The third fault site, and the one the CapExceeded discrimination is about:
    // the walk's catch must tell its own sentinel apart from a real bug. A body
    // whose childNodes getter throws reaches serializeBlocks and blows up there.
    withWarnSpy((warn) => {
      const body = {
        get childNodes(): never {
          throw new TypeError("boom");
        },
      };
      vi.stubGlobal(
        "DOMParser",
        class {
          parseFromString(): { body: unknown } {
            return { body };
          }
        }
      );
      expect(htmlToMarkdown("<p>x</p>")).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});

describe("htmlToMarkdown — block separators", () => {
  it("keeps sibling <div> lines as separate blocks", () => {
    // A <div> is block-level even when it holds only inline children; folding it
    // into the inline run merged the lines.
    expect(htmlToMarkdown("<div><span>one</span></div><div><span>two</span></div>")?.markdown).toBe(
      "one\n\ntwo"
    );
  });

  it("treats a run of 2+ <br> as a block separator, not a hard break", () => {
    expect(htmlToMarkdown("one<br><br>two")?.markdown).toBe("one\n\ntwo");
  });

  it("keeps a single <br> as a hard break", () => {
    expect(htmlToMarkdown("one<br>two")?.markdown).toBe("one\\\ntwo");
  });

  it("emits nothing for a <br>-only block instead of a stray backslash", () => {
    expect(htmlToMarkdown("<p>one</p><p><br></p><p>two</p>")?.markdown).toBe("one\n\ntwo");
  });

  it("drops a <br> separating two block-level siblings", () => {
    expect(
      htmlToMarkdown("<div><span>one</span></div><br><div><span>two</span></div>")?.markdown
    ).toBe("one\n\ntwo");
  });

  it("preserves rich structure across separated blocks", () => {
    expect(
      htmlToMarkdown("<div><strong>one</strong></div><br><div><em>two</em></div>")?.markdown
    ).toBe("**one**\n\n*two*");
  });

  it("keeps a <br> run together when whitespace pretty-printing separates it", () => {
    // Real clipboard HTML is pretty-printed; the newline between the two breaks
    // must not demote the run to two single hard breaks.
    expect(htmlToMarkdown("one<br>\n<br>two")?.markdown).toBe("one\n\ntwo");
  });

  it("splits a <br> run inside a single paragraph into separate blocks", () => {
    // The `<p>` branch shares pushInlineBlocks, so an email-style `a<br><br>b`
    // paragraph splits too — pin it, since only the bare top-level shape is
    // covered above.
    expect(htmlToMarkdown("<p>a<br><br>b</p>")?.markdown).toBe("a\n\nb");
  });

  it("keeps whitespace around a LONE <br> (only a 2+ run is a separator)", () => {
    // The lone break stays inline, so the whitespace buffered while deciding
    // whether a second break followed must come back with it — not be eaten.
    expect(htmlToMarkdown("one<br>\ntwo")?.markdown).toBe("one\\\n two");
  });

  it("serialises <menu> as a list, not a collapsed inline run", () => {
    expect(htmlToMarkdown("<menu><li>one</li><li>two</li></menu>")?.markdown).toBe("- one\n- two");
  });

  it("gives a non-obvious block container its own block", () => {
    // The block-level set is not just DIV — an omitted tag folds back into the
    // inline run, which is the bug this task fixes.
    expect(htmlToMarkdown("<details>one</details><address>two</address>")?.markdown).toBe(
      "one\n\ntwo"
    );
  });

  it("keeps sibling <center> blocks separate (the original merged-lines bug)", () => {
    // <center> is block-level and ubiquitous in email/newsletter HTML; omitting it
    // from BLOCK_LEVEL_TAGS folded consecutive sections into one word-glued line. A
    // heading makes the fragment rich, so the glued output was actually inserted.
    expect(htmlToMarkdown("<h1>T</h1><center>one</center><center>two</center>")?.markdown).toBe(
      "# T\n\none\n\ntwo"
    );
  });

  it("keeps a <br> run together across a comment (Word/Outlook clipboard HTML)", () => {
    // The `<p>` caller used to pass raw childNodes while the inline-run caller
    // pre-filtered, so the same markup split differently depending on its parent.
    expect(htmlToMarkdown("<p>a<br><!--[if !supportLists]--><br>b</p>")?.markdown).toBe("a\n\nb");
    expect(htmlToMarkdown("a<br><!--[if !supportLists]--><br>b")?.markdown).toBe("a\n\nb");
  });

  it("keeps a <br> run together across a SKIP_TAGS element", () => {
    expect(htmlToMarkdown("<p>a<br><style>x{}</style><br>b</p>")?.markdown).toBe("a\n\nb");
  });

  it("drops a trailing <br> instead of stranding its backslash", () => {
    // Browsers append a <br> to close the last line of a contenteditable block.
    // Trimming the token as a unit is what stops the `\` surviving alone.
    expect(htmlToMarkdown("<p>a<br></p><p>b</p>")?.markdown).toBe("a\n\nb");
    expect(htmlToMarkdown("<p>one<br></p>")?.markdown).toBe("one");
  });

  it("drops a leading <br> instead of stranding its backslash", () => {
    expect(htmlToMarkdown("<p><br>one</p>")?.markdown).toBe("one");
  });

  it("still keeps an INTERIOR lone <br> as a hard break", () => {
    // Edge-trimming must not touch a break with content on both sides — that is
    // the hard break the converter is supposed to emit.
    expect(htmlToMarkdown("<p>a<br>b</p>")?.markdown).toBe("a\\\nb");
  });

  it("gives a stray <li> its own block (a copy that starts mid-list)", () => {
    // Bare top-level <li>s used to fold into one inline run and come out glued
    // together with no separator at all.
    expect(htmlToMarkdown("<li>a</li><li>b</li>")?.markdown).toBe("a\n\nb");
  });

  it("still renders <li>s inside a list as list items, not stray blocks", () => {
    // serializeList consumes them directly, so adding LI to the block-level set
    // must not change list rendering.
    expect(htmlToMarkdown("<ul><li>a</li><li>b</li></ul>")?.markdown).toBe("- a\n- b");
  });

  it("does NOT split a <br> run nested inside an emphasis span", () => {
    // The run belongs to the span's inline content, so it stays a hard break —
    // splitting the serialised string here would tear `**x` from `y**`. Markdown
    // cannot express a paragraph break inside emphasis; keeping the span intact
    // is the lesser evil and is the shape the O(n) hoist test also relies on.
    expect(htmlToMarkdown("<p><strong>x<br><br>y</strong>z</p>")?.markdown).toBe("**x\\\n\\\ny**z");
  });
});

describe("inline style runs (PASTE-01b)", () => {
  it("merges adjacent emphasis of the same style", () => {
    expect(convert("<b>A</b><b>B</b>")).toBe("**AB**");
    expect(convert("<b>A<span>B</span></b>")).toBe("**AB**");
  });

  it("balances overlapping emphasis regions", () => {
    // Decision 1 full-region balance closes before neutral content.
    expect(convert("<strong><em>A</em></strong><em>B</em><strong>C</strong>")).toBe(
      "***A***&#8288;*B*&#8288;**C**"
    );
  });

  it("moves edge punctuation outside a run that would not flank", () => {
    expect(convert("<b>Note:</b>text")).toBe("**Note**:text");
    expect(convert("<p>これは<b>「重要」</b>です。</p>")).toBe("これは「**重要**」です。");
  });

  it("keeps one span across a hard break", () => {
    expect(convert("<b>a<br>b</b>")).toBe("**a\\\nb**");
  });

  it("bolds a rejected link's label and keeps a link's own emphasis inside it", () => {
    expect(convert('<b><a href="javascript:x">t</a></b>')).toBe("**t**");
    expect(convert('<a href="https://e.x"><b>t</b></a>')).toBe("[**t**](https://e.x)");
  });

  it("folds a hard break in a link label to a space", () => {
    expect(convert('<a href="https://e.x">a<br>b</a>')).toBe("[a b](https://e.x)");
  });

  it("leaves a flanking closer before trailing whitespace alone", () => {
    expect(convert("<p><b>a.</b> </p>")).toBe("**a.**");
  });
});

describe("heading style runs (PASTE-01b)", () => {
  it("merges adjacent emphasis in a heading", () => {
    expect(convert("<h1><b>A</b><b>B</b></h1>")).toBe("# **AB**");
  });

  it("moves edge punctuation outside a heading's run", () => {
    expect(convert("<h2><b>Note:</b>text</h2>")).toBe("## **Note**:text");
  });

  it("folds a hard break in a heading to a space", () => {
    expect(convert("<h1>a<br>b</h1>")).toBe("# a b");
  });
});

describe("heading trailing hash", () => {
  it("escapes a space-preceded trailing hash run", () => {
    expect(convert("<h1>title #</h1>")).toBe("# title \\#");
  });

  it("escapes a heading that is only a hash run", () => {
    expect(convert("<h2>#</h2>")).toBe("## \\#");
  });

  it("leaves a hash that is part of a word", () => {
    expect(convert("<h1>C#</h1>")).toBe("# C#");
  });
});
