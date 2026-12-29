// Structural guard: every notification of the extension host goes through
// `notify` (src/extension/surface/notify.ts).
//
// WHY: `notify` is what keeps a path or an error text from becoming a link in a
// notification. A direct `window.show*Message` call works and looks right, so
// nothing but this test would notice one that skips it.
//
// The walk reads names from the AST, so a comment may name the APIs. A name put
// together at run time is not seen.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const HOST_SRC = join(__dirname, "../../src/extension");
const API = /^show(Information|Warning|Error)Message$/;

/** How often the code of `text` names a notification API. */
function apiNames(text: string): number {
  let found = 0;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && API.test(node.text)) {
      found += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest));
  return found;
}

describe("build: notifications have one way out", () => {
  it("only notify.ts names a notification API", () => {
    const naming = readdirSync(HOST_SRC, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => apiNames(readFileSync(file, "utf8")) > 0)
      .map((file) => relative(HOST_SRC, file).split(sep).join("/"));
    expect(naming).toEqual(["surface/notify.ts"]);
  });

  it.each([
    ["a call", "window.showErrorMessage(text)"],
    ["a computed access", 'window["showWarningMessage"](text)'],
    ["a destructured API", "const { showInformationMessage: show } = window"],
  ])("sees %s", (_name, code) => {
    expect(apiNames(code)).toBe(1);
  });

  it("does not count a comment", () => {
    expect(apiNames("// window.showErrorMessage(text)")).toBe(0);
  });
});
