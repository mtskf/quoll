// The texts of the extension host (`l10n.t`) and of the webview (`t`), and their one
// Japanese table. A missing or misspelt key breaks nothing visible: the English shows.
//
// Not seen here. Host: a text of one word, and a text put together from single words.
// Webview: a text that starts in lower case, or of one word, unless it is set on the
// element right there (`SINKS`).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../..");

const ja = JSON.parse(readFileSync(join(ROOT, "l10n/bundle.l10n.ja.json"), "utf8")) as Record<
  string,
  string
>;

/** English that is not for the user, or that stays English: file (or folder), text, reason. */
type Allowed = [file: string, text: RegExp, reason: string][];

const HOST_ALLOWED: Allowed = [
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

const WEBVIEW_ALLOWED: Allowed = [
  ["cm/fenced-code/fenced-code-languages.ts", /^(?!Plain text)/, "names of languages"],
  ["cm/outline/settings-popover.ts", /^Aa$/, "a sample of the typeface"],
  ["cm/decorations/blockquote-collapse-widget.ts", /^quoll-[a-z-]+$/, "a CSS class"],
  ["cm/fenced-code/fenced-code-collapse-widget.ts", /^quoll-[a-z-]+$/, "a CSS class"],
];

interface Side {
  dir: string;
  /** The function that translates. */
  translate: RegExp;
  /** What counts as English text, wherever it stands. */
  english: RegExp;
  allowed: Allowed;
}

const HOST: Side = {
  dir: "src/extension",
  translate: /(^|\.)l10n\.t$/,
  english: /[A-Za-z]{2,}[:,.]? | [A-Za-z]{2,}/,
  allowed: HOST_ALLOWED,
};
/** Not every two words, as in the host: most of those are CSS here. */
const WEBVIEW: Side = {
  dir: "src/webview",
  translate: /^t$/,
  english: /^\W*[A-Z][a-z]*[:,]? [A-Za-z{(]/,
  allowed: WEBVIEW_ALLOWED,
};

/** Where a text reaches the user: a property, an attribute or an option of that name. */
const SINKS =
  /^(textContent|innerText|title|label|placeholder|alt|ariaLabel|ariaDescription|aria-(label|description|valuetext|roledescription|placeholder))$/;

interface Texts {
  /** First arguments of the translating function. */
  keys: string[];
  /** Its calls whose first argument is not a string literal. */
  computedKeys: string[];
  /** English in any other place, `{}` for a value in a template. */
  bare: string[];
}

/** The expression that `node` shows to the user, if it does. */
function shown(node: ts.Node): ts.Expression | undefined {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(node.left) &&
    SINKS.test(node.left.name.text)
  ) {
    return node.right;
  }
  if (ts.isPropertyAssignment(node) && "text" in node.name && SINKS.test(node.name.text)) {
    return node.initializer;
  }
  if (ts.isCallExpression(node) && /\.setAttribute$/.test(node.expression.getText())) {
    const [name, value] = node.arguments;
    return ts.isStringLiteral(name) && SINKS.test(name.text) ? value : undefined;
  }
  return undefined;
}

function readTexts(source: string, { translate, english }: Side): Texts {
  const texts: Texts = { keys: [], computedKeys: [], bare: [] };
  const constants = new Map<string, ts.Expression>();
  const visit = (node: ts.Node, pattern: RegExp): void => {
    const sink = shown(node);
    if (sink !== undefined) {
      visit(sink, /[A-Za-z]{2,}/);
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (callee.startsWith("console.")) {
        return;
      }
      if (translate.test(callee)) {
        const [key, ...args] = node.arguments;
        if (key !== undefined && ts.isStringLiteral(key)) {
          texts.keys.push(key.text);
        } else {
          texts.computedKeys.push(node.getText());
        }
        for (const arg of args) {
          visit(arg, pattern);
        }
        return;
      }
    }
    if (ts.isNewExpression(node) && /Error$/.test(node.expression.getText())) {
      return;
    }
    // The name of a property is not a text.
    if (ts.isPropertyAssignment(node)) {
      visit(node.initializer, pattern);
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      constants.set(node.name.getText(), node.initializer);
    }
    let text: string | undefined;
    if (ts.isStringLiteralLike(node)) {
      text = node.text;
    } else if (ts.isTemplateExpression(node)) {
      text = node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join("");
    } else if (ts.isIdentifier(node) && pattern !== english) {
      const value = constants.get(node.text);
      text = value !== undefined && ts.isStringLiteralLike(value) ? value.text : undefined;
    }
    // `[quoll]` starts every log line.
    if (text !== undefined && pattern.test(text) && !text.startsWith("[quoll]")) {
      texts.bare.push(text);
    }
    ts.forEachChild(node, (child) => visit(child, pattern));
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true), english);
  return texts;
}

const sides = [HOST, WEBVIEW].map((side) => {
  const src = join(ROOT, side.dir);
  const files = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?<!\.d)\.ts$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({
      file: relative(src, path).split(sep).join("/"),
      ...readTexts(readFileSync(path, "utf8"), side),
    }));
  return { dir: side.dir, allowed: side.allowed, files };
});

