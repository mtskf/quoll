// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { findHeadingBySlug, headingSlugs } from "../../src/webview/cm/link-resolve.js";
import { lintMarkdown } from "../../src/webview/cm/lint/engine.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { extractOutline } from "../../src/webview/cm/outline/build-outline.js";
import { fullTree } from "./helpers/full-tree.js";
import { HEADING_CORPUS } from "./helpers/heading-corpus.js";

function parse(doc: string) {
  const state = EditorState.create({ doc, extensions: [quollMarkdownLanguage()] });
  return { state, tree: fullTree(state) };
}

/** What duplicate-heading-text compares: the text it reports for a repeat. */
function lintInputOf(doc: string): string | null {
  const [diagnostic] = lintMarkdown(`${doc}\n\n${doc}\n`).filter(
    (d) => d.code === "duplicate-heading-text"
  );
  return diagnostic?.message.match(/^Duplicate heading text "(.*)";/s)?.[1] ?? null;
}

describe("heading corpus: what each consumer reads", () => {
  it.each(HEADING_CORPUS)("$name", ({ doc, display, slug, lintInput }) => {
    const { state, tree } = parse(doc);
    expect({
      display: extractOutline(state, tree).map((h) => h.text),
      slugs: headingSlugs(state, tree),
      lintInput: lintInputOf(doc),
    }).toEqual({
      display: display === null ? [] : [display],
      slugs: slug === null ? [] : [slug],
      lintInput,
    });
  });
});

describe("Setext headings per consumer", () => {
  it("numbers duplicate slugs across ATX and Setext, and jumps to the first text line", () => {
    const doc = "# Alpha\n\nAlpha\n===\n\n> Two\n> lines\n> ---\n";
    const { state, tree } = parse(doc);
    expect(headingSlugs(state, tree)).toEqual(["alpha", "alpha-1", "two-lines"]);
    expect(findHeadingBySlug(state, tree, "alpha-1")).toBe(doc.indexOf("Alpha\n==="));
    expect(findHeadingBySlug(state, tree, "two-lines")).toBe(doc.indexOf("> Two"));
  });

  it("nests Setext rows in the outline by their level", () => {
    const { state, tree } = parse("Top\n===\n\nSub\n---\n\n### Deep\n");
    expect(
      extractOutline(state, tree).map(({ level, depth, text, line }) => ({
        level,
        depth,
        text,
        line,
      }))
    ).toEqual([
      { level: 1, depth: 0, text: "Top", line: 1 },
      { level: 2, depth: 1, text: "Sub", line: 4 },
      { level: 3, depth: 2, text: "Deep", line: 7 },
    ]);
  });

  it("ignores frontmatter, whose last key and closing fence parse as a Setext heading", () => {
    const doc = "---\n# comment\ntitle: x\n---\n\nBody\n===\n";
    const { state, tree } = parse(doc);
    expect(extractOutline(state, tree).map((h) => h.text)).toEqual(["Body"]);
    expect(headingSlugs(state, tree)).toEqual(["body"]);
  });

  it("leaves Setext headings out of heading-increment", () => {
    const increments = (doc: string) =>
      lintMarkdown(doc).filter((d) => d.code === "heading-increment");
    // Counting the Setext h1 would flag the h3; counting the h2 would clear the second.
    expect(increments("Top\n===\n\n### Deep\n")).toHaveLength(0);
    expect(increments("# Top\n\nSub\n---\n\n### Deep\n")).toHaveLength(1);
  });
});
