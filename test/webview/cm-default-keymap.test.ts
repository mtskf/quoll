// Pins quollDefaultKeymap (src/webview/cm/default-keymap.ts): on macOS no chord
// reaches toggleBlockComment, so Shift-Ctrl-A stays select-to-line-start and
// Shift-Option-A stays free for keyboard layouts that type a character with it.
//
// The chord is resolved with CodeMirror's own rule (`binding[platform] ||
// binding.key`, @codemirror/view buildKeymap). Driving a real keydown is not an
// option: the platform is fixed when @codemirror/view loads, and happy-dom's
// platform detection is not deterministic (memory: keymap runScopeHandlers
// test is platform-flaky).
import { defaultKeymap, selectLineStart, toggleBlockComment } from "@codemirror/commands";
import type { KeyBinding } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { quollDefaultKeymap } from "../../src/webview/cm/default-keymap.js";

type Platform = "mac" | "win" | "linux";

function chordsFor(bindings: readonly KeyBinding[], platform: Platform, run: KeyBinding["run"]) {
  return bindings.filter((b) => b.run === run).map((b) => b[platform] || b.key);
}

describe("quollDefaultKeymap", () => {
  it("binds no macOS chord to toggleBlockComment", () => {
    expect(chordsFor(quollDefaultKeymap, "mac", toggleBlockComment)).toEqual([undefined]);
  });

  it("keeps Shift-Alt-A (upstream `Alt-A`) for toggleBlockComment on Windows and Linux", () => {
    expect(chordsFor(quollDefaultKeymap, "win", toggleBlockComment)).toEqual(["Alt-A"]);
    expect(chordsFor(quollDefaultKeymap, "linux", toggleBlockComment)).toEqual(["Alt-A"]);
  });

  it("leaves every other upstream binding untouched", () => {
    const others = (bindings: readonly KeyBinding[]) =>
      bindings.filter((b) => b.run !== toggleBlockComment);
    expect(others(quollDefaultKeymap)).toEqual(others(defaultKeymap));
    // The binding the upstream macOS chord shadowed is still there to win.
    expect(quollDefaultKeymap.some((b) => b.mac === "Ctrl-a" && b.shift === selectLineStart)).toBe(
      true
    );
  });
});
