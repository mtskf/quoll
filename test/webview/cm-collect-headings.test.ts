// @vitest-environment happy-dom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { gfmParser } from "../../src/markdown/gfm-parser.js";
import {
  atxHeadingText,
  collectHeadings,
  headingSlugSource,
  referenceLabels,
  slugifyHeadingText,
} from "../../src/webview/cm/headings.js";
import { linkDestination } from "../../src/webview/cm/link-destination.js";
import { decodeNamedEntity } from "../../src/webview/cm/named-entity.js";
import { fullTree } from "./helpers/full-tree.js";

// Real implementation, call count observable.
vi.mock("../../src/webview/cm/link-destination.js", { spy: true });

function stateOf(doc: string) {
  return EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
}

function headingsOf(doc: string) {
  const state = stateOf(doc);
  return collectHeadings(state, fullTree(state));
}

describe("collectHeadings", () => {
  it("collects ATX headings in document order with level/from/to", () => {
    const hs = headingsOf("# a\n\n### c\n\ntext\n");
    expect(hs.map((h) => h.level)).toEqual([1, 3]);
    expect(hs[0].from).toBe(0);
    expect(hs.every((h) => h.to > h.from)).toBe(true);
  });
  it("ignores non-heading nodes (fenced code, plain text)", () => {
    expect(headingsOf("```\n# not a heading\n```\n\n## real\n").map((h) => h.level)).toEqual([2]);
  });
});

describe("atxHeadingText", () => {
  it("strips the ATX opener and an optional closing run", () => {
    expect(atxHeadingText("## Getting started")).toBe("Getting started");
    expect(atxHeadingText("###   Spaced   ")).toBe("Spaced");
    expect(atxHeadingText("## Closed ##")).toBe("Closed");
    expect(atxHeadingText("#")).toBe("");
  });

  it("reads `# #` as empty: the second hash is a closing run", () => {
    expect(atxHeadingText("# #")).toBe("");
  });
});

describe("slugifyHeadingText", () => {
  it("lowercases, drops punctuation and hyphenates whitespace (GitHub-style)", () => {
    expect(slugifyHeadingText("Getting Started")).toBe("getting-started");
    expect(slugifyHeadingText("What's new, really?")).toBe("whats-new-really");
    expect(slugifyHeadingText("  Trim   me  ")).toBe("trim-me");
    expect(slugifyHeadingText("snake_case and dash-case")).toBe("snake_case-and-dash-case");
  });

  it("keeps letters, numbers and marks from non-Latin scripts", () => {
    expect(slugifyHeadingText("設計メモ")).toBe("設計メモ");
    expect(slugifyHeadingText("Café Ünicode")).toBe("café-ünicode");
  });

  it("normalises to NFC so a decomposed heading matches a composed fragment", () => {
    // A macOS-pasted heading can arrive NFD ("e" + U+0301) while the fragment
    // is NFC. Same function on both sides only helps if it canonicalises first.
    expect(slugifyHeadingText("Café")).toBe(slugifyHeadingText("Café"));
    expect(slugifyHeadingText("Café")).toBe("café");
  });

  it("drops emoji and symbol runs rather than transliterating them", () => {
    expect(slugifyHeadingText("🚧 Work in progress")).toBe("work-in-progress");
  });

  it("slugs emphasis and inline code the way GitHub does", () => {
    expect(slugifyHeadingText("Some **bold** heading")).toBe("some-bold-heading");
    expect(slugifyHeadingText("The `foo` API")).toBe("the-foo-api");
  });

  it("slugs whatever string it is handed — raw link source included", () => {
    // NOT a divergence pin any more: it is the statement that this function
    // makes no claim about its INPUT. Handed raw source it leaks the
    // destination, which is exactly why the fragment-link resolver feeds it
    // headingSlugSource (below) rather than headingDisplayText.
    expect(slugifyHeadingText("A [link](b)")).toBe("a-linkb");
  });

  it("is idempotent on an already-slugged string", () => {
    const once = slugifyHeadingText("Some **bold** heading!");
    expect(slugifyHeadingText(once)).toBe(once);
  });

  it("keeps a slug NFC when removing punctuation exposes a combining mark", () => {
    const slug = slugifyHeadingText("e!\u0301");
    expect(slugifyHeadingText(slug)).toBe(slug);
    expect(slug).toBe("é");
  });

  it("returns an empty string for a text with nothing sluggable", () => {
    expect(slugifyHeadingText("!!!")).toBe("");
    expect(slugifyHeadingText("")).toBe("");
  });
});

