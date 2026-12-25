// @vitest-environment happy-dom
// Raw URLs in pasted rich prose: re-parse the Markdown and read back the targets.
import { Parser } from "commonmark";
import { describe, expect, it } from "vitest";
import { MAX_HREF_LENGTH } from "../../../src/shared/protocol.js";
import { htmlToMarkdown } from "../../../src/webview/cm/paste/html-to-markdown.js";
import {
  nothingOpened,
  partSource,
  splitRawUrls,
} from "../../../src/webview/cm/paste/raw-url-text.js";
import { assertStyleParity } from "./inline-style-oracle.js";
import { linkTargets } from "./link-targets.js";

const convert = (html: string): string => htmlToMarkdown(html)?.markdown ?? "";

const URL = "https://e.test/a_b?q=1&copy=2";
const SRC = "https://e.test/a_b?q=1&amp;copy=2";
const PLAIN = "https://e.test/a";

/** Link destinations as an independent CommonMark parser reads them. */
function commonmarkTargets(md: string): string[] {
  const targets: string[] = [];
  const walk = (node: ReturnType<Parser["parse"]>): void => {
    if (node.type === "link") {
      targets.push(node.destination ?? "");
    }
    for (let child = node.firstChild; child !== null; child = child.next) {
      walk(child);
    }
  };
  walk(new Parser().parse(md));
  return targets;
}

/** Expect the link targets of `text` in prose, a caption and a table cell. */
function expectTargets(text: string, targets: readonly string[]): void {
  const source = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (const html of [
    `<p><b>See</b> ${source} y</p>`,
    `<table><caption>${source}</caption><tr><td>a</td></tr></table>`,
    `<table><tr><td>${source}</td></tr></table>`,
  ]) {
    const md = convert(html);
    expect(linkTargets(md), html).toEqual(targets);
    if (html.startsWith("<p>")) {
      assertStyleParity(html, md, "CommonMark");
    }
  }
}

