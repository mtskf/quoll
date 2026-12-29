// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDITOR_PREFS,
  type EditorPrefs,
  editorPrefToCssValue,
} from "../../../src/webview/cm/editor-prefs.js";
import { createSettingsPopover } from "../../../src/webview/cm/outline/settings-popover.js";

let popover: ReturnType<typeof createSettingsPopover> | null = null;
afterEach(() => {
  popover?.destroy();
  popover = null;
  document.body.textContent = "";
  vi.useRealTimers();
});

function make(
  prefs: EditorPrefs = DEFAULT_EDITOR_PREFS,
  onChange = vi.fn(),
  onRequestClose = vi.fn()
) {
  const onReset = vi.fn();
  popover = createSettingsPopover({ getPrefs: () => prefs, onChange, onReset, onRequestClose });
  document.body.appendChild(popover.el); // construction already synced active state
  return { popover, onChange, onReset, onRequestClose };
}

function resetButtonOf(root: HTMLElement): HTMLButtonElement {
  return root.querySelector(".quoll-settings-reset") as HTMLButtonElement;
}

function press(target: HTMLElement, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function radiosOf(root: HTMLElement, prefKey: string): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>(`[data-pref-key='${prefKey}']`)];
}

/** The CSS values the document gets for these preset ids, as an inline style
 *  reads them back. A default preset sets nothing, so the VS Code value applies. */
function asInlineStyle(field: "fontFamily" | "fontSize", ids: string[]): string[] {
  const fallback = {
    fontFamily: "var(--vscode-font-family)",
    fontSize: "var(--vscode-font-size)",
  }[field];
  const probe = document.createElement("span");
  return ids.map((id) => {
    probe.style[field] = editorPrefToCssValue(`quoll.editor.${field}`, id) ?? fallback;
    return probe.style[field];
  });
}

/** The accessible name of a radio here: aria-label, else its text without the
 *  aria-hidden samples. */
function nameOf(radio: HTMLElement): string {
  const label = radio.getAttribute("aria-label");
  if (label !== null) {
    return label;
  }
  const copy = radio.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll("[aria-hidden='true']")) {
    hidden.remove();
  }
  return copy.textContent ?? "";
}

