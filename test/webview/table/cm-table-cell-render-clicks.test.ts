// @vitest-environment happy-dom
// The anchor cancels native click and auxclick navigation. Primary clicks
// still bubble so the widget can place the caret or handle link activation.
import { describe, expect, it } from "vitest";

import { renderCellInline } from "../../../src/webview/cm/table/cell-render.js";

describe("renderCellInline — click routing on rendered links", () => {
  it.each([
    "[docs](https://example.com)",
    "[mail](mailto:a@b.test)",
    "[doc](./doc.md)",
    "[source](./foo.ts)",
    "[section](#intro)",
    "[absolute](/tmp/file.md)",
    "<https://example.com>",
  ])("cancels plain, Cmd and Ctrl clicks on %s", (source) => {
    const [a] = renderCellInline(source) as HTMLAnchorElement[];
    expect(a).toBeInstanceOf(HTMLAnchorElement);
    for (const keys of [{}, { metaKey: true }, { ctrlKey: true }]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...keys });
      a.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  // Button-1 (middle-click) rides `auxclick` + the browser's native "open in
  // new tab" default — it does NOT fire `click` (per the UI Events spec, `click`
  // is primary-button-only), so the click-only guard never runs and the open
  // would skip the host `open-external` re-validation + MAX_HREF_LENGTH cap.
  // Middle-click-to-open is not a supported gesture (the vetted escape hatch is
  // Cmd/Ctrl+left-click), so every `auxclick` — even on an otherwise-openable
  // absolute href — must preventDefault.
  it("absolute-href middle-click (auxclick) is preventDefault'd (closes the open-external choke-point bypass)", () => {
    const [a] = renderCellInline("[docs](https://example.com)") as HTMLAnchorElement[];
    expect(a).toBeInstanceOf(HTMLAnchorElement);
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("middle-click (auxclick) with a modifier is also preventDefault'd (aux buttons have no escape hatch)", () => {
    const [a] = renderCellInline("[docs](https://example.com)") as HTMLAnchorElement[];
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
        ...modifier,
      });
      a.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  // The guard is intentionally button-agnostic — `auxclick` fires for any
  // non-primary button (back/forward too), so a future narrowing to
  // `event.button === 1` would silently reopen it for those. Pin a non-middle
  // aux button (4 = forward) so such a narrowing trips.
  it("non-middle auxclick (side button) is also preventDefault'd (button-agnostic guard)", () => {
    const [a] = renderCellInline("[docs](https://example.com)") as HTMLAnchorElement[];
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 4 });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("autolink middle-click (auxclick) is preventDefault'd (same gate as inline links)", () => {
    const [a] = renderCellInline("<https://example.com>") as HTMLAnchorElement[];
    expect(a).toBeInstanceOf(HTMLAnchorElement);
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("does not attach a contextmenu handler on a live link (keyboard-invoked menu / Shift+F10 still works)", () => {
    const [a] = renderCellInline("[docs](https://example.com)") as HTMLAnchorElement[];
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not attach a contextmenu handler on a live autolink", () => {
    const [a] = renderCellInline("<https://example.com>") as HTMLAnchorElement[];
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it.each([
    "[docs](https://example.com)",
    "[mail](mailto:a@b.test)",
    "[doc](other.md)",
    "[source](./foo.ts)",
    "<https://example.com>",
  ])("advertises the modifier gesture on %s", (source) => {
    const [a] = renderCellInline(source) as HTMLAnchorElement[];
    expect(a.title).toMatch(/^(Cmd|Ctrl)\+click to open$/);
  });

  it.each(["[heading](#intro)", "[missing](#missing)", "[absolute](/tmp/file.md)"])(
    "omits the tooltip on %s",
    (source) => {
      const [a] = renderCellInline(source) as HTMLAnchorElement[];
      expect(a.hasAttribute("title")).toBe(false);
    }
  );
});
