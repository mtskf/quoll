// The full lint output for a fixed set of documents, recorded from the engine
// before it became pausable (PERF-05). The other suites compare the incremental
// and sliced paths with `lintMarkdown`; all of them share one implementation, so
// only a stored record can show that the implementation itself did not move.
//
// If a rule changes on purpose, update the record with `vitest -u` and review its
// diff as part of that change.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lintMarkdown } from "../../../src/webview/cm/lint/engine.js";
import type { LintDiagnostic, LintRuleCode } from "../../../src/webview/cm/lint/types.js";

const FIXTURES = new URL("../../markdown/fixtures/", import.meta.url);

const STRUCTURAL = [
  "# Title  ",
  "",
  "### Skipped level",
  "",
  "",
  "",
  "## Title",
  "# Title #",
  "one space ",
  "hard break  ",
  "three spaces   ",
  "tab\t",
  "literal backslash\\ ",
  "escaped backslash\\\\ ",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 |",
  "| 1 | 2 | 3 | ",
  "pipeless trailing row",
  "",
  "> ## Title",
  "> quoted ",
  ">",
  ">",
  "> | a | b |",
  "> | - | - |",
  "> | 1 |",
  "",
  "- item ",
  "  # Title",
  "",
  "",
  "  after the gap ",
  "#",
  "# #",
].join("\n");

const LITERAL = [
  "```js",
  "const x = 1; ",
  "",
  "",
  "const y = 2;",
  "```",
  "```",
  "adjacent fence ",
  "```",
  "",
  "    indented code ",
  "",
  "",
  "    more code ",
  "",
  "<div> ",
  "html ",
  "</div>",
  "",
  "<!-- comment ",
  "still comment -->",
  "",
  "<?php ",
  "echo 1; ?>",
  "",
  "text `code ",
  "span` end ",
  "",
  'a [link](https://example.com "title ',
  'more") end ',
  "",
  "a <b ",
  "class='x'> tag ",
].join("\n");

const PROSE = [
  "This is really quite good. It was written by the team, and mistakes were quickly made.",
  "",
  "- Just an item that is clearly held.",
  "",
  "> A `very` quoted [really](https://just-very.example/was/made) paragraph is actually read.",
  "",
  `${"word ".repeat(35).trim()}. Short one.`,
  "",
  `${"tail ".repeat(31).trim()}`,
].join("\n");

const FRONTMATTER = [
  "---",
  "title: One ",
  "# comment",
  "title: Two",
  "not a mapping",
  "- item",
  "og:title: x",
  "",
  "",
  "---",
  "",
].join("\n");

const INLINE: Record<string, string> = {
  empty: "",
  "newline only": "\n",
  "one trailing blank": "text\n\n",
  "blank run at EOF": "text\n\n\n\n",
  "whitespace-only last line": "text\n\n  ",
  "two spaces at EOF": "text  ",
  structural: STRUCTURAL,
  "structural with a final newline": `${STRUCTURAL}\n`,
  literal: LITERAL,
  prose: PROSE,
  "closed frontmatter": `${FRONTMATTER}${STRUCTURAL}\n`,
  "frontmatter only": FRONTMATTER.trimEnd(),
  "unclosed leading fence": `---\ntitle: x \n\n\n${STRUCTURAL}\n`,
  "body opening with a thematic break": `${FRONTMATTER}---\ntext \n\n\n---\nmore \n`,
};

function documents(): [name: string, text: string][] {
  const out: [string, string][] = readdirSync(FIXTURES)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => [name, readFileSync(new URL(name, FIXTURES), "utf8")]);
  for (const [name, text] of Object.entries(INLINE)) {
    out.push([name, text]);
    if (text.includes("\n")) {
      out.push([`${name} (CRLF)`, text.replaceAll("\n", "\r\n")]);
      out.push([`${name} (CR)`, text.replaceAll("\n", "\r")]);
    }
  }
  return out;
}

// Keyed by the union so a new rule id fails to compile until it is listed here.
const EVERY_CODE: Record<LintRuleCode, true> = {
  "heading-increment": true,
  "no-trailing-spaces": true,
  "no-multiple-blanks": true,
  "duplicate-heading-text": true,
  "table-column-count": true,
  "frontmatter-duplicate-key": true,
  "frontmatter-malformed-line": true,
  "passive-voice": true,
  "filler-words": true,
  "long-sentence": true,
};

describe("lint output record", () => {
  const results = documents().flatMap(([name, text]) =>
    [false, true].map((prose): [string, LintDiagnostic[]] => [
      `${name}${prose ? " + prose" : ""}`,
      lintMarkdown(text, { prose }),
    ])
  );

  it("matches the recorded diagnostics, field for field", async () => {
    // One diagnostic per line, so a changed finding is one changed line.
    const record = results
      .map(([name, found]) => [`## ${name}`, ...found.map((d) => JSON.stringify(d))].join("\n"))
      .join("\n\n");
    await expect(`${record}\n`).toMatchFileSnapshot("./lint-golden.txt");
  });

  it("covers every rule", () => {
    const seen = new Set(results.flatMap(([, found]) => found.map((d) => d.code)));
    expect([...seen].sort()).toEqual(Object.keys(EVERY_CODE).sort());
  });
});
