// In-outline settings popover: 4 preset editor-surface settings, each a
// segmented radiogroup with roving tabindex, then a "Reset to defaults" button.
// Reads editorPrefsField (via getPrefs) so the active segment reflects the
// HOST-pushed state; clicking a segment ONLY posts update-config (onChange) —
// the visual flip arrives on the host echo (syncFromState). Host is the single
// source of truth (no optimistic flip). A pending click disables the row until the echo (or a 2s bounded
// fallback) clears it, so a no-echo edge (read-only settings.json) degrades
// rather than hangs. DOM via createElement / createElementNS — no innerHTML.

import type { EditorPrefKey } from "../../../shared/protocol.js";
import { t } from "../../l10n.js";
import { type EditorPrefs, editorPrefToCssValue } from "../editor-prefs.js";

/** Pending-clear fallback: if the host echo never lands (read-only settings.json
 *  edge — update() resolves, no onDidChangeConfiguration fires), clear pending
 *  and re-sync so the UI is degraded-but-not-stuck. Local echo is typically
 *  <50ms; 2s is comfortably past that. */
const PENDING_FALLBACK_MS = 2000;

/** How a row draws its options, also the group's CSS class:
 *  - `typeface`: "Aa" in that font, above the option's name
 *  - `size`: an "A" at that size; the current name sits beside the heading
 *  - `text`: the option's name */
type RowLook = "typeface" | "size" | "text";

/** One settings row, generic over its field name F so each row's option ids are
 *  constrained to THAT field's preset union — a typo/out-of-enum id fails
 *  compile (Global Constraint: popover options typed against the enum union). */
type Row<F extends keyof EditorPrefs> = {
  key: EditorPrefKey;
  label: string;
  field: F;
  look: RowLook;
  options: ReadonlyArray<{ id: EditorPrefs[F]; label: string }>;
};

// Each entry is annotated `satisfies Row<"...">` so its ids are checked against
// the field union; the array holds the widened union of the four row types.
const ROWS: ReadonlyArray<
  Row<"fontFamily"> | Row<"fontSize"> | Row<"lineHeight"> | Row<"contentWidth">
> = [
  {
    key: "quoll.editor.fontFamily",
    label: t("Font"),
    field: "fontFamily",
    look: "typeface",
    options: [
      { id: "default", label: t("Default") },
      { id: "serif", label: t("Serif") },
      { id: "sans", label: t("Sans") },
      { id: "mono", label: t("Mono") },
    ],
  } satisfies Row<"fontFamily">,
  {
    key: "quoll.editor.fontSize",
    label: t("Font size"),
    field: "fontSize",
    look: "size",
    options: [
      { id: "small", label: t("Small") },
      { id: "default", label: t("Default") },
      { id: "large", label: t("Large") },
      { id: "x-large", label: t("X-Large") },
    ],
  } satisfies Row<"fontSize">,
  {
    key: "quoll.editor.lineHeight",
    label: t("Line height"),
    field: "lineHeight",
    look: "text",
    options: [
      { id: "compact", label: t("Compact") },
      { id: "cozy", label: t("Cozy") },
      { id: "roomy", label: t("Roomy") },
    ],
  } satisfies Row<"lineHeight">,
  {
    key: "quoll.editor.contentWidth",
    label: t("Content width"),
    field: "contentWidth",
    look: "text",
    options: [
      { id: "narrow", label: t("Narrow") },
      { id: "medium", label: t("Medium") },
      { id: "wide", label: t("Wide") },
    ],
  } satisfies Row<"contentWidth">,
];

export type SettingsPopoverDeps = {
  getPrefs: () => EditorPrefs;
  onChange: (key: EditorPrefKey, value: string) => void;
  /** Ask the host to reset the presets. The button has no pending state: the host
   *  absorbs repeats, and the result arrives on the same echo as a change. */
  onReset: () => void;
  /** Called when the popover requests its own close (Escape). The outline owns
   *  the DOM unmount + aria-expanded + listener removal (closeSettings), so the
   *  popover NEVER half-closes itself — it delegates. */
  onRequestClose: () => void;
};