describe("headingSlugSource", () => {
  /** Slug the SOLE heading of `doc` the way the fragment-link resolver does. */
  function slugOf(doc: string): string {
    const state = stateOf(doc);
    const tree = fullTree(state);
    const [heading] = collectHeadings(state, tree);
    expect(heading).toBeDefined();
    const labels = referenceLabels(state, tree);
    return slugifyHeadingText(headingSlugSource(state, tree, heading, labels) ?? "");
  }

  it("drops the ATX marks without a regex — HeaderMark covers opener and closer", () => {
    expect(slugOf("## Getting Started")).toBe("getting-started");
    expect(slugOf("## Closed ##")).toBe("closed");
  });

  it("slugs a link's TEXT, not its destination (the anchor GitHub produces)", () => {
    expect(slugOf("# A [link](b)")).toBe("a-link");
  });

  it("drops emphasis, code and strikethrough marks while keeping their content", () => {
    expect(slugOf("## The `foo` API")).toBe("the-foo-api");
    expect(slugOf("### Some **bold** heading")).toBe("some-bold-heading");
  });

  it("drops strikethrough marks and raw HTML tags", () => {
    expect(slugOf("#### With ~~strike~~ and <em>html</em>")).toBe("with-strike-and-html");
  });

  it("keeps a URL that IS the content, and drops one that is a destination", () => {
    // `URL` is markup only under a Link/Image. GFM emits the same node name for
    // an autolink's inner text and for a bare URL literal, where those bytes are
    // what the reader sees — and what GitHub slugs. Dropping `URL` by name made
    // a heading that is nothing but a URL produce the empty slug, i.e. no anchor
    // at all; these three pin the destination gate that fixed it.
    expect(slugOf("# See https://example.com bare")).toBe("see-httpsexamplecom-bare");
    expect(slugOf("# See <https://example.com>")).toBe("see-httpsexamplecom");
    expect(slugOf("# https://example.com/docs")).toBe("httpsexamplecomdocs");
    // …while a real destination still never reaches the slug.
    expect(slugOf("# A [link](https://example.com)")).toBe("a-link");
  });

  it("keeps a URL that is the LINK TEXT while still dropping the destination", () => {
    // GFM autolinks inside link text and image alt text, so those URL nodes
    // share the destination's parent and only the preceding mark tells them
    // apart. Gating on the parent alone erased both and left no anchor at all.
    expect(slugOf("# [https://example.com](dest)")).toBe("httpsexamplecom");
    expect(slugOf("# ![see https://alt.example](u.png)")).toBe("see-httpsaltexample");
  });

  it("looks a destination up once per link, however many URLs the heading has", () => {
    // Each lookup scans the node's children, so one per URL would be quadratic.
    const urls = Array.from({ length: 50 }, (_, i) => `https://x.test/${i}`).join(" ");
    vi.mocked(linkDestination).mockClear();
    expect(slugOf(`# [![alt](img) ${urls}](dest) ${urls}`)).toMatch(
      /^alt-httpsxtest0-.*httpsxtest49$/
    );
    expect(linkDestination).toHaveBeenCalledTimes(2);
  });

  it("stays fast on a long chain of undefined references", () => {
    // One parse per pair would be 5,000 parses of this heading.
    const parse = vi.spyOn(gfmParser, "parse");
    expect(slugOf(`# ${"[a]".repeat(10_000)}`)).toBe("a".repeat(10_000));
    expect(parse.mock.calls.length).toBeLessThan(5);
    parse.mockRestore();
  });

  it("bounds the parses when each one exposes just one more undefined reference", () => {
    // Every pair broken flips which backticks close the code spans after it.
    const parse = vi.spyOn(gfmParser, "parse");
    expect(slugOf(`# ${"[a][`] ` ".repeat(200)}`)).toMatch(/^a/);
    expect(parse.mock.calls.length).toBeLessThan(10);
    parse.mockRestore();
  });

  it("drops a link title — a tooltip is never rendered text", () => {
    expect(slugOf('# A [link](b "Title")')).toBe("a-link");
  });

  it("drops a processing instruction alongside the other raw-HTML forms", () => {
    expect(slugOf("# A <?php x ?> B")).toBe("a-b");
  });

  it("decodes named entities the way CommonMark does, unlike the HTML parser", () => {
    // CommonMark needs the whole name; HTML also reads `&not` out of `&notit;`.
    expect(slugOf("# A&notit;B")).toBe("anotitb");
    // The one name whose character is itself a `;`.
    expect(slugOf("# A&semi;B")).toBe("ab");
    // The HTML parser drops whitespace that comes before any content.
    expect(decodeNamedEntity("&Tab;")).toBe("\t");
  });

  it("keeps named entities inside inline code literal", () => {
    expect(slugOf("# The `&eacute;` code")).toBe("the-eacute-code");
  });

  it("drops the label of a defined image reference too", () => {
    expect(slugOf("# ![img][ref] caption\n\n[ref]: u.png")).toBe("img-caption");
  });

  it("does not take a definition from leading frontmatter", () => {
    expect(slugOf("---\n\n[ref]: x\n\n---\n\n# [a][ref]")).toBe("aref");
  });

  it("decodes numeric references before slugging", () => {
    expect(slugOf("# Caf&#233;")).toBe("café");
    expect(slugOf("# Caf&#xE9;")).toBe("café");
    expect(slugOf("# A&#32;B")).toBe("a-b");
    expect(slugOf("# A &#38; B")).toBe("a-b");
    // WORD JOINER (what paste emits between flanking-sensitive runs) is not a
    // letter, so it vanishes from the slug instead of leaking `8288`.
    expect(slugOf("# A&#8288;B")).toBe("ab");
    expect(slugOf("# **a**&#8288;b")).toBe("ab");
  });

  it("keeps numeric references inside inline code literal", () => {
    expect(slugOf("# The `&#8288;` code")).toBe("the-8288-code");
  });

  it("drops an HTML comment, matching GitHub rather than Quoll's rendering", () => {
    // The exclusion set follows GitHub over "what Quoll hides": nothing conceals
    // a comment in the editor, but GitHub's anchor omits it.
    expect(slugOf("# A <!-- hidden --> C")).toBe("a-c");
  });

  it("keeps an image's alt text and drops its destination", () => {
    expect(slugOf("##### ![img](u.png) caption")).toBe("img-caption");
  });

  it("yields nothing for a heading that is only marks", () => {
    // `# #` is two HeaderMarks around a space — no content, so no anchor, and
    // buildSlugIndex skips it.
    expect(slugOf("# #")).toBe("");
  });

  it("stays total when the span is not inside the document", () => {
    // Same hazard as link-resolve.ts's index guard: a stale tree over a
    // shortened document. Slicing would throw; this returns "".
    const state = stateOf("# Alpha");
    const tree = fullTree(state);
    const labels = referenceLabels(state, tree);
    const span = (from: number, to: number) => ({ kind: "atx", level: 1, from, to }) as const;
    expect(headingSlugSource(state, tree, span(0, state.doc.length + 50), labels)).toBe("");
    expect(headingSlugSource(state, tree, span(-1, 3), labels)).toBe("");
    expect(headingSlugSource(state, tree, span(5, 2), labels)).toBe("");
  });
});