describe("createSettingsPopover", () => {
  it("renders 4 labelled radiogroups", () => {
    const { popover } = make();
    expect(popover.el.querySelectorAll("[role='radiogroup']").length).toBe(4);
  });

  it("marks the default segment active on open", () => {
    const { popover } = make();
    const cozy = popover.el.querySelector("[data-pref-value='cozy']") as HTMLButtonElement;
    expect(cozy.getAttribute("aria-checked")).toBe("true");
  });

  it("draws each font option as an Aa in that font, outside the accessible name", () => {
    const { popover } = make();
    const radios = radiosOf(popover.el, "quoll.editor.fontFamily");
    expect(radios.map(nameOf)).toEqual(["Default", "Serif", "Sans", "Mono"]);
    const samples = radios.map((r) => r.querySelector<HTMLElement>("[aria-hidden='true']"));
    expect(samples.map((s) => s?.textContent)).toEqual(["Aa", "Aa", "Aa", "Aa"]);
    // Same value the document gets, so the sample cannot drift from the result.
    expect(samples.map((s) => s?.style.fontFamily)).toEqual(
      asInlineStyle("fontFamily", ["default", "serif", "sans", "mono"])
    );
  });

  it("draws the font sizes as an A at four sizes, named by their size", () => {
    const { popover } = make();
    const radios = radiosOf(popover.el, "quoll.editor.fontSize");
    expect(radios.map((r) => r.textContent)).toEqual(["A", "A", "A", "A"]);
    expect(radios.map(nameOf)).toEqual(["Small", "Default", "Large", "X-Large"]);
    const sizes = radios.map((r) => r.querySelector<HTMLElement>("span")?.style.fontSize);
    expect(sizes).toEqual(asInlineStyle("fontSize", ["small", "default", "large", "x-large"]));
  });

  it("names the current font size beside its heading, changing only on the host echo", () => {
    let prefs: EditorPrefs = DEFAULT_EDITOR_PREFS;
    popover = createSettingsPopover({
      getPrefs: () => prefs,
      onChange: vi.fn(),
      onReset: vi.fn(),
      onRequestClose: vi.fn(),
    });
    document.body.appendChild(popover.el);
    const value = popover.el.querySelector(".quoll-settings-value");
    expect(value?.textContent).toBe("Default");
    // The checked radio already says it, so a screen reader must not hear it twice.
    expect(value?.getAttribute("aria-hidden")).toBe("true");
    radiosOf(popover.el, "quoll.editor.fontSize")[2].click();
    expect(value?.textContent).toBe("Default"); // posted, not echoed yet
    prefs = { ...prefs, fontSize: "large" };
    popover.syncFromState();
    expect(value?.textContent).toBe("Large");
  });

  it("clicking a non-active segment posts update-config (no local flip yet)", () => {
    const { popover, onChange } = make();
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    serif.click();
    expect(onChange).toHaveBeenCalledWith("quoll.editor.fontFamily", "serif");
    expect(serif.getAttribute("aria-checked")).toBe("false"); // host is source of truth
  });

  it("clicking the already-active segment is a client-side no-op", () => {
    const { popover, onChange } = make();
    const dflt = popover.el.querySelector("[data-pref-value='default']") as HTMLButtonElement;
    dflt.click();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("syncFromState reflects a host push (active segment moves)", () => {
    let prefs: EditorPrefs = DEFAULT_EDITOR_PREFS;
    popover = createSettingsPopover({
      getPrefs: () => prefs,
      onChange: vi.fn(),
      onReset: vi.fn(),
      onRequestClose: vi.fn(),
    });
    document.body.appendChild(popover.el);
    prefs = { ...prefs, fontFamily: "sans" };
    popover.syncFromState();
    const sans = popover.el.querySelector("[data-pref-value='sans']") as HTMLButtonElement;
    expect(sans.getAttribute("aria-checked")).toBe("true");
  });

  it("a pending segment uses aria-disabled (NOT the disabled attribute) so focus survives", () => {
    const { popover } = make();
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    serif.click();
    expect(serif.getAttribute("aria-disabled")).toBe("true");
    expect(serif.disabled).toBe(false); // never the native attribute
  });

  it("keeps focus inside the popover across a select → pending → echo cycle", () => {
    let prefs: EditorPrefs = DEFAULT_EDITOR_PREFS;
    popover = createSettingsPopover({
      getPrefs: () => prefs,
      onChange: vi.fn(),
      onReset: vi.fn(),
      onRequestClose: vi.fn(),
    });
    document.body.appendChild(popover.el);
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    serif.focus();
    serif.click();
    expect(popover.el.contains(document.activeElement)).toBe(true); // pending kept focus
    prefs = { ...prefs, fontFamily: "serif" };
    popover.syncFromState();
    expect(popover.el.contains(document.activeElement)).toBe(true); // echo kept focus
  });

  it("ignores a second click while the row is pending", () => {
    const { popover, onChange } = make();
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    const sans = popover.el.querySelector("[data-pref-value='sans']") as HTMLButtonElement;
    serif.click();
    sans.click(); // same row, still pending → ignored
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("pending state clears on the host echo (syncFromState)", () => {
    let prefs: EditorPrefs = DEFAULT_EDITOR_PREFS;
    popover = createSettingsPopover({
      getPrefs: () => prefs,
      onChange: vi.fn(),
      onReset: vi.fn(),
      onRequestClose: vi.fn(),
    });
    document.body.appendChild(popover.el);
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    serif.click();
    expect(serif.classList.contains("pending")).toBe(true);
    prefs = { ...prefs, fontFamily: "serif" };
    popover.syncFromState();
    expect(serif.classList.contains("pending")).toBe(false);
  });

  it("pending state clears via the 2s fallback when no echo arrives", () => {
    vi.useFakeTimers();
    const { popover } = make();
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    serif.click();
    expect(serif.classList.contains("pending")).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(serif.classList.contains("pending")).toBe(false);
  });

  it("ArrowRight moves roving focus AND selects the newly-focused radio (APG)", () => {
    const { popover, onChange } = make();
    const group = popover.el.querySelector("[role='radiogroup']") as HTMLElement; // fontFamily row
    const radios = [...group.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    // default (index 0) is active; ArrowRight → serif (index 1), focus + select.
    radios[0].focus();
    group.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(radios[1]);
    expect(onChange).toHaveBeenCalledWith("quoll.editor.fontFamily", "serif");
  });

  it("is a dialog without aria-modal (the page behind stays usable)", () => {
    const { popover } = make();
    expect(popover.el.getAttribute("role")).toBe("dialog");
    expect(popover.el.hasAttribute("aria-modal")).toBe(false);
  });

  it("focusInitial moves focus to the first group's tabbable radio", () => {
    const { popover } = make();
    popover.focusInitial();
    const firstGroup = popover.el.querySelector("[role='radiogroup']") as HTMLElement;
    const active = firstGroup.querySelector("[tabindex='0']") as HTMLButtonElement;
    expect(document.activeElement).toBe(active);
    expect(popover.el.contains(document.activeElement)).toBe(true);
  });

  it("Reset to defaults posts one request and shows no waiting state or local flip", () => {
    const { popover, onChange, onReset } = make({ ...DEFAULT_EDITOR_PREFS, fontFamily: "serif" });
    const reset = resetButtonOf(popover.el);
    expect(reset.textContent).toBe("Reset to defaults");
    reset.click();
    expect(onReset).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
    expect(popover.el.querySelector(".pending, [aria-disabled]")).toBeNull();
    const serif = popover.el.querySelector("[data-pref-value='serif']") as HTMLButtonElement;
    expect(serif.getAttribute("aria-checked")).toBe("true"); // host is source of truth
  });

  it("traps Tab: Reset is the last tab stop and wraps to the first radio", () => {
    const { popover } = make();
    const first = popover.el.querySelector("[role='radio'][tabindex='0']") as HTMLButtonElement;
    const reset = resetButtonOf(popover.el);
    reset.focus();
    expect(press(reset, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(press(first, "Tab", true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(reset);
  });

  it("Tab from the last group is left to the browser, which moves on to Reset", () => {
    const { popover } = make();
    const medium = popover.el.querySelector("[data-pref-value='medium']") as HTMLButtonElement;
    medium.focus();
    expect(press(medium, "Tab").defaultPrevented).toBe(false);
  });

  it("arrow keys stay inside a radiogroup: none reaches Reset or leaves it", () => {
    const { popover, onChange, onReset } = make({ ...DEFAULT_EDITOR_PREFS, contentWidth: "wide" });
    const wide = popover.el.querySelector("[data-pref-value='wide']") as HTMLButtonElement;
    wide.focus();
    press(wide, "ArrowDown"); // the last radio wraps within its own group
    expect((document.activeElement as HTMLElement).dataset.prefValue).toBe("narrow");
    onChange.mockClear();
    const reset = resetButtonOf(popover.el);
    reset.focus();
    for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]) {
      expect(press(reset, key).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(reset);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
  });

  it("Tab from a stranded radio moves to the adjacent tab stop, not the dialog edge", () => {
    vi.useFakeTimers();
    const { popover } = make(); // default prefs, onChange no-op → host never echoes
    const groups = [...popover.el.querySelectorAll<HTMLElement>("[role='radiogroup']")];
    const fontFamilyGroup = groups[0];
    const fontSizeGroup = groups[1];
    const radios = [...fontFamilyGroup.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    // Arrow-nav from the active default (idx 0) to serif (idx 1): focuses idx 1
    // (tabIndex 0) and arms a pending fallback via activate().
    radios[0].focus();
    fontFamilyGroup.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    );
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1].tabIndex).toBe(0);
    // No host echo → the 2s fallback re-derives tabIndex from the (unchanged)
    // prefs, dropping idx 1 back to -1 while focus stays on it.
    vi.advanceTimersByTime(2000);
    expect(radios[1].tabIndex).toBe(-1);
    expect(document.activeElement).toBe(radios[1]); // focus stranded on a non-tabbable radio
    // Tab from this stranded radio must move to the NEXT tab stop (fontSize's
    // default) — the adjacent group in DOM order — not jump to the dialog's
    // own first stop (which here would coincidentally be the SAME group).
    const fontSizeDefault = fontSizeGroup.querySelector(
      "[data-pref-value='default']"
    ) as HTMLButtonElement;
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    radios[1].dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(fontSizeDefault);
  });

  it("Tab from a stranded radio in a middle group moves to the NEXT group's tab stop", () => {
    vi.useFakeTimers();
    const { popover } = make();
    const groups = [...popover.el.querySelectorAll<HTMLElement>("[role='radiogroup']")];
    const fontSizeGroup = groups[1]; // small, default, large, x-large
    const lineHeightGroup = groups[2];
    const radios = [...fontSizeGroup.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    // Arrow-nav default (idx 1) → large (idx 2): strands large after the fallback.
    radios[1].focus();
    fontSizeGroup.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(radios[2]);
    vi.advanceTimersByTime(2000);
    expect(radios[2].tabIndex).toBe(-1);
    expect(document.activeElement).toBe(radios[2]); // stranded on "large"
    const lineHeightCozy = lineHeightGroup.querySelector(
      "[data-pref-value='cozy']"
    ) as HTMLButtonElement;
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    radios[2].dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lineHeightCozy);
    expect(popover.el.contains(document.activeElement)).toBe(true);
  });

  it("Shift+Tab from a stranded radio in a middle group moves to the PREVIOUS group's tab stop", () => {
    vi.useFakeTimers();
    const { popover } = make();
    const groups = [...popover.el.querySelectorAll<HTMLElement>("[role='radiogroup']")];
    const fontSizeGroup = groups[1];
    const lineHeightGroup = groups[2]; // compact, cozy (default), roomy
    const radios = [...lineHeightGroup.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    // Arrow-nav cozy (idx 1) → compact (idx 0): strands compact after the fallback.
    radios[1].focus();
    lineHeightGroup.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    );
    expect(document.activeElement).toBe(radios[0]);
    vi.advanceTimersByTime(2000);
    expect(radios[0].tabIndex).toBe(-1);
    expect(document.activeElement).toBe(radios[0]); // stranded on "compact"
    const fontSizeDefault = fontSizeGroup.querySelector(
      "[data-pref-value='default']"
    ) as HTMLButtonElement;
    const tab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    radios[0].dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(fontSizeDefault);
    expect(popover.el.contains(document.activeElement)).toBe(true);
  });

  it("Shift+Tab from a stranded radio in the FIRST group wraps to Reset, the last tab stop", () => {
    vi.useFakeTimers();
    const { popover } = make({ ...DEFAULT_EDITOR_PREFS, fontFamily: "serif" }); // serif is the REAL active pref
    const groups = [...popover.el.querySelectorAll<HTMLElement>("[role='radiogroup']")];
    const fontFamilyGroup = groups[0];
    const radios = [...fontFamilyGroup.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    // Arrow-nav from serif (idx 1, the real active/tabbable radio) back to default
    // (idx 0): default is focused, then the no-echo fallback reverts tabIndex to
    // the unchanged real pref (serif), stranding idx 0 (the physical-first radio
    // in the whole dialog — pos 0 in allRadios, before any tabbable radio).
    radios[1].focus();
    fontFamilyGroup.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    );
    expect(document.activeElement).toBe(radios[0]);
    vi.advanceTimersByTime(2000);
    expect(radios[0].tabIndex).toBe(-1);
    expect(document.activeElement).toBe(radios[0]); // stranded on the FIRST radio in the dialog
    const tab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    radios[0].dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(resetButtonOf(popover.el));
  });

  it("Tab from a stranded radio in the LAST group moves on to Reset", () => {
    vi.useFakeTimers();
    const { popover } = make(); // default prefs: contentWidth's real pref ("medium") != its last physical option ("wide")
    const groups = [...popover.el.querySelectorAll<HTMLElement>("[role='radiogroup']")];
    const contentWidthGroup = groups[3]; // narrow, medium (default), wide
    const radios = [...contentWidthGroup.querySelectorAll<HTMLButtonElement>("[role='radio']")];
    radios[0].focus(); // narrow, not the real active radio
    contentWidthGroup.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    ); // → medium: idempotent no-op
    contentWidthGroup.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    ); // → wide: genuinely diverges, arms fallback
    expect(document.activeElement).toBe(radios[2]);
    vi.advanceTimersByTime(2000);
    expect(radios[2].tabIndex).toBe(-1);
    expect(document.activeElement).toBe(radios[2]); // stranded on the LAST radio in the dialog
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    radios[2].dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(resetButtonOf(popover.el));
  });

  it("Escape delegates to onRequestClose and stops propagation (no self-close)", () => {
    const { popover, onRequestClose } = make();
    const bubbled = vi.fn();
    document.body.addEventListener("keydown", bubbled);
    popover.el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
    expect(onRequestClose).toHaveBeenCalledOnce();
    expect(bubbled).not.toHaveBeenCalled(); // stopPropagation kept it off the sidebar
    document.body.removeEventListener("keydown", bubbled);
  });
});
