// Pins quollDefaultKeymap (src/webview/cm/default-keymap.ts) as data: the
// per-platform chord for toggleBlockComment, resolved with CodeMirror's own
// rule (`binding[platform] || binding.key`, @codemirror/view buildKeymap), and
// every other upstream binding left as is.
//
// The macOS keystrokes themselves (Shift-Ctrl-A selects to line start,
// Cmd-Option-/ toggles a block comment) are driven through the production
// bundle in test/webview-browser/macos-block-comment-chord.browser.test.ts.
// happy-dom cannot pick the platform: CodeMirror reads it once at import.
import { defaultKeymap, toggleBlockComment } from "@codemirror/commands";
import type { KeyBinding } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { quollDefaultKeymap } from "../../src/webview/cm/default-keymap.js";

type Platform = "mac" | "win" | "linux";

function chordsFor(bindings: readonly KeyBinding[], platform: Platform, run: KeyBinding["run"]) {
  return bindings.filter((b) => b.run === run).map((b) => b[platform] || b.key);
}

describe("quollDefaultKeymap", () => {
  it("binds toggleBlockComment to Cmd-Option-/ on macOS", () => {
    expect(chordsFor(quollDefaultKeymap, "mac", toggleBlockComment)).toEqual(["Cmd-Alt-/"]);
  });

  it("keeps Shift-Alt-A (upstream `Alt-A`) for toggleBlockComment on Windows and Linux", () => {
    expect(chordsFor(quollDefaultKeymap, "win", toggleBlockComment)).toEqual(["Alt-A"]);
    expect(chordsFor(quollDefaultKeymap, "linux", toggleBlockComment)).toEqual(["Alt-A"]);
  });

  it("leaves every other upstream binding untouched", () => {
    const others = (bindings: readonly KeyBinding[]) =>
      bindings.filter((b) => b.run !== toggleBlockComment);
    expect(others(quollDefaultKeymap)).toEqual(others(defaultKeymap));
  });
});
