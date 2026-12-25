import { markdownLanguage } from "@codemirror/lang-markdown";
import { describe, expect, it, vi } from "vitest";
import {
  createIncrementalLinter,
  lintMarkdown,
  runRuleSafely,
} from "../../../src/webview/cm/lint/engine.js";
import { iterateLines } from "../../../src/webview/cm/lint/line-scan.js";
import { runSteps, UNITS_PER_STEP, walkTree } from "../../../src/webview/cm/lint/steps.js";
import type { LintContext, LintRule } from "../../../src/webview/cm/lint/types.js";

const PARSER = markdownLanguage.parser;

describe("walkTree", () => {
  const doc = [
    "# Head *em*",
    "",
    "```",
    "a",
    "```",
    "```",
    "adjacent",
    "```",
    "",
    "> - quoted `code` item",
    ">   > deeper",
    "",
    "| a | b |",
    "| - | - |",
    "| 1 | 2 |",
    "",
    "last [link](x) paragraph",
  ].join("\n");

  it.each([
    ["nothing skipped", new Set<string>()],
    ["blocks skipped", new Set(["FencedCode", "Table", "Blockquote"])],
    ["the root skipped", new Set(["Document"])],
  ])("visits what tree.iterate visits, in order: %s", (_label, skip) => {
    const tree = PARSER.parse(doc);
    const expected: string[] = [];
    tree.iterate({
      enter: (n) => {
        expected.push(`${n.name}:${n.from}-${n.to}`);
        return !skip.has(n.name);
      },
    });
    const actual: string[] = [];
    runSteps(
      walkTree(tree, (n) => {
        actual.push(`${n.name}:${n.from}-${n.to}`);
        return !skip.has(n.name);
      })
    );
    expect(actual).toEqual(expected);
  });
});

describe("iterateLines", () => {
  const line = (content: string, from: number, terminated = true) => ({
    content,
    from,
    terminated,
  });

  it.each([
    ["empty text", "", [line("", 0, false)]],
    ["no final newline", "a\nb", [line("a", 0), line("b", 2, false)]],
    ["LF", "a\n\nb\n", [line("a", 0), line("", 2), line("b", 3), line("", 5, false)]],
    ["CRLF", "a\r\n\r\nb", [line("a", 0), line("", 3), line("b", 5, false)]],
    ["lone CR", "a\r\rb", [line("a", 0), line("", 2), line("b", 3, false)]],
    [
      "mixed",
      "a\n\rb\r\nc\rd\n",
      [line("a", 0), line("", 2), line("b", 3), line("c", 6), line("d", 8), line("", 10, false)],
    ],
  ])("splits %s", (_label, text, expected) => {
    expect([...iterateLines(text)]).toEqual(expected);
  });
});

describe("a rule that throws after it has yielded", () => {
  it("loses its own findings only", () => {
    const ctx: LintContext = { text: "hello", tree: PARSER.parse("hello") };
    const good: LintRule = function* () {
      yield;
      return [{ from: 0, to: 5, severity: "info", code: "filler-words", message: "ok" }];
    };
    const bad: LintRule = function* () {
      yield;
      throw new Error("late");
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = [bad, good].flatMap((rule) => runSteps(runRuleSafely(rule, ctx)));
    expect(out.map((d) => d.message)).toEqual(["ok"]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("a run dropped part-way", () => {
  it("leaves the linter correct for the next text, wherever it stopped", () => {
    const first = `---\nk: 1\n---\n# A\n${"\ntext \n\n\n\n```\nx \n```\n".repeat(20)}`;
    const second = first.replace("# A", "# A\n\n### B\n\n# A");
    const third = second.replace("text ", "text   ").replace("k: 1", "k: 1\nk: 2");
    const total = [...createIncrementalLinter()(second)].length;
    expect(total).toBeGreaterThan(20);
    for (let stopAfter = 0; stopAfter <= total; stopAfter++) {
      const lint = createIncrementalLinter();
      runSteps(lint(first));
      const dropped = lint(second);
      for (let i = 0; i < stopAfter; i++) {
        dropped.next();
      }
      expect(runSteps(lint(third))).toEqual(lintMarkdown(third));
    }
  });
});

describe("a large frontmatter block", () => {
  // Three passes read every line: finding the closer, collecting the lines, and
  // classifying them. Each has to pause, or the whole block is one long step.
  it("is linted in steps, with the same findings", () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `k${i}: v`);
    const text = `---\n${keys.join("\n")}\nk5: again\nmalformed\n---\nbody \n`;
    const steps = [...createIncrementalLinter()(text)].length;
    expect(steps).toBeGreaterThanOrEqual(3 * Math.floor(keys.length / UNITS_PER_STEP));
    const at = (needle: string) => text.indexOf(needle);
    expect(lintMarkdown(text).map((d) => [d.code, d.from, d.to])).toEqual([
      ["frontmatter-duplicate-key", at("k5: again"), at("\nmalformed")],
      ["frontmatter-malformed-line", at("malformed"), at("malformed") + 9],
      ["no-trailing-spaces", at("body ") + 4, at("body ") + 5],
    ]);
  });
});
