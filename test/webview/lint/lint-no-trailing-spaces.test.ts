import { describe, expect, it } from "vitest";
import { lintMarkdown } from "../../../src/webview/cm/lint/engine.js";

const trailingDiags = (doc: string) =>
  lintMarkdown(doc).filter((d) => d.code === "no-trailing-spaces");

describe("lint rule: no-trailing-spaces", () => {
  it("flags a single trailing space after content", () => {
    const doc = "foo \nbar\n"; // "foo " has one trailing space
    const diags = trailingDiags(doc);
    expect(diags).toHaveLength(1);
    const d = diags[0]!;
    expect(d.severity).toBe("warning");
    expect(d.from).toBe(3); // just after "foo"
    expect(d.to).toBe(4); // end of "foo " content, before the "\n"
    expect(doc.slice(d.from, d.to)).toBe(" ");
  });

  it("flags three or more trailing spaces", () => {
    expect(trailingDiags("foo   \n")).toHaveLength(1);
  });

  it("counts the spaces, one in the singular", () => {
    expect(trailingDiags("foo \nbar   \n").map((d) => d.message)).toEqual([
      "Trailing whitespace (1 space); remove it.",
      "Trailing whitespace (3 spaces); remove it.",
    ]);
  });

  it("does NOT flag exactly two trailing spaces on a terminated line (hard break)", () => {
    expect(trailingDiags("foo  \nbar\n")).toHaveLength(0);
  });

  // Hard-break policy (decided 2026-06-27): only the canonical exactly-two form
  // is exempt. A 3+-space run is a CommonMark-valid but non-idiomatic break that
  // we deliberately treat as ACCIDENTAL — flagged even on a terminated line that
  // has somewhere to break to. Pins option (a) over (b) "exempt all >=2-space
  // breaks". See SPEC.md / LEARNING.md.
  it("DOES flag three trailing spaces on a terminated line (non-idiomatic hard break treated as accidental)", () => {
    const diags = trailingDiags("foo   \nbar\n");
    expect(diags).toHaveLength(1);
    expect(diags[0]!.from).toBe(3);
    expect(diags[0]!.to).toBe(6); // covers all three spaces, before the "\n"
    // Policy (a) full-removal, NOT trim-to-two: the fix deletes the whole run
    // (insert ""), even on a terminated line that has somewhere to break to.
    expect(diags[0]!.fix).toEqual({ from: 3, to: 6, insert: "" });
  });

  it("DOES flag two trailing spaces at EOF (no terminator -> not a hard break)", () => {
    const diags = trailingDiags("foo  "); // two spaces, no final newline
    expect(diags).toHaveLength(1);
    expect(diags[0]!.from).toBe(3);
    expect(diags[0]!.to).toBe(5);
  });

  it("flags a trailing tab", () => {
    expect(trailingDiags("foo\t\n")).toHaveLength(1);
  });

  it("does NOT flag whitespace-only (blank) lines", () => {
    expect(trailingDiags("foo\n   \nbar\n")).toHaveLength(0);
  });

  it("does NOT flag a clean line", () => {
    expect(trailingDiags("foo\nbar\n")).toHaveLength(0);
  });

  it("flags a trailing space before a CRLF line ending", () => {
    const diags = trailingDiags("foo \r\nbar\r\n");
    expect(diags).toHaveLength(1);
    expect(diags[0]!.from).toBe(3);
    expect(diags[0]!.to).toBe(4); // covers the space, before the "\r"
  });

  it("flags a trailing space before a lone-CR line ending", () => {
    const diags = trailingDiags("foo \rbar\r");
    expect(diags).toHaveLength(1);
    expect(diags[0]!.from).toBe(3);
    expect(diags[0]!.to).toBe(4);
  });

  it("skips a long run of spaces inside a line, in linear time", () => {
    const doc = `a${" ".repeat(200_000)}b`;
    const from = performance.now();
    expect(trailingDiags(doc)).toEqual([]);
    // Far over the linear time, so that a loaded machine does not fail it.
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

// Whitespace that Format Document never touches is content, not a lint finding:
// flagging it would offer a fix that rewrites code or turns a literal `\` into a
// hard break. Each case pins "no diagnostic" — and so no fix, which rides on it.
describe("lint rule: no-trailing-spaces — bytes Format Document leaves alone", () => {
  const exempt: ReadonlyArray<readonly [string, string]> = [
    ["frontmatter", "---\ntitle: x   \n---\nbody\n"],
    ["fenced code block body", "```\ncode   \n```\n"],
    ["fenced code block closing fence", "```\ncode\n```   \n"],
    ["fenced code block inside a blockquote", "> ```\n> code   \n> ```\n"],
    ["indented code block", "para\n\n    code   \n"],
    ["HTML block", "<div>\nhtml   \n</div>\n"],
    ["comment block", "<!--\ncomment   \n-->\n"],
    ["processing instruction block", "<?php\nx   \n?>\n"],
    ["multi-line inline code", "a `code   \nmore` b\n"],
    ["multi-line raw HTML tag", 'a <span title="x   \ny">b</span>\n'],
    ["multi-line inline comment", "a <!-- c   \nd --> b\n"],
    ["multi-line inline processing instruction", "a <?x   \ny?> b\n"],
    ["multi-line link title", '[a](/u "t   \nu")\n'],
    ["one backslash before the space", "foo\\ \nbar\n"],
    ["three backslashes before the space", "foo\\\\\\ \nbar\n"],
    ["odd backslashes before the space at EOF", "foo\\ "],
  ];
  for (const [name, doc] of exempt) {
    it(`does NOT flag trailing whitespace in a ${name}`, () => {
      expect(trailingDiags(doc)).toEqual([]);
    });
  }

  it("flags trailing whitespace on a multi-line literal's closing line, outside the span", () => {
    const doc = "a `code\nmore` b   \nc\n";
    const from = doc.indexOf("b   ") + 1;
    const diags = trailingDiags(doc);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({ from, to: from + 3, fix: { from, to: from + 3, insert: "" } });
  });

  for (const [eolName, eol] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const) {
    it(`with ${eolName} line endings, does not treat a body opening with --- as a second frontmatter`, () => {
      const doc = ["---", "t: 1", "---", "---", "Intro   ", "", "text", "", "---", ""].join(eol);
      const from = doc.indexOf("Intro   ") + 5;
      expect(trailingDiags(doc)).toMatchObject([{ from, to: from + 3 }]);
    });
  }

  it("flags a space after an even number of backslashes (the last one is escaped)", () => {
    const doc = "foo\\\\ \nbar\n";
    expect(trailingDiags(doc)).toMatchObject([{ from: 5, to: 6 }]);
  });

  it("still flags trailing whitespace on a table row", () => {
    const doc = "| a | b |   \n| - | - |\n| c | d |\n";
    expect(trailingDiags(doc)).toMatchObject([{ from: 9, to: 12 }]);
  });

  for (const [eolName, eol] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["lone CR", "\r"],
  ] as const) {
    it(`with ${eolName} line endings, skips a multi-line literal but flags the line after it at the right offset`, () => {
      const doc = `a \`code   ${eol}more\` b ${eol}c${eol}`;
      const from = doc.indexOf("` b ") + 3;
      const diags = trailingDiags(doc);
      expect(diags).toEqual([
        expect.objectContaining({ from, to: from + 1, fix: { from, to: from + 1, insert: "" } }),
      ]);
    });

    it(`with ${eolName} line endings, maps a literal after earlier line breaks back to raw offsets`, () => {
      // Eight CRLFs before a short span shift it past its own whitespace if the
      // CRLF -> LF offsets are not mapped back.
      const doc = `x ${eol}${`p${eol}`.repeat(8)}\`a ${eol}b\`${eol}`;
      expect(trailingDiags(doc)).toMatchObject([{ from: 1, to: 2 }]);
    });
  }
});

describe("lint rule: no-trailing-spaces — fix descriptor", () => {
  it("carries a delete-the-whitespace fix matching the diagnostic range", () => {
    const doc = "foo \nbar\n";
    const d = trailingDiags(doc)[0]!;
    expect(d.fix).toEqual({ from: d.from, to: d.to, insert: "" });
    // Byte-diff: applying the fix yields the trimmed bytes.
    const fixed = doc.slice(0, d.fix!.from) + d.fix!.insert + doc.slice(d.fix!.to);
    expect(fixed).toBe("foo\nbar\n");
  });

  it("fixes multiple trailing spaces (whole run deleted)", () => {
    const doc = "foo   \n";
    const d = trailingDiags(doc)[0]!;
    expect(d.fix).toEqual({ from: 3, to: 6, insert: "" });
    expect(doc.slice(0, d.fix!.from) + d.fix!.insert + doc.slice(d.fix!.to)).toBe("foo\n");
  });

  it("fixes a trailing tab", () => {
    const doc = "foo\t\n";
    const d = trailingDiags(doc)[0]!;
    expect(d.fix).toEqual({ from: 3, to: 4, insert: "" });
    expect(doc.slice(0, d.fix!.from) + d.fix!.insert + doc.slice(d.fix!.to)).toBe("foo\n");
  });

  it("fixes two trailing spaces at EOF (no terminator)", () => {
    const doc = "foo  ";
    const d = trailingDiags(doc)[0]!;
    expect(d.fix).toEqual({ from: 3, to: 5, insert: "" });
    expect(doc.slice(0, d.fix!.from) + d.fix!.insert + doc.slice(d.fix!.to)).toBe("foo");
  });
});

describe("lint rule: heading-increment — no fix", () => {
  it("does not populate a fix descriptor", () => {
    const diags = lintMarkdown("# Title\n\n### Skip\n").filter(
      (d) => d.code === "heading-increment"
    );
    expect(diags.length).toBeGreaterThan(0);
    expect(diags.every((d) => d.fix === undefined)).toBe(true);
  });
});
