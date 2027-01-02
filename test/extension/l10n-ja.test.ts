// The host in Japanese: a few texts from the code through the shipped bundle.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCaretPosition, formatDocumentStats } from "../../src/extension/status-bar-text.js";
import { rescueUnsavedDraft } from "../../src/extension/surface/unsaved-draft-rescue.js";
import { l10n } from "./vscode-stub.js";

beforeEach(() => {
  l10n.bundle = JSON.parse(
    readFileSync(new URL("../../l10n/bundle.l10n.ja.json", import.meta.url), "utf8")
  );
});

afterEach(() => {
  l10n.bundle = undefined;
});

describe("with a Japanese display language", () => {
  it("shows the status bar in Japanese", () => {
    expect(formatCaretPosition({ line: 28, character: 4 }, 147)).toBe("行 29、列 5 (147 個選択)");
    expect(formatDocumentStats("one two")).toBe("2 語 · 7 文字 · 読了 1 分");
  });

  it("translates the reason inside the notice, and leaves the error text alone", () => {
    const showWarning = vi.fn();
    rescueUnsavedDraft(
      { content: "x", reason: { kind: "saveFailed", detail: "EACCES {0}" } },
      "/ws/a.md",
      { openUntitled: async () => undefined, showWarning, showError: vi.fn() }
    );
    expect(showWarning).toHaveBeenCalledExactlyOnceWith(
      "Quoll は /ws/a.md への編集を保存できませんでした。保存されていない下書きを無題のドキュメントで開いています。理由: 直前の保存に失敗しました (EACCES {0})"
    );
  });
});
