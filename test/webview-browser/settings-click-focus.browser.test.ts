// Real-chromium pin for focus after a mouse press in the settings panel. Opening
// the panel focuses the first row's choice, so a press that leaves focus there
// shows its ring beside the option just chosen, as if two were selected. Only a
// trusted click moves focus the way a user's does, and happy-dom has no
// :focus-visible heuristic.
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import "../../src/webview/styles.css";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  editorPrefsField,
  setEditorPrefsEffect,
} from "../../src/webview/cm/editor-prefs.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { outlinePlugin, quollOutline } from "../../src/webview/cm/outline/outline-panel.js";
import {
  quollResetConfigSink,
  quollUpdateConfigSink,
} from "../../src/webview/cm/outline/update-config-sink.js";
import { quollTheme } from "../../src/webview/cm/theme.js";
import { settled } from "./helpers/frames.js";

const SELECTION = EditorSelection.single(2, 5);

let view: EditorView | undefined;

afterEach(() => {
  view?.destroy();
  view = undefined;
  document.getElementById("root")?.remove();
});

/** Open the panel with a real click, from an editor that has focus and a selected
 *  range. `echo` false stands for a host that has not answered yet. */
async function openSettings({ echo = true } = {}) {
  const root = document.createElement("div");
  root.id = "root";
  const main = document.createElement("main");
  const host = document.createElement("div");
  host.className = "quoll-editor";
  host.style.setProperty("--vscode-focusBorder", "#0078d4"); // VS Code always sets it
  main.appendChild(host);
  root.appendChild(main);
  document.body.appendChild(root);
  const push = (next: (prefs: EditorPrefs) => EditorPrefs) => {
    if (echo) {
      queueMicrotask(() =>
        v.dispatch({ effects: setEditorPrefsEffect.of(next(v.state.field(editorPrefsField))) })
      );
    }
  };
  const v = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: "# Alpha\n\nbody\n",
      selection: SELECTION,
      extensions: [
        quollTheme,
        quollMarkdownLanguage(),
        editorPrefsField,
        quollUpdateConfigSink.of((key, value) =>
          push((prefs) => ({ ...prefs, [key.replace("quoll.editor.", "")]: value }))
        ),
        quollResetConfigSink.of(() => push(() => DEFAULT_EDITOR_PREFS)),
        quollOutline(),
      ],
    }),
  });
  view = v;
  v.focus();
  v.plugin(outlinePlugin)?.toggle();
  (host.querySelector(".quoll-outline-pin") as HTMLElement).click();
  await userEvent.click(host.querySelector(".quoll-outline-settings") as HTMLElement);
  await settled();
  const option = (field: keyof EditorPrefs, id: string) =>
    host.querySelector(
      `[data-pref-key="quoll.editor.${field}"][data-pref-value="${id}"]`
    ) as HTMLButtonElement;
  const reset = host.querySelector(".quoll-settings-reset") as HTMLButtonElement;
  const ringed = () =>
    [...host.querySelectorAll<HTMLElement>(".quoll-settings-popover button")].filter(
      (button) => getComputedStyle(button).outlineStyle !== "none"
    );
  // Precondition: the panel opened with focus, and its ring, on the first choice.
  expect(document.activeElement).toBe(option("fontFamily", "default"));
  expect(ringed()).toEqual([option("fontFamily", "default")]);
  return { view: v, option, reset, ringed };
}

describe("settings panel — focus after a mouse press", () => {
  it("moves to the pressed option, and the keyboard goes on from there", async () => {
    const { view: v, option, ringed } = await openSettings();
    const mono = option("fontFamily", "mono");
    await userEvent.click(mono);
    await settled();

    expect(mono.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(mono);
    expect(ringed().filter((button) => button !== mono)).toEqual([]);
    expect(v.state.selection.eq(SELECTION)).toBe(true);

    await userEvent.keyboard("{ArrowLeft}");
    await settled();
    const sans = option("fontFamily", "sans");
    expect(document.activeElement).toBe(sans);
    expect(ringed()).toEqual([sans]); // the keyboard position stays visible
    await userEvent.tab();
    expect(document.activeElement).toBe(option("fontSize", "default"));
  });

  it("Tab leaves the pressed option's row even before the host answers", async () => {
    const { option, reset } = await openSettings({ echo: false });
    await userEvent.click(option("fontFamily", "mono"));
    expect(document.activeElement).toBe(option("fontFamily", "mono"));
    await userEvent.tab({ shift: true }); // the first row, so this wraps to the end
    expect(document.activeElement).toBe(reset);
  });

  it("moves to Reset, and Tab goes on from there", async () => {
    const { view: v, option, reset, ringed } = await openSettings();
    await userEvent.click(option("fontFamily", "mono"));
    await userEvent.click(reset);
    await settled();

    expect(option("fontFamily", "default").getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(reset);
    expect(ringed().filter((button) => button !== reset)).toEqual([]);
    expect(v.state.selection.eq(SELECTION)).toBe(true);

    await userEvent.tab();
    expect(document.activeElement).toBe(option("fontFamily", "default"));
  });
});