describe("raw URLs in rich prose", () => {
  it.each([
    ["outside emphasis", `<b>x</b> see ${SRC} now`],
    ["filling emphasis", `<b>${SRC}</b> x`],
    ["inside emphasis", `<i>see ${SRC} now</i> x`],
    ["filling emphasis between letters", `a<b>${SRC}</b>b`],
    ["filling nested emphasis", `a<b><i>${SRC}</i></b><i>b</i>`],
    ["right after emphasis", `<b>x</b>${SRC}`],
    ["right after emphasis ending in punctuation", `<b>x:</b>${SRC}`],
    ["right before emphasis", `${SRC}<b>x</b>`],
    ["right before emphasis starting with punctuation", `${SRC}<b>(x)</b>`],
    ["at the end of emphasis before a letter", `<b>see ${SRC}</b>x`],
    ["in parentheses that emphasis fills", `x<b>(${SRC})</b>x`],
    ["before a sentence's full stop", `<b>x</b> ${SRC}.`],
    ["right after code", `<b><code>x</code></b>${SRC}`],
    ["right before code", `${SRC}<code>x</code>`],
    ["before a line break", `<b>x</b> ${SRC}<br>y`],
    [
      "split into spans of one style",
      `<b>x</b> <span>https://e.</span>test/a<span>_b?q=1&amp;copy=2</span>`,
    ],
    ["in quotes that open in other text", `"<b>x</b> ${SRC}" <b>y</b>`],
    ["after an exclamation mark", `<b>x!</b>${SRC}`],
  ])("keeps the target of a URL %s", (_name, body) => {
    const html = `<p>${body}</p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([URL]);
    expect(commonmarkTargets(md)).toEqual([URL]);
    assertStyleParity(html, md, "CommonMark");
  });

  it.each([
    ["right before emphasis", `${PLAIN}<b>x</b>`],
    ["filling emphasis before a letter", `<b>${PLAIN}</b>x`],
    ["right after bold code", `<b><code>x</code></b>${PLAIN}`],
    ["right before code", `${PLAIN}<code>x</code>`],
    ["before a line break", `${PLAIN}<br>y`],
    ["with a trailing slash before emphasis", `<b>${PLAIN}/</b>x`],
  ])("keeps the target of a URL that needs no escape %s", (_name, body) => {
    const html = `<p>${body}</p>`;
    const md = convert(html);
    const target = body.includes("/</b>") ? `${PLAIN}/` : PLAIN;
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
  });

  it.each([
    ["a heading", `<h2>${SRC} <b>x</b></h2>`],
    ["a list item", `<ul><li><b>x</b> ${SRC}</li></ul>`],
    ["a quote", `<blockquote><p>${SRC}</p></blockquote>`],
    ["a link whose own target is rejected", `<p><b>x</b> <a href="javascript:x">${SRC}</a></p>`],
  ])("keeps the target of a URL in %s", (_name, html) => {
    expect(linkTargets(convert(html))).toEqual([URL]);
  });

  it.each([
    ["www.e.test/a_b", "http://www.e.test/a_b"],
    ["https://e.test/a|b", "https://e.test/a|b"],
    ["mailto:www.e.test/a_b", "http://www.e.test/a_b"],
    ["https://e.test/?a=1&amp;copy;=2", "https://e.test/?a=1&copy;=2"],
    ["https://e.test/a\\_b", "https://e.test/a\\_b"],
    ["https://e.test/(a_b)", "https://e.test/(a_b)"],
  ])("links %s, which a bare or <…> form would not carry", (src, target) => {
    const html = `<p><b>x!</b>${src}<b>y</b></p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
    // A raw pipe would add a cell when the text lands in a table row.
    expect(md).not.toMatch(/(?<!\\)\|/);
  });

  it.each([
    ["www. after a colon", "see:www.e.test/a_b", "http://www.e.test/a_b"],
    ["www. after a colon, before emphasis", "see:www.e.test/a<b>x</b>", "http://www.e.test/a"],
    ["a query right after the host", "https://e.test?flag", "https://e.test?flag"],
    ["a fragment right after the host", "https://e.test#section", "https://e.test#section"],
    ["a hashbang right after the host", "https://e.test#!/a", "https://e.test#!/a"],
    ["a query right after a www. host", "www.e.test?flag", "http://www.e.test?flag"],
  ])("links the whole of a URL with %s", (_name, body, target) => {
    const html = `<p><b>See</b> ${body}</p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
  });

  it.each([
    ["https://e.test:news", "https://e.test", ":news"],
    ["https://e.test:news/a_b", "https://e.test", ":news/a\\_b"],
    ["https://e.test:8443", "https://e.test:8443", ""],
    ["https://user:pw@e.test:8443/a_b", "https://user:pw@e.test:8443/a_b", ""],
    ["https://user@%65xample.com/a_b", "https://user@%65xample.com/a_b", ""],
    ["https://us+er:p$w@e.test/a_b", "https://us+er:p$w@e.test/a_b", ""],
  ])("reads only a number after the host of %s as its port", (text, url, rest) => {
    const md = convert(`<p><b>x</b>${text}</p>`);
    expect(md).toBe(`**x**<${url}>${rest}`);
    expect(linkTargets(md)).toEqual([url]);
  });

  // The editor's parser would take dotted user information in a bare URL for its host.
  it.each([
    "https://user.test@e.test/a",
    "https://user.test@%65xample.com/a",
    "https://user.test:pw@e.test:8443/a",
    "https://user.test@[::1]:8443/a",
    "https://me@corp.test:pw@e.test/a",
    "https://user.test:p'ass@e.test/a_b",
    "https://user.test:p(as)s@e.test/a_b",
    "https://user.test:123!@e.test/a_b",
    "https://,bob!tag@e.test/a_b",
    "https://user.test:123(foo)@e.test:8443/a_b",
    "https://user.test:123,x@e.test/a_b",
    "https://user.test,name@e.test:8443",
    "https://user.test,name@e.test?a_b",
    "https://user.test,name@e.test#!/a_b",
    "https://user.test,name@e.test#/a_b",
    "https://user.test:123(foo)@[::1]:8443/a_b",
    "https://user.test,name@[::1]",
    "https://user.test,name@localhost/a_b",
    "https://user.test,name@intranet/a_b",
    "https://user.test,name@intranet:8080/a_b",
    "https://user.test:123!x@e.test/a_b",
    "https://e.test,bob_c@mail.test",
    "https://user.test!name:pw@e.test/a_b",
    "https://user.test,name:pw@e.test/a_b",
  ])("does not take the user information of %s for its host", (url) => {
    for (const html of [
      `<p><b>x</b> ${url} y</p>`,
      `<p><b>x</b>${url}</p>`,
      `<table><caption>${url}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${url}</td></tr></table>`,
    ]) {
      const md = convert(html);
      expect(linkTargets(md)).toEqual([url]);
      if (html.startsWith("<p>")) {
        assertStyleParity(html, md, "CommonMark");
      }
    }
  });

  it.each([
    ["https://e.testを参照.", "https://e.test"],
    ["https://e.testを参照a_b.", "https://e.test"],
    ["https://e.testかinfo@mail.test", "https://e.test"],
    ["https://e.testまたはbob_c@mail.testへ", "https://e.test"],
    ["https://e.test:80かinfo@mail.test", "https://e.test:80"],
  ])("ends the first URL of %s at its host", (text, target) => {
    const prose = `<p><b>x</b> ${text} y</p>`;
    for (const html of [
      prose,
      `<p><b>x</b>${text}</p>`,
      `<table><caption>${text}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${text}</td></tr></table>`,
    ]) {
      expect(linkTargets(convert(html))[0]).toBe(target);
    }
    assertStyleParity(prose, convert(prose), "CommonMark");
  });

  it("does not make an image of a URL after an exclamation mark", () => {
    const html = "<p><b>See</b> !www.e.test/a_b</p>";
    const md = convert(html);
    expect(md).toContain("](http://www.e.test/a_b)");
    expect(linkTargets(md)).toEqual(["http://www.e.test/a_b"]);
    expect(commonmarkTargets(md)).toEqual(["http://www.e.test/a_b"]);
    assertStyleParity(html, md, "CommonMark");
  });

  // The editor's parser would end these hosts early in a bare URL.
  it.each([
    "https://www.bücher.test/a",
    "https://www.bücher.test",
    "https://a.b.例え.テスト:80/a",
    "https://www.e%2Dx.test/a",
    "https://e.test./a",
    "https://e.vermögensberatung/a_b",
    "https://e.vermögensberatung/a",
  ])("keeps the whole host of %s", (url) => {
    for (const html of [
      `<p><b>x</b> ${url} y</p>`,
      `<table><caption>${url}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${url}</td></tr></table>`,
    ]) {
      expect(linkTargets(convert(html))).toEqual([url]);
    }
    const label = `<p><a href="https://out.test/x">${url}</a></p>`;
    expect(linkTargets(convert(label))).toEqual(["https://out.test/x"]);
    assertStyleParity(label, convert(label), "CommonMark");
  });

  it.each([
    "https://e.test.",
    "https://e.test/a!b?",
    "www.e.test...",
    "me@www.e.test",
    "me.www.a.b@e.test",
  ])("leaves %s bare", (text) => {
    expect(convert(`<p><b>x</b> ${text} y</p>`)).toBe(`**x** ${text} y`);
  });

  it.each([
    ["https://e.testを参照", "<https://e.test>を参照"],
    ["https://e.test/é?a#b", "<https://e.test/é?a#b>"],
    ["http://localhost/a", "<http://localhost/a>"],
    ["https://e.test?;", "<https://e.test?;>"],
    ["(https://e.test/a)", "(<https://e.test/a>)"],
  ])("writes %s as an explicit link", (text, source) => {
    expect(convert(`<p><b>x</b> ${text} y</p>`)).toBe(`**x** ${source} y`);
    expect(convert(`<p>${text}<b>y</b></p>`)).toBe(`${source}**y**`);
  });

  it.each([
    ["https://e.testを参照", "https://e.test"],
    ["https://e.test:80を参照", "https://e.test:80"],
    ["www.e.testを参照", "http://www.e.test"],
    ["https://例え.テスト/a", "https://例え.テスト/a"],
    ["https://bücher.test/a", "https://bücher.test/a"],
  ])("ends the host of %s before the text that follows it", (text, target) => {
    const html = `<p><b>詳細</b>${text}</p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
  });

  it("leaves a placeholder host as text", () => {
    expect(convert("<p><b>x</b> https://%s/a_b</p>")).toBe("**x** https://%s/a\\_b");
  });

  it("links a query right after the longest host name and a port", () => {
    const labels = [63, 63, 63, 61].map((length) => "a".repeat(length));
    const url = `https://${labels.join(".")}:8443?flag`;
    expect(linkTargets(convert(`<p><b>x</b> ${url}</p>`))).toEqual([url]);
  });

  // The scanner reads no URL here, but the editor's parser would.
  it.each([
    "/var/www.e.test/",
    "first_last@www.e.test/path",
    "/var/www.e.test/log_a",
    "old-www.e.test/a_b",
    "cdn.www.e.test/a",
    "www.first.last@e.test",
    "https://-e.test/a",
    "mailto:www.first.last@e.test",
  ])("keeps %s plain text", (text) => {
    for (const html of [
      `<p><b>x</b> ${text} y</p>`,
      `<p>${text}<b>site</b></p>`,
      `<p>${text}<code>y</code></p>`,
      `<p>${text}<br>y</p>`,
      `<table><caption>${text}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${text}</td></tr></table>`,
    ]) {
      const md = convert(html);
      expect(linkTargets(md)).toEqual([]);
      if (html.startsWith("<p>")) {
        assertStyleParity(html, md, "CommonMark");
      }
    }
  });

  it.each([
    ["“https://e.test/a_b”", "https://e.test/a_b"],
    ["“https://e.test/a”", "https://e.test/a"],
    ["“https://e.test?q=a_b”,", "https://e.test?q=a_b"],
    ["„https://e.test/a_b“", "https://e.test/a_b"],
    ["«https://e.test/a_b»", "https://e.test/a_b"],
    ["‘https://e.test/a_b’.", "https://e.test/a_b"],
    ["https://e.test/it’s_a", "https://e.test/it’s_a"],
    ["「https://e.test/a_b」を参照", "https://e.test/a_b"],
    ["『https://e.test/a_b』。【x】", "https://e.test/a_b"],
    ["https://e.test/a_b」c", "https://e.test/a_b」c"],
    ["(https://e.test/a_b)を参照", "https://e.test/a_b"],
    ["(https://e.test/a(b))を参照", "https://e.test/a(b)"],
    ["(see https://e.test/a_b),c", "https://e.test/a_b"],
    ["(see) https://e.test/a_b)c", "https://e.test/a_b)c"],
    ["（https://e.test/a）を", "https://e.test/a"],
    ["'https://e.test/a_b'を", "https://e.test/a_b"],
    ["'https://e.test/a_b'.", "https://e.test/a_b"],
    ["'https://e.test/a_b',次", "https://e.test/a_b"],
    ["'https://e.test/a_b'/x", "https://e.test/a_b"],
    ["u='https://e.test/a_b';", "https://e.test/a_b"],
    ["['https://e.test/a_b','label']", "https://e.test/a_b"],
    ["{href:'https://e.test/a_b',target:'_blank'}", "https://e.test/a_b"],
    ["'https://e.test/a_b'や'foo'を", "https://e.test/a_b"],
    ["'https://e.test/a_b'をdon't", "https://e.test/a_b"],
    ["'see https://e.test/a_b' and don't", "https://e.test/a_b"],
    ["‘don’t https://e.test/a_b’を", "https://e.test/a_b"],
    ["“https://e.test/a_b”を", "https://e.test/a_b"],
    ["‘https://e.test/a_b’を", "https://e.test/a_b"],
    ["„https://e.test/a_b“を", "https://e.test/a_b"],
    ["„https://e.test/a_b”を", "https://e.test/a_b"],
    ["‚https://e.test/a_b‘を", "https://e.test/a_b"],
    ["‚https://e.test/a_b’を", "https://e.test/a_b"],
    ["«https://e.test/a_b»を", "https://e.test/a_b"],
    ["‹https://e.test/a_b›を", "https://e.test/a_b"],
    ["(https://e.test/a_b)を", "https://e.test/a_b"],
    ["[https://e.test/a_b]を", "https://e.test/a_b"],
    ["{https://e.test/a_b}を", "https://e.test/a_b"],
    ["「https://e.test/a_b」を", "https://e.test/a_b"],
    ["『https://e.test/a_b』を", "https://e.test/a_b"],
    ["（https://e.test/a_b）を", "https://e.test/a_b"],
    ["［https://e.test/a_b］を", "https://e.test/a_b"],
    ["｛https://e.test/a_b｝を", "https://e.test/a_b"],
    ["＜https://e.test/a_b＞を", "https://e.test/a_b"],
    ["【https://e.test/a_b】を", "https://e.test/a_b"],
    ["《https://e.test/a_b》を", "https://e.test/a_b"],
    ["〈https://e.test/a_b〉を", "https://e.test/a_b"],
    ["〔https://e.test/a_b〕を", "https://e.test/a_b"],
    ["｢https://e.test/a_b｣を", "https://e.test/a_b"],
    ["{https://e.test/a_b}", "https://e.test/a_b"],
    [String.raw`\url{https://e.test/a_b}.`, "https://e.test/a_b"],
    ["＜https://e.test/a_b＞", "https://e.test/a_b"],
    ["„https://e.test/a_b“;", "https://e.test/a_b"],
    ['"https://e.test/a_b"を', "https://e.test/a_b"],
    ["‘https://e.test/it’s_a’を", "https://e.test/it’s_a"],
    ["'https://e.test/?token=abc='を", "https://e.test/?token=abc="],
    ["'https://e.test/?token=abc=','label'", "https://e.test/?token=abc="],
    ["'https://e.test/it's_a'を", "https://e.test/it's_a"],
    ["'https://e.test/P('a','b')/x'を", "https://e.test/P('a','b')/x"],
    ["'https://e.test/it's_a is down'", "https://e.test/it's_a"],
    ["'https://e.test/L'%C3%89tranger est'", "https://e.test/L'%C3%89tranger"],
    ["'Tis https://e.test/it's_a", "https://e.test/it's_a"],
    ["'Tis https://e.test/P('1')/x", "https://e.test/P('1')/x"],
    ["'https://e.test/?q='東京'&lang=ja'", "https://e.test/?q='東京'&lang=ja"],
    ["'https://e.test/P('東京')/x'", "https://e.test/P('東京')/x"],
    ["'https://e.test/?q=''&b=1'", "https://e.test/?q=''&b=1"],
    ["'https://e.test/?q='-a'&b=1'", "https://e.test/?q='-a'&b=1"],
    ["'x'を https://e.test/?q=a_b'", "https://e.test/?q=a_b'"],
    ["{https://e.test/{id}_b}", "https://e.test/{id}_b"],
    ["「https://e.test/「a」_b」", "https://e.test/「a」_b"],
  ])("reads the quotes and brackets around the URL in %s", (text, target) => {
    const source = text.replace(/&/g, "&amp;");
    for (const html of [
      `<p><b>See</b> ${source} y</p>`,
      `<p>${source}<b>y</b></p>`,
      `<table><caption>${source}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${source}</td></tr></table>`,
    ]) {
      const md = convert(html);
      expect(linkTargets(md)).toEqual([target]);
      if (html.startsWith("<p>")) {
        assertStyleParity(html, md, "CommonMark");
      }
    }
  });

  it.each([
    ["at the start", "< https://e.test/a_b>を", ["https://e.test/a_b"]],
    ["after a word", "参照 < https://e.test/a_b>を", ["https://e.test/a_b"]],
    ["before a www. address", "< www.e.test/a_b>を", ["http://www.e.test/a_b"]],
    ["before a URL that closes with a space", "< https://e.test/a_b > c", ["https://e.test/a_b"]],
    [
      "before two URLs",
      "< https://a.test、https://e.test/a_b>を",
      ["https://a.test", "https://e.test/a_b"],
    ],
    [
      "inside other angle brackets",
      "<see < https://e.test/a_b> https://e.test/c_d>を",
      ["https://e.test/a_b", "https://e.test/c_d"],
    ],
    // Not a comparison: nothing compares with a URL, and a URL has no raw `>`.
    ["after an operand", "a < https://e.test/a_b>c", ["https://e.test/a_b"]],
  ])("reads a `<` and a space as an opening bracket %s", (_name, text, targets) => {
    expectTargets(text, targets);
  });

  it.each([
    ["a number", "1 < 2 https://e.test/a_b>c", ["https://e.test/a_b>c"]],
    ["a word that ends in `>`", "<a < b> https://e.test/a_b>c", ["https://e.test/a_b>c"]],
    ["a number in the same word", "1 < 2、https://e.test/a_b>c", ["https://e.test/a_b>c"]],
    [
      "an email address that starts like a URL",
      "1 < www.me.you@e.test、https://e.test/a_b>c",
      ["https://e.test/a_b>c"],
    ],
    // The same shape as the comparison above, so it is read the same way.
    ["a label", "< 詳細: https://e.test/a_b>を", ["https://e.test/a_b>を"]],
    [
      "another URL",
      "< https://a.test/a_b https://e.test/a_b>c",
      ["https://a.test/a_b", "https://e.test/a_b>c"],
    ],
    [
      "a simple URL",
      "< https://a.test/a https://e.test/a_b>c",
      ["https://a.test/a", "https://e.test/a_b>c"],
    ],
  ])("does not keep a `<` and a space open past %s", (_name, text, targets) => {
    expectTargets(text, targets);
  });

  it.each([
    ["the style changes", "<b>&lt;</b> https://e.test/a_b&gt;を", "https://e.test/a_b"],
    ["a line breaks", "<b>x</b> &lt;<br>https://e.test/a_b&gt;を", "https://e.test/a_b"],
    ["code follows", "&lt; <code>x</code> https://e.test/a_b&gt;c", "https://e.test/a_b>c"],
    ["code touches the URL", "&lt; <code>x</code>https://e.test/a_b&gt;c", "https://e.test/a_b>c"],
  ])("reads a `<` and a space in prose where %s", (_name, body, target) => {
    const html = `<p>${body} <i>x</i></p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
  });

  it.each([
    ["参照'<b>https://e.test/a_b'を参照</b>", "https://e.test/a_b"],
    ["参照'<b><i>https://e.test/a_b'を</i></b>", "https://e.test/a_b"],
    ["see'<b>https://e.test/a_b'を</b>", "https://e.test/a_b"],
    ["<b>参照'</b>https://e.test/a_b'を", "https://e.test/a_b"],
    ["参照'<b>https://e.test/a_b'</b>を", "https://e.test/a_b"],
    ["参照'<b>https://e.test/a_b'</b>s", "https://e.test/a_b"],
    ['5"の "<b>https://e.test/a_b"を</b>', "https://e.test/a_b"],
    ["'Tis '<b>https://e.test/a_b'を</b>", "https://e.test/a_b"],
    ["参照'<b>https://e.test/a_b/it's_a'を</b>", "https://e.test/a_b/it's_a"],
    ["it'<b>s https://e.test/a_b</b>", "https://e.test/a_b"],
    ["参照'<b>https://e.test/a_b</b>'を", "https://e.test/a_b"],
    ["参照 '<b>https://e.test/a_b'を</b>", "https://e.test/a_b"],
    ["参照「<b>https://e.test/a_b」を</b>", "https://e.test/a_b"],
    ['参照"<b>https://e.test/a_b"を</b>', "https://e.test/a_b"],
    ["don'<b>t</b> https://e.test/a_b", "https://e.test/a_b"],
  ])("reads a quote and a URL across a change of style in %s", (source, target) => {
    const html = `<p>${source} <i>x</i></p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual([target]);
    assertStyleParity(html, md, "CommonMark");
  });

  it("keeps a quoted URL across a change of style in a link label as text", () => {
    const md = convert(
      `<p><a href="https://o.test/">参照'<b>https://e.test/a_b'を</b></a> <i>x</i></p>`
    );
    expect(linkTargets(md)).toEqual(["https://o.test/"]);
  });

  it("reads two quoted URLs in one run of text as two", () => {
    const md = convert("<p><b>x</b> ['https://e.test/a_b','https://e.test/c_d']</p>");
    expect(linkTargets(md)).toEqual(["https://e.test/a_b", "https://e.test/c_d"]);
  });

  it.each([
    "http://localhost:3000/https://e.test/a",
    "https://bücher.test/www.e.test/a",
    "http://my_host.a_b/www.e.test/a",
  ])("links the whole of %s, not the URL in its path", (url) => {
    for (const html of [
      `<p><b>x</b> ${url} y</p>`,
      `<table><caption>${url}</caption><tr><td>a</td></tr></table>`,
      `<table><tr><td>${url}</td></tr></table>`,
    ]) {
      expect(linkTargets(convert(html))).toEqual([url]);
    }
  });

  it.each([
    ["<b>x:</b>me@www.e.test", "me@www.e.test"],
    ["me@www.e.test<b>x</b>", "me@www.e.test"],
    ["<b>me@www.e.test.</b>x", "me@www.e.test"],
  ])("keeps the mail link in %s", (body, target) => {
    const html = `<p>${body}</p>`;
    expect(linkTargets(convert(html))).toEqual([target]);
    assertStyleParity(html, convert(html), "CommonMark");
  });

  // The repairs of inline-runs.ts put another character next to the address, or split it.
  it.each([
    "<b>x_</b>me@www.e.test",
    "me@www.e.test<b>-x</b>",
    "<b><code>x</code></b>m@www.e.test",
  ])("links no part of the address in %s", (body) => {
    const html = `<p>${body}</p>`;
    expect(linkTargets(convert(html)).filter((url) => !url.includes("@"))).toEqual([]);
    assertStyleParity(html, convert(html), "CommonMark");
  });

  it.each(["https://[::1]:8443/a_b", "https://[2001:db8::1]/a_b", "https://[::1]"])(
    "keeps the target of %s",
    (url) => {
      for (const html of [
        `<p><b>x</b> ${url} y</p>`,
        `<p>${url}<b>y</b></p>`,
        `<table><tr><td>${url}</td></tr></table>`,
      ]) {
        expect(linkTargets(convert(html))).toEqual([url]);
      }
      const prose = `<p><b>x</b> ${url} y</p>`;
      assertStyleParity(prose, convert(prose), "CommonMark");
    }
  );

  it.each(["www.e.test/@user_a", "www.e.test?q=@user", "www.e.test#@user_a"])(
    "links the whole of %s, whose @ is not in an email address",
    (url) => {
      expect(linkTargets(convert(`<p><b>x</b>${url}</p>`))).toEqual([`http://${url}`]);
    }
  );

  it("leaves a host bare before a question mark that ends the sentence", () => {
    expect(convert("<p><b>Is it</b> https://e.test?</p>")).toBe("**Is it** https://e.test?");
  });

  it("reads a quote in its context, not at the edge of its styled text", () => {
    // An inch mark, not an opening quote: the last `"` belongs to the URL.
    expect(linkTargets(convert(`<p><b>5"</b> https://e.test/?q=a_b"</p>`))).toEqual([
      'https://e.test/?q=a_b"',
    ]);
    // An opening quote whose text starts in another element.
    expect(linkTargets(convert(`<p>"<b>x</b> https://e.test/?q=a_b"</p>`))).toEqual([
      "https://e.test/?q=a_b",
    ]);
  });

  it.each([
    ["before", `${PLAIN}<a href="https://out.test/x">k</a>`, [PLAIN, "https://out.test/x"]],
    ["after", `<a href="https://out.test/x">k</a>${PLAIN}`, ["https://out.test/x", PLAIN]],
  ])("keeps both targets of a URL right %s a link", (_name, body, targets) => {
    const html = `<p>${body}</p>`;
    const md = convert(html);
    expect(linkTargets(md)).toEqual(targets);
    assertStyleParity(html, md, "CommonMark");
  });

  it("keeps two URLs that touch at a style change apart", () => {
    const md = convert(`<p>${SRC}<b>${SRC}</b></p>`);
    expect(linkTargets(md)).toEqual([URL, URL]);
  });

  it("leaves a URL bare when nothing around it can join it", () => {
    expect(convert(`<p><b>x</b> ${PLAIN} <b>${PLAIN}</b></p>`)).toBe(`**x** ${PLAIN} **${PLAIN}**`);
    expect(convert(`<p><b>x</b> ${PLAIN}<br></p>`)).toBe(`**x** ${PLAIN}`);
  });

  it("leaves a URL too long to open as escaped text", () => {
    const long = `https://e.test/a_${"b".repeat(MAX_HREF_LENGTH)}`;
    const md = convert(`<p><b>x</b> ${long}</p>`);
    expect(md.replace(/\\/g, "")).toBe(`**x** ${long}`);
    expect(linkTargets(md)).toEqual([]);
  });

  it.each([
    ["https://e.test/", 0],
    ["https://e.test/", 1],
    ["www.e.test/", 0],
    ["www.e.test/", 1],
  ])(
    "leaves a simple %s URL bare only up to the length Quoll opens (over by %i)",
    (start, over) => {
      const scheme = start.startsWith("www.") ? "http://" : "";
      const url = start + "b".repeat(MAX_HREF_LENGTH + over - scheme.length - start.length);
      for (const html of [`<p><b>x</b> ${url} y</p>`, `<table><tr><td>${url}</td></tr></table>`]) {
        const md = convert(html);
        expect(linkTargets(md)).toEqual(over ? [] : [url]);
        expect(md.includes(url)).toBe(!over);
      }
    }
  );

  it("does not leave a simple URL too long to open bare next to emphasis", () => {
    const long = `https://e.test/${"b".repeat(MAX_HREF_LENGTH)}`;
    const html = `<p>${long}<b>x</b></p>`;
    expect(linkTargets(convert(html))).toEqual([]);
    assertStyleParity(html, convert(html), "CommonMark");
  });

  it("does not count a linked URL as Markdown syntax of its own", () => {
    expect(htmlToMarkdown(`<p>${SRC}</p>`)?.emittedMarkdownSyntax).toBe(false);
  });
});