export type SettingsPopover = {
  el: HTMLElement;
  /** Sync the active segments from current prefs (called by the outline right
   *  after it appends `el`, and again on every host echo). */
  syncFromState(): void;
  /** Move focus into the dialog on open (the usual dialog convention).
   *  Lands on the first group's tabbable radio; the outline calls this right
   *  after it appends `el`. Focus-restore-to-trigger on close is the outline's
   *  job (it owns the trigger), so the popover only moves focus IN. */
  focusInitial(): void;
  /** Clear pending timers + remove `el` from the DOM. The outline owns the
   *  open/closed lifecycle (mount on open, destroy on close) — the popover has
   *  NO self-owned open flag, so there is no half-closed state to diverge. */
  destroy(): void;
};

/** An option's visual sample, or null for a text row. It uses the same CSS value
 *  the document gets; the `default` preset has none, so it falls back to the VS
 *  Code variable the document falls back to (cm/theme.ts). Hidden from assistive
 *  tech: the option's name says the same thing. */
function createSample(key: EditorPrefKey, look: RowLook, id: string): HTMLElement | null {
  if (look === "text") {
    return null;
  }
  const sample = document.createElement("span");
  sample.className = "quoll-settings-sample";
  sample.setAttribute("aria-hidden", "true");
  if (look === "typeface") {
    sample.textContent = "Aa";
    sample.style.fontFamily = editorPrefToCssValue(key, id) ?? "var(--vscode-font-family)";
  } else {
    sample.textContent = "A";
    sample.style.fontSize = editorPrefToCssValue(key, id) ?? "var(--vscode-font-size)";
  }
  return sample;
}

