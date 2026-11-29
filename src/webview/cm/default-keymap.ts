import { defaultKeymap, toggleBlockComment } from "@codemirror/commands";
import type { KeyBinding } from "@codemirror/view";

/**
 * CodeMirror's `defaultKeymap`, with `toggleBlockComment` on Cmd-Option-/ on
 * macOS.
 *
 * Upstream's macOS chords both collide with something:
 *  - Shift-Option-A (before @codemirror/commands 6.11) types a character on
 *    most Latin layouts (Å on US).
 *  - Shift-Ctrl-A (6.11+) shadows the standard macOS select-to-line-start,
 *    because `defaultKeymap` lists its own bindings before `standardKeymap`.
 *    In Markdown the command wraps the selection in `<!-- -->`, so the
 *    collision writes bytes instead of extending the selection.
 *
 * Cmd-Option-/ is the block-comment chord in Sublime Text and JetBrains IDEs
 * on macOS, and no other Quoll keymap binds it. Windows and
 * Linux keep Shift-Alt-A, the chord VS Code uses for its own block comment.
 */
export const quollDefaultKeymap: readonly KeyBinding[] = defaultKeymap.map((binding) =>
  binding.run === toggleBlockComment
    ? { win: binding.key, linux: binding.key, mac: "Cmd-Alt-/", run: binding.run }
    : binding
);