describe("raw URLs in a link label", () => {
  it.each([
    ["alone", SRC],
    ["in a sentence", `see ${SRC} now`],
    ["filling emphasis", `<b>${SRC}</b>`],
    ["right before emphasis", `${SRC}<b>x</b>`],
    ["right after bold code", `<b><code>x</code></b>${SRC}`],
    ["right after emphasis ending in punctuation", `<b>x:</b>${SRC}`],
    ["filling emphasis before a letter", `<b>${SRC}/</b>x`],
    ["without anything to escape", PLAIN],
    ["without anything to escape, right before emphasis", `${PLAIN}<b>x</b>`],
    ["without a scheme", "www.e.test/a_b"],
    ["with a character reference", "https://e.test/?a&amp;copy;=2"],
    ["with brackets", "https://e.test/a[0]_b"],
    ["with a query right after the host", "https://e.test?flag"],
    ["with a fragment right after the host", "https://e.test#section"],
    ["with user information", "https://user.test@e.test/a"],
    ["in quotes", '"https://e.test/b"'],
  ])("keeps the outer link and its text with a URL %s", (_name, label) => {
    for (const html of [
      `<p><a href="https://out.test/x">${label}</a></p>`,
      `<p>a<b><a href="https://out.test/x">${label}</a></b>b</p>`,
    ]) {
      const md = convert(html);
      expect(commonmarkTargets(md)).toEqual(["https://out.test/x"]);
      assertStyleParity(html, md, "CommonMark");
      // The editor's parser may see a bare URL in the label, but only a whole one.
      expect(linkTargets(md).filter((url) => url !== PLAIN)).toEqual(["https://out.test/x"]);
    }
  });

  it("leaves the usual URL-as-its-own-label link readable", () => {
    expect(convert(`<p><a href="${PLAIN}">${PLAIN}</a></p>`)).toBe(`[${PLAIN}](${PLAIN})`);
  });
});