export function createSettingsPopover(deps: SettingsPopoverDeps): SettingsPopover {
  const el = document.createElement("div");
  el.className = "quoll-settings-popover";
  el.setAttribute("role", "dialog");
  // No aria-modal: the page behind stays usable while this is open. The outside
  // press that closes it also acts on what it hit (outline-panel.ts openSettings).
  el.setAttribute("aria-label", t("Editor settings"));

  const buttonsByKey = new Map<EditorPrefKey, Map<string, HTMLButtonElement>>();
  /** Current-value texts beside a heading (only rows whose options do not show
   *  their names have one). Written by syncFromState alone, so they follow the host. */
  const valueEls = new Map<EditorPrefKey, HTMLElement>();
  const pendingTimers = new Map<EditorPrefKey, ReturnType<typeof setTimeout>>();

  function clearPending(key: EditorPrefKey): void {
    const timer = pendingTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(key);
    }
    const buttons = buttonsByKey.get(key);
    if (buttons) {
      for (const btn of buttons.values()) {
        btn.classList.remove("pending");
        // aria-disabled (NOT the `disabled` attribute) so a focused, pending
        // button KEEPS focus — `disabled` would dump focus to <body> and the
        // roving tabindex would lose the user's place. Restore interactivity.
        btn.removeAttribute("aria-disabled");
      }
    }
  }

  function enterPending(key: EditorPrefKey, chosen: string): void {
    const buttons = buttonsByKey.get(key);
    if (!buttons) {
      return;
    }
    for (const [id, btn] of buttons) {
      // aria-disabled keeps the element focusable (unlike `disabled`) — the
      // activate() guard below ignores clicks/keys while the row is pending, so
      // focus is preserved across select → pending → echo.
      btn.setAttribute("aria-disabled", "true");
      btn.classList.toggle("pending", id === chosen);
    }
    const prior = pendingTimers.get(key);
    if (prior !== undefined) {
      clearTimeout(prior);
    }
    pendingTimers.set(
      key,
      setTimeout(() => {
        pendingTimers.delete(key);
        clearPending(key);
        syncFromState();
      }, PENDING_FALLBACK_MS)
    );
  }

  /** Shared select path for BOTH a click and an arrow-key move (ARIA APG radio
   *  convention: arrows move focus AND select). Idempotent (active id → no-op)
   *  and pending-guarded (ignored while the row is mid-round-trip), so rapid
   *  repeats and re-selecting the active id are safe. */
  function activate(key: EditorPrefKey, field: keyof EditorPrefs, id: string): void {
    if (pendingTimers.has(key)) {
      return; // row mid-round-trip — ignore activation until the echo/fallback
    }
    if (deps.getPrefs()[field] === id) {
      return; // idempotent: active id → client-side no-op (no post)
    }
    enterPending(key, id);
    deps.onChange(key, id);
  }

  for (const row of ROWS) {
    const rowEl = document.createElement("div");
    rowEl.className = "quoll-settings-row";
    const headingEl = document.createElement("div");
    headingEl.className = "quoll-settings-heading";
    const labelEl = document.createElement("span");
    labelEl.className = "quoll-settings-label";
    labelEl.id = `quoll-settings-${row.field}-label`;
    labelEl.textContent = row.label;
    headingEl.appendChild(labelEl);
    if (row.look === "size") {
      const valueEl = document.createElement("span");
      valueEl.className = "quoll-settings-value";
      // The checked radio already announces this name.
      valueEl.setAttribute("aria-hidden", "true");
      headingEl.appendChild(valueEl);
      valueEls.set(row.key, valueEl);
    }
    rowEl.appendChild(headingEl);

    const group = document.createElement("div");
    group.className = `quoll-settings-segments ${row.look}`;
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-labelledby", labelEl.id);

    const valueButtons = new Map<string, HTMLButtonElement>();
    /** Make `radio` the group's one tab stop, so Tab continues from it before the
     *  echo arrives. syncFromState re-derives the stop from the host's value. */
    const moveTabStop = (radio: HTMLButtonElement): void => {
      for (const btn of valueButtons.values()) {
        btn.tabIndex = btn === radio ? 0 : -1;
      }
    };
    row.options.forEach((opt, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quoll-settings-segment";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", "false");
      btn.tabIndex = index === 0 ? 0 : -1; // roving tabindex seed; fixed by syncFromState
      btn.dataset.prefKey = row.key;
      btn.dataset.prefValue = opt.id;
      const sample = createSample(row.key, row.look, opt.id);
      if (sample !== null) {
        btn.appendChild(sample);
      }
      if (row.look === "size") {
        btn.setAttribute("aria-label", opt.label);
      } else {
        const text = document.createElement("span");
        text.textContent = opt.label;
        btn.appendChild(text);
      }
      // mousedown keeps its default, which focuses the pressed button. Suppressing
      // it leaves the ring on the previous button, as if two were chosen.
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        moveTabStop(btn);
        activate(row.key, row.field, opt.id); // idempotent + pending-guarded
      });
      valueButtons.set(opt.id, btn);
      group.appendChild(btn);
    });

    // ARIA APG radiogroup: Arrow/Home/End move roving focus AND select the
    // newly-focused radio (same activate() path as click — the idempotent +
    // pending guard makes rapid repeats safe). Space/Enter also select the
    // focused radio (native <button> fires click for those, so activate() runs
    // via the click handler — no extra key case needed).
    group.addEventListener("keydown", (e) => {
      const radios = [...group.querySelectorAll<HTMLButtonElement>("[role='radio']")];
      const current = radios.indexOf(document.activeElement as HTMLButtonElement);
      if (current === -1) {
        return;
      }
      let target = current;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        target = (current + 1) % radios.length;
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        target = (current - 1 + radios.length) % radios.length;
      } else if (e.key === "Home") {
        target = 0;
      } else if (e.key === "End") {
        target = radios.length - 1;
      } else {
        return;
      }
      e.preventDefault();
      moveTabStop(radios[target]);
      radios[target].focus();
      // Select the newly-focused radio (APG); activate() no-ops if this is
      // already the active id.
      activate(row.key, row.field, radios[target].dataset.prefValue ?? "");
    });

    buttonsByKey.set(row.key, valueButtons);
    rowEl.appendChild(group);
    el.appendChild(rowEl);
  }

  const footerEl = document.createElement("div");
  footerEl.className = "quoll-settings-footer";
  const resetEl = document.createElement("button");
  resetEl.type = "button";
  resetEl.className = "quoll-settings-reset";
  resetEl.textContent = t("Reset to defaults");
  resetEl.addEventListener("click", (e) => {
    e.preventDefault();
    deps.onReset();
  });
  footerEl.appendChild(resetEl);
  el.appendChild(footerEl);

  // The dialog's tab stops are the roving-tabindex radios (one tabbable per
  // group), then Reset. The dialog is non-modal, but Tab still wraps at the
  // boundaries: the popover does not close itself on focus-out, so tabbing out of
  // it could leave it open with focus elsewhere. Escape is the keyboard way out.
  function allButtons(): HTMLButtonElement[] {
    return [...el.querySelectorAll("button")];
  }
  function tabStops(): HTMLButtonElement[] {
    return allButtons().filter((b) => b.tabIndex === 0);
  }

  // Escape closes ONLY the popover. The popover does NOT self-close (that would
  // leave the DOM mounted, aria-expanded stale, and the outline's document
  // pointerdown listener leaked) — it delegates to the outline's closeSettings
  // via onRequestClose, which owns unmount + aria-expanded + listener removal.
  // stopPropagation so the sidebar's own bubbling Escape→setOpen(false) handler
  // (outline-panel.ts) does not ALSO fire and close the whole sidebar.
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      deps.onRequestClose();
      return;
    }
    if (e.key === "Tab") {
      // Focus trap: wrap Tab/Shift+Tab at the first/last tab stop so focus never
      // leaves the popover. Interior Tab moves fall through to native traversal
      // between the roving groups. Stranding (focus sits on a radio that is NO
      // LONGER a tab stop) is not limited to the 2s no-echo fallback: a fast
      // second arrow-nav (guarded by activate()'s pending check, so it posts no
      // new request) relocates focus before the FIRST arrow-nav's still-in-flight
      // request echoes back; that real echo's syncFromState() then drops the
      // now-focused radio's tabIndex to -1 while focus stays put. When
      // stranded, Tab moves to the ADJACENT tab stop in DOM order (never straight
      // to the opposite dialog edge) so navigation continues from where focus
      // actually sits; only the true boundary wraps.
      const stops = tabStops();
      const first = stops[0];
      const last = stops[stops.length - 1];
      const active = document.activeElement;
      const activeIsTabbable = stops.some((stop) => stop === active);
      if (activeIsTabbable) {
        // Normal case: wrap only at the boundaries; interior Tab is native.
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      // Stranded on a now-non-tabbable radio: move to the adjacent tab stop
      // (previous for Shift+Tab, next for Tab), wrapping only at the boundary.
      e.preventDefault();
      const buttons = allButtons();
      const pos = active instanceof HTMLElement ? buttons.indexOf(active as HTMLButtonElement) : -1;
      if (e.shiftKey) {
        const prev = [...stops].reverse().find((stop) => buttons.indexOf(stop) < pos);
        (prev ?? last).focus();
      } else {
        const next = stops.find((stop) => buttons.indexOf(stop) > pos);
        (next ?? first).focus();
      }
    }
  });

  function syncFromState(): void {
    const prefs = deps.getPrefs();
    for (const row of ROWS) {
      const active = prefs[row.field];
      const buttons = buttonsByKey.get(row.key);
      if (!buttons) {
        continue;
      }
      clearPending(row.key); // a settled state for this key clears any pending
      const valueEl = valueEls.get(row.key);
      if (valueEl) {
        valueEl.textContent = row.options.find((opt) => opt.id === active)?.label ?? "";
      }
      for (const [id, btn] of buttons) {
        const isActive = id === active;
        btn.setAttribute("aria-checked", String(isActive));
        btn.classList.toggle("active", isActive);
        btn.tabIndex = isActive ? 0 : -1; // active radio is the tabbable one
      }
    }
  }

  // Initial active-state sync so the popover is correct the instant the outline
  // appends it (before any echo).
  syncFromState();

  return {
    el,
    syncFromState,
    focusInitial: () => {
      // First group's tab stop (the checked radio; syncFromState set its
      // tabIndex 0). Fall back to the first radio if none is tabbable yet.
      const target =
        el.querySelector<HTMLButtonElement>("[role='radio'][tabindex='0']") ??
        el.querySelector<HTMLButtonElement>("[role='radio']");
      target?.focus();
    },
    destroy: () => {
      for (const key of [...pendingTimers.keys()]) {
        clearPending(key);
      }
      el.remove();
    },
  };
}
