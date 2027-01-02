// The extension host's texts and their Japanese translation. A missing or misspelt
// key breaks nothing visible: VS Code quietly shows the English text.
//
// Not seen here: a text of one word, and a text put together from single words.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../..");
const HOST_SRC = join(ROOT, "src/extension");

const ja = JSON.parse(readFileSync(join(ROOT, "l10n/bundle.l10n.ja.json"), "utf8")) as Record<
  string,
  string
>;

/** English that is not for the user, or that stays English: file, text, reason. */
const ALLOWED: [file: string, text: RegExp, reason: string][] = [
  [
    "webview-html.ts",
    /^(default|style|script|img|font|connect)-src |^(base-uri|form-action) /,
    "CSP",
  ],
  ["webview-html.ts", /^ data-/, "HTML attributes"],
  ["webview-html.ts", /^<!DOCTYPE html>/, "the page itself; its title is the product name"],
  ["session/host-session-core.ts", /^ ?(and the )?pending stash /, "part of a log line"],
  ["session/host-session-core.ts", /^The bytes land; the residual/, "part of a log line"],
  ["document-write/execute-write.ts", /^read(Canonical|Version): /, "error detail for the log"],
  [
    "document-write/execute-write.ts",
    /^unknown error$/,
    "stands in for an error text, which is never translated",
  ],
  ["session/effect-executor.ts", /^unknown error$/, "as above"],
  ["surface/revert-rescue-wiring.ts", /^unknown error$/, "as above"],
];

interface HostTexts {
  /** First arguments of `l10n.t`. */
  keys: string[];
  /** Calls of `l10n.t` whose first argument is not a string literal. */
  computedKeys: string[];
  /** English in any other place, `{}` for a value in a template. */
  bare: string[];
}

const words = /[A-Za-z]{2,}[:,.]? | [A-Za-z]{2,}/;

function readTexts(source: string): HostTexts {
  const texts: HostTexts = { keys: [], computedKeys: [], bare: [] };
  const bare = (text: string): void => {
    // `[quoll]` starts every log line.
    if (words.test(text) && !text.startsWith("[quoll]")) {
      texts.bare.push(text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (callee.startsWith("console.")) {
        return;
      }
      if (/(^|\.)l10n\.t$/.test(callee)) {
        const [key, ...args] = node.arguments;
        if (key !== undefined && ts.isStringLiteral(key)) {
          texts.keys.push(key.text);
        } else {
          texts.computedKeys.push(node.getText());
        }
        args.forEach(visit);
        return;
      }
    }
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText())) {
      return;
    }
    if (ts.isStringLiteralLike(node)) {
      bare(node.text);
    } else if (ts.isTemplateExpression(node)) {
      bare(node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join(""));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true));
  return texts;
}

const files = readdirSync(HOST_SRC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
  .map((entry) => join(entry.parentPath, entry.name))
  .map((path) => ({
    file: relative(HOST_SRC, path).split(sep).join("/"),
    ...readTexts(readFileSync(path, "utf8")),
  }));

const placeholders = (text: string): string[] => [...new Set(text.match(/\{\d+\}/g))].sort();

describe("build: the extension host's texts", () => {
  it("has a literal key in every l10n.t call", () => {
    expect(files.flatMap((f) => f.computedKeys)).toEqual([]);
  });

  it("has a Japanese text for every key, and no other", () => {
    const used = new Set(files.flatMap((f) => f.keys));
    expect(used.size).toBeGreaterThan(0);
    expect(Object.keys(ja).sort()).toEqual([...used].sort());
  });

  it("keeps the placeholders in Japanese", () => {
    const different = Object.entries(ja).filter(
      ([english, japanese]) => placeholders(english).join() !== placeholders(japanese).join()
    );
    expect(different).toEqual([]);
  });

  it("leaves no English outside l10n.t", () => {
    const left = files.flatMap(({ file, bare }) =>
      bare
        .filter((text) => !ALLOWED.some(([f, pattern]) => f === file && pattern.test(text)))
        .map((text) => `${file}: ${text}`)
    );
    expect(left).toEqual([]);
  });

  it("has no allowed text that is gone", () => {
    const gone = ALLOWED.filter(
      ([f, pattern]) =>
        !files.some(({ file, bare }) => f === file && bare.some((t) => pattern.test(t)))
    );
    expect(gone).toEqual([]);
  });
});

describe("readTexts", () => {
  it.each([
    ["a string", 'notify("info", "Open a file")', "Open a file"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source code under test
    ["a template", "notify(`Could not open ${name}.`)", "Could not open {}."],
    ["an argument of l10n.t", 'l10n.t("Reason: {0}", "it broke here")', "it broke here"],
    ["a renamed t", 'const { t } = l10n; t("Open a file")', "Open a file"],
  ])("sees English in %s", (_name, source, text) => {
    expect(readTexts(source).bare).toEqual([text]);
  });

  it.each(['console.warn("could not open")', 'throw new Error("must not happen")'])(
    "skips %s",
    (source) => {
      expect(readTexts(source).bare).toEqual([]);
    }
  );

  it("does not take a computed key", () => {
    expect(readTexts("l10n.t(message)")).toMatchObject({
      keys: [],
      computedKeys: ["l10n.t(message)"],
    });
  });
});
