import { defaultKeymap, toggleBlockComment } from "@codemirror/commands";
import type { KeyBinding } from "@codemirror/view";

/**
 * CodeMirror's `defaultKeymap`, with no macOS chord for `toggleBlockComment`.
 *
 * Upstream binds it to Shift-Alt-A, with a macOS override. Neither macOS
 * choice works in Quoll:
 *  - Shift-Option-A (before @codemirror/commands 6.11) types a character on
 *    some keyboard layouts.
 *  - Shift-Ctrl-A (6.11+) shadows the standard macOS select-to-line-start,
 *    because `defaultKeymap` lists its own bindings before `standardKeymap`.
 *    In Markdown the command wraps the selection in `<!-- -->`, so the
 *    collision writes bytes instead of extending the selection.
 *
 * Windows and Linux keep Shift-Alt-A, the same chord VS Code uses for its own
 * block comment.
 */
export const quollDefaultKeymap: readonly KeyBinding[] = defaultKeymap.map((binding) =>
  binding.run === toggleBlockComment
    ? // CodeMirror resolves `binding[platform] || binding.key`, so the
      // binding has to drop `key` as well as `mac` to leave macOS unbound.
      { win: binding.key, linux: binding.key, run: binding.run }
    : binding
);
