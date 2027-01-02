import { readFileSync } from "node:fs";
import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import ja from "../../l10n/bundle.l10n.ja.json";
import { CM_PHRASES } from "../../src/webview/cm/phrases.js";
import { createL10n } from "../../src/webview/l10n.js";

describe("createL10n", () => {
  it("shows the translation, and the English for a text without one", () => {
    const { t } = createL10n(JSON.stringify({ Find: "検索" }));
    expect(t("Find")).toBe("検索");
    expect(t("Replace")).toBe("Replace");
    expect(t("constructor")).toBe("constructor");
  });

  it("shows the English without a table", () => {
    expect(createL10n(undefined).t("Show {0} more lines", 3)).toBe("Show 3 more lines");
  });

  it("puts the arguments where the translation wants them", () => {
    const { t } = createL10n(JSON.stringify({ "{0} of {1}": "{1} 件中 {0} 件目" }));
    expect(t("{0} of {1}", "?", 12)).toBe("12 件中 ? 件目");
  });

  it("never reads an argument as a pattern", () => {
    const { t } = createL10n(JSON.stringify({ "Task: {0}{1}": "タスク: {0}{1}" }));
    expect(t("Task: {0}{1}", "$& {1} $1", "x")).toBe("タスク: $& {1} $1x");
  });

  it.each([
    "{",
    "null",
    "false",
    "1",
    '"x"',
    "[]",
    '["a"]',
    '{"Find":["検索"],"Replace":"置換"}',
    '{"Find":1}',
  ])("falls back to English for a broken table: %s", (json) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { t, translated } = createL10n(json);
    expect(translated).toBe(false);
    expect([t("Find"), t("Replace")]).toEqual(["Find", "Replace"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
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

it("keeps the number in CodeMirror's Japanese announcements", () => {
  const state = EditorState.create({ extensions: EditorState.phrases.of(ja) });
  expect(state.phrase("replaced match on line $", 42)).toBe("42 行目の一致項目を置換しました");
  expect(state.phrase("replaced $ matches", 42)).toBe("42 件の一致項目を置換しました");
});
