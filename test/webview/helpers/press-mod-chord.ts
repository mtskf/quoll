import { type EditorView, runScopeHandlers } from "@codemirror/view";

/** Press a `Mod-` chord under BOTH platform normalisations of `Mod-` (Meta on mac,
 *  Ctrl elsewhere) and return how many presses were claimed. CM resolves `Mod-`
 *  once, from a platform probe that happy-dom answers non-deterministically, so a
 *  single-variant press is flaky (memory
 *  `[[quoll-cm-keymap-test-runscopehandlers-platform-flaky]]`). Exactly one variant
 *  matches on any platform — the caller's `toBe(1)` assertion pins that, so the pair
 *  can never silently degrade into "neither fired, nothing was tested".
 *
 *  Note for `key: "Enter"` chords: the non-matching variant resolves to NOTHING
 *  rather than falling back to defaultKeymap's plain `Enter`. CM's base-name
 *  fallback is gated on `isChar`, and "Enter" is not a single code point
 *  (@codemirror/view runHandlers). */
export function pressBothModVariants(view: EditorView, key: string): number {
  return [{ ctrlKey: true }, { metaKey: true }]
    .map((mods) =>
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods }),
        "editor"
      )
    )
    .filter(Boolean).length;
}