// A fixed seed: a change in the parser, or a hole in the bare shapes, shows up here.
describe("generated raw URLs", () => {
  function picker(seed: number): (from: readonly string[], upTo: number) => string {
    let state = seed;
    const random = (n: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return (state >>> 16) % n;
    };
    return (from, upTo) =>
      Array.from({ length: random(upTo + 1) }, () => from[random(from.length)]).join("");
  }
  const webLinks = (md: string): string[] =>
    linkTargets(md).filter((url) => /^(?:https?:|www\.)/i.test(url));

  it("reads every bare URL as the scanner does", () => {
    const pick = picker(1);
    const chars = ["a", "B", "7", "-", ".", "/", ":", "80", "@", "?", "!", ",", ";", "%", "+", "#"];
    let bare = 0;
    for (let i = 0; i < 6_000; i++) {
      const start = ["https://", "http://", "www."][i % 3];
      const host = pick(["e", "-", "7", "."], 3);
      const token = `${start}${i % 8 === 0 ? "-" : "a"}${host}.b.test${pick(["/", ":80", ""], 1)}${pick([...chars, "www.", "https://", "$"], 8)}`;
      const [part, ...rest] = splitRawUrls(token, nothingOpened());
      if (part.kind !== "bare") {
        continue;
      }
      bare++;
      expect(rest).toEqual([]);
      const scanned = splitRawUrls(token, nothingOpened(), "*").filter((p) => p.kind === "link");
      expect(linkTargets(token)).toEqual(scanned.map((p) => p.text));
    }
    expect(bare).toBeGreaterThan(1_000);
  });

  it("writes text that is not a URL so that no web link forms", () => {
    const pick = picker(2);
    const pieces = ["www.", "https://", "http://", "mailto:", "a", "b.c", "_", "-", ".", "@", "/"];
    const marks = [":", "\\", "*", "&", "~", "|", "é", "日本", "^", "+", "!"];
    let texts = 0;
    for (let i = 0; i < 6_000; i++) {
      const token = pick([...pieces, ...marks], 9);
      const parts = splitRawUrls(token, nothingOpened(), "*");
      for (const part of parts.filter((p) => p.kind !== "link")) {
        texts++;
        expect(webLinks(partSource(part)), token).toEqual([]);
      }
    }
    expect(texts).toBeGreaterThan(1_000);
  });
});

it.each([
  ["URLs", 250_000, "[https://a/]"],
  // Shorter: most of its time goes to the many elements, not to the URLs.
  ["URLs that touch emphasis", 60_000, "<b>https://a/_</b>https://a/"],
  ["URLs written with a label", 250_000, "!www.a.b/_ "],
  ["www. labels in one word", 250_000, "www."],
  ["www. labels that end in no host", 250_000, "www.", "_"],
  ["scripts that change in one host", 100_000, ".aaか", "", "https://a"],
  ["full stops in one host", 250_000, ".", "a", "www.a"],
  ["@ in one user information", 250_000, "a@-", "", "https://"],
  ["full stops after a plain path", 250_000, "a.", "(", "https://e.test/"],
  ["empty quotes in one URL", 250_000, "=''", "", "'https://e.test/?"],
  ["quotes that do not close in one URL", 250_000, "='a(", "", "'https://e.test/?"],
])("converts a long run of %s in linear time", (_name, length, unit, end = "", start = "") => {
  const html = `<p>${start}${unit.repeat(Math.floor(length / unit.length))}${end}</p>`;
  const from = performance.now();
  expect(htmlToMarkdown(html)).not.toBeNull();
  expect(performance.now() - from).toBeLessThan(3_000);
});