const placeholders = (text: string): string[] => [...new Set(text.match(/\{\d+\}/g))].sort();

describe("build: the translations", () => {
  it("has a Japanese text for every key, and no other", () => {
    const used = sides.map(({ files }) => files.flatMap((f) => f.keys));
    for (const keys of used) {
      expect(keys.length).toBeGreaterThan(0);
    }
    expect(Object.keys(ja).sort()).toEqual([...new Set(used.flat())].sort());
  });

  it("keeps the placeholders in Japanese", () => {
    const different = Object.entries(ja).filter(
      ([english, japanese]) => placeholders(english).join() !== placeholders(japanese).join()
    );
    expect(different).toEqual([]);
  });

  // The page knows a standing banner by its text (banners.ts).
  it("keeps the notices and banners of the webview apart in Japanese", () => {
    const keys = sides[1].files
      .filter(({ file }) => /^(shell|banners|editor|index)\.ts$/.test(file))
      .flatMap((f) => f.keys);
    expect(keys.length).toBeGreaterThan(0);
    const shared = keys.filter((key) => keys.some((k) => k !== key && ja[k] === ja[key]));
    expect(shared).toEqual([]);
  });
});

describe.each(sides)("build: the texts in $dir", ({ allowed, files }) => {
  const isAllowed = ([path, pattern]: Allowed[number], file: string, text: string) =>
    file.startsWith(path) && pattern.test(text);

  it("has a literal key in every call", () => {
    expect(files.flatMap((f) => f.computedKeys)).toEqual([]);
  });

  it("leaves no English untranslated", () => {
    const left = files.flatMap(({ file, bare }) =>
      bare
        .filter((text) => !allowed.some((entry) => isAllowed(entry, file, text)))
        .map((text) => `${file}: ${text}`)
    );
    expect(left).toEqual([]);
  });

  it("has no allowed text that is gone", () => {
    const gone = allowed.filter(
      (entry) => !files.some(({ file, bare }) => bare.some((text) => isAllowed(entry, file, text)))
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
  ])("sees English in %s of the host", (_name, source, text) => {
    expect(readTexts(source, HOST).bare).toEqual([text]);
  });

  it.each([
    ["a sentence", 'createButton("Match case")', "Match case"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source code under test
    ["a template", "announce(`Show ${n} more`)", "Show {} more"],
    ["a text set on an element", 'el.textContent = open ? "fold" : t("Unfold")', "fold"],
    ["an attribute", 'el.setAttribute("aria-label", "Close")', "Close"],
    ["a constant", 'const LABEL = "Copied"; el.title = LABEL', "Copied"],
    ["an option", 'const row = { label: "Serif" }', "Serif"],
  ])("sees English in %s of the webview", (_name, source, text) => {
    expect(readTexts(source, WEBVIEW).bare).toEqual([text]);
  });

  it.each([
    [HOST, 'console.warn("could not open")'],
    [HOST, 'throw new Error("must not happen")'],
    [WEBVIEW, 'el.setAttribute("role", "button")'],
    [WEBVIEW, 'const phrases = { "Go to line": t("Go to line") }'],
  ])("skips what is not shown", (side, source) => {
    expect(readTexts(source, side).bare).toEqual([]);
  });

  it.each([
    [HOST, "l10n.t(message)"],
    [WEBVIEW, "t(message)"],
  ])("does not take a computed key", (side, source) => {
    expect(readTexts(source, side)).toMatchObject({ keys: [], computedKeys: [source] });
  });
});
