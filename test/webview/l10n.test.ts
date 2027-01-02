import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { CM_PHRASES } from "../../src/webview/cm/phrases.js";
import { createTranslate } from "../../src/webview/l10n.js";

describe("createTranslate", () => {
  it("shows the translation, and the English for a text without one", () => {
    const t = createTranslate(JSON.stringify({ Find: "検索" }));
    expect(t("Find")).toBe("検索");
    expect(t("Replace")).toBe("Replace");
    expect(t("constructor")).toBe("constructor");
  });

  it("shows the English without a table", () => {
    expect(createTranslate(undefined)("Show {0} more lines", 3)).toBe("Show 3 more lines");
  });

  it("puts the arguments where the translation wants them", () => {
    const t = createTranslate(JSON.stringify({ "{0} of {1}": "{1} 件中 {0} 件目" }));
    expect(t("{0} of {1}", "?", 12)).toBe("12 件中 ? 件目");
  });

  it("never reads an argument as a pattern", () => {
    const t = createTranslate(JSON.stringify({ "Task: {0}{1}": "タスク: {0}{1}" }));
    expect(t("Task: {0}{1}", "$& {1} $1", "x")).toBe("タスク: $& {1} $1x");
  });

  it.each(["{", "null", '{"Find":["検索"],"Replace":"置換"}', '{"Find":1}'])(
    "falls back to English for a broken table: %s",
    (json) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const t = createTranslate(json);
      expect([t("Find"), t("Replace")]).toEqual(["Find", "Replace"]);
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    }
  );
});

// A phrase that CodeMirror renames would quietly go back to English.
it("lists only phrases that CodeMirror still looks up", () => {
  const source = ["autocomplete", "commands", "language", "search", "view"]
    .map((name) => `../../node_modules/@codemirror/${name}/dist/index.js`)
    .map((path) => readFileSync(new URL(path, import.meta.url), "utf8"))
    .join("\n");
  const lookups = [...source.matchAll(/phrase\(([^)]*)/g)].map(([, args]) => args).join("\n");
  const gone = Object.keys(CM_PHRASES).filter((phrase) => !lookups.includes(`"${phrase}"`));
  expect(gone).toEqual([]);
});
