import { describe, expect, it } from "vitest";
import {
  parseCodeReference,
  parseInlineCodeReference,
} from "../../src/webview/cm/code-ref/parse-code-reference.js";

const inline = { requirePathSeparator: true } as const;

describe("parseCodeReference", () => {
  it("parses bare path, :line, :line:col (1-based)", () => {
    expect(parseCodeReference("src/foo.ts", inline)).toEqual({ path: "src/foo.ts" });
    expect(parseCodeReference("src/foo.ts:42", inline)).toEqual({ path: "src/foo.ts", line: 42 });
    expect(parseCodeReference("src/foo.ts:42:7", inline)).toEqual({
      path: "src/foo.ts",
      line: 42,
      col: 7,
    });
  });
  it("trims outer whitespace, rejects interior whitespace", () => {
    expect(parseCodeReference("  src/foo.ts:3  ", inline)).toEqual({ path: "src/foo.ts", line: 3 });
    expect(parseCodeReference("npm install foo", inline)).toBeNull();
  });
  it("rejects a no-separator token under the inline gate", () => {
    expect(parseCodeReference("useState", inline)).toBeNull();
    expect(parseCodeReference("object.property", inline)).toBeNull();
  });
  it("rejects scheme / absolute / backslash", () => {
    expect(parseCodeReference("http://x/y", { requirePathSeparator: false })).toBeNull();
    expect(parseCodeReference("/etc/passwd", inline)).toBeNull();
    expect(parseCodeReference("src\\foo.ts", inline)).toBeNull();
  });
  it("rejects out-of-range line numbers (parser/validator parity)", () => {
    expect(parseCodeReference("src/foo.ts:0", inline)).toBeNull();
    expect(parseCodeReference("src/foo.ts:99999999", inline)).toBeNull();
  });
  it("keeps non-numeric colons in the path", () => {
    expect(parseCodeReference("src/a:b/foo.ts", inline)).toEqual({ path: "src/a:b/foo.ts" });
  });
  it("documents the filename:number ambiguity (suffix wins — known v1 limitation)", () => {
    expect(parseCodeReference("src/a:2026", inline)).toEqual({ path: "src/a", line: 2026 });
  });
});

describe("parseInlineCodeReference", () => {
  it("accepts a path-shaped inline token", () => {
    expect(parseInlineCodeReference("src/foo.ts:42")).toEqual({ path: "src/foo.ts", line: 42 });
  });
  it("rejects a .md path (open-link's domain, not a dead affordance)", () => {
    expect(parseInlineCodeReference("docs/notes.md")).toBeNull();
  });
  it.each([
    "application/json",
    "and/or",
    "I/O",
    "n/a",
    "1/2",
    "TCP/IP",
    "</div>",
    "owner/repo",
    "v1.2/v1.3",
    "2026/12/03",
    "1/2/3",
    "</td></tr>",
    "<br/><br/>",
  ])("rejects slash-bearing prose that is not file-shaped: %s", (text) => {
    expect(parseInlineCodeReference(text)).toBeNull();
  });
  it.each([
    ["src/foo.ts", { path: "src/foo.ts" }],
    ["src/foo.ts:42", { path: "src/foo.ts", line: 42 }],
    ["src/foo.d.ts:3:9", { path: "src/foo.d.ts", line: 3, col: 9 }],
    ["a/b/Makefile", { path: "a/b/Makefile" }],
    ["config/.eslintrc", { path: "config/.eslintrc" }],
    ["docs/メモ/設計", { path: "docs/メモ/設計" }],
  ])("keeps a file-shaped reference: %s", (text, expected) => {
    expect(parseInlineCodeReference(text)).toEqual(expected);
  });
  it("accepts a three-word alternation (indistinguishable from a directory path)", () => {
    // Known trade-off: `yes/no/maybe` has the same shape as `src/lib/utils`.
    expect(parseInlineCodeReference("yes/no/maybe")).toEqual({ path: "yes/no/maybe" });
  });
  it("rejects a token carrying a control byte", () => {
    expect(parseInlineCodeReference("src/f\u0001oo.ts")).toBeNull();
  });
});
