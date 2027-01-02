// @vitest-environment happy-dom
import {
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  SearchQuery,
  searchPanelOpen,
  setSearchQuery,
} from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { type EditorHandle, mountEditor } from "../../src/webview/editor.js";
import { initialState, type WebviewState } from "../../src/webview/state.js";

// Capture host postMessage so we can assert replace posts a normal `edit`
// (and that a read-only replace posts nothing).
const posted: unknown[] = [];
vi.mock("../../src/webview/host.js", () => ({
  getHost: () => ({ postMessage: (m: unknown) => posted.push(m) }),
  subscribeToHost: () => () => {},
  readPersistedState: () => ({}),
  patchPersistedState: () => {},
}));

type EditMsg = { protocol: number; type: string; content: string; baseDocVersion: number };
const isEdit = (m: unknown): m is EditMsg =>
  typeof m === "object" && m !== null && (m as { type?: string }).type === "edit";

// Track every mounted editor and dispose in afterEach — dispose() cancels the
// pending debounce flush so a live updateListener/timer never leaks into the
// next test (mirrors test/webview/editor.test.ts). Real timers throughout
// (the debounce test awaits a real 350ms), so no fake-timer teardown ordering.
const mounted: Array<{ handle: EditorHandle; parent: HTMLElement }> = [];
afterEach(() => {
  for (const { handle, parent } of mounted.splice(0)) {
    handle.dispose();
    parent.remove();
  }
});

function mount(doc: string, canWrite: boolean) {
  posted.length = 0;
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state: WebviewState = { ...initialState, canWrite };
  const handle = mountEditor({
    parent,
    nonce: "test-nonce",
    getState: () => state,
    dispatch: () => {},
  });
  mounted.push({ handle, parent });
  // Arm edit-sync with a host snapshot at v1 (same as a real seed).
  handle.applyDocument({
    content: doc,
    eol: "\n",
    canWrite: canWrite,
    docVersion: 1,
    externalEpoch: 0,
    epochGeneration: 1,
    settledEditId: 0,
  });
  const view = EditorView.findFromDOM(
    parent.querySelector(".cm-editor") as HTMLElement
  ) as EditorView;
  return { handle, view, parent };
}

describe("in-editor find & replace", () => {
  it("openSearchPanel mounts the panel in the TOP container (pins search({ top: true }) is wired)", () => {
    // Non-vacuous: openSearchPanel auto-injects a DEFAULT (bottom) search config
    // if search() is absent, so SOME panel would mount even unwired. Asserting
    // Quoll's own panel is inside `.cm-panels-top` pins our search() wiring.
    const { view } = mount("foo foo", true);
    openSearchPanel(view);
    expect(view.dom.querySelector(".cm-panels-top > .cm-panel.quoll-find-widget")).not.toBeNull();
    expect(view.dom.querySelector(".cm-search")).toBeNull();
  });

  it("replace-all posts the replaced content as a normal Edit via the 300ms debounce path", async () => {
    const { view } = mount("foo foo", true);
    view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: "foo", replace: "bar" })),
    });
    expect(replaceAll(view)).toBe(true);
    expect(view.state.sliceDoc()).toBe("bar bar");
    // NOT a bypass write: nothing is posted synchronously — edit-sync debounces.
    expect(posted.filter(isEdit)).toHaveLength(0);
    // Let the real 300ms debounce fire (the normal keystroke post path).
    await new Promise((r) => setTimeout(r, 350));
    const edits = posted.filter(isEdit);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toEqual({
      protocol: PROTOCOL_VERSION,
      type: "edit",
      content: "bar bar",
      baseDocVersion: 1,
      editId: 1,
    });
  });

  it("replace is a no-op in read-only mode (doc unchanged, nothing posted)", () => {
    const { handle, view } = mount("foo foo", false);
    view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: "foo", replace: "bar" })),
    });
    // CM's replaceAll guards on state.readOnly (EditorState.readOnly.of(true)
    // when canWrite=false), so it returns false and mutates nothing.
    expect(replaceAll(view)).toBe(false);
    expect(view.state.sliceDoc()).toBe("foo foo");
    handle.flushPending();
    expect(posted.filter(isEdit)).toHaveLength(0);
  });
});

/** The open widget's controls, looked up the way assistive tech names them. */
function widget(view: EditorView) {
  const dom = view.dom.querySelector<HTMLElement>(".quoll-find-widget");
  if (!dom) {
    throw new Error("find widget is not open");
  }
  const named = <T extends HTMLElement>(label: string): T => {
    const el = dom.querySelector<T>(`[aria-label="${label}"]`);
    if (!el) {
      throw new Error(`no "${label}" control`);
    }
    return el;
  };
  return {
    dom,
    find: named<HTMLInputElement>("Find"),
    replaceRow: dom.querySelector<HTMLElement>(".quoll-find-replace-row") as HTMLElement,
    count: () => dom.querySelector(".quoll-find-count")?.textContent,
    button: (label: string) => named<HTMLButtonElement>(label),
    replace: () => named<HTMLInputElement>("Replace"),
  };
}

function type(input: HTMLInputElement, text: string) {
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit & { keyCode?: number }) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  // happy-dom drops `keyCode` from the init dict; CodeMirror reads it.
  Object.defineProperty(event, "keyCode", { value: init.keyCode ?? 0 });
  target.dispatchEvent(event);
  return event;
}
const enter = (target: HTMLElement, init: KeyboardEventInit = {}) =>
  press(target, "Enter", { keyCode: 13, ...init });

function open(doc: string, search = "", canWrite = true) {
  const mounted = mount(doc, canWrite);
  openSearchPanel(mounted.view);
  const ui = widget(mounted.view);
  if (search) {
    type(ui.find, search);
  }
  return { ...mounted, ui };
}

const selected = (view: EditorView) =>
  view.state.selection.ranges.map((r) => view.state.sliceDoc(r.from, r.to));
const main = (view: EditorView) => {
  const { from, to } = view.state.selection.main;
  return [from, to];
};

describe("find widget", () => {
  it("opens on Find with the replace row collapsed, and the arrow toggles the row", () => {
    const { view, ui } = open("foo");
    expect(view.root.activeElement).toBe(ui.find);
    const toggle = ui.button("Toggle replace");
    expect(ui.replaceRow.hidden).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(ui.replaceRow.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(ui.replaceRow.hidden).toBe(true);
  });

  it("starts collapsed again on every open", () => {
    const { view, ui } = open("foo");
    ui.button("Toggle replace").click();
    ui.button("Close").click();
    openSearchPanel(view);
    expect(widget(view).replaceRow.hidden).toBe(true);
  });

  it("names every button and gives it a tooltip, in Tab order", () => {
    const { ui } = open("foo");
    ui.button("Toggle replace").click();
    const controls = [...ui.dom.querySelectorAll<HTMLElement>("button, input")];
    expect(controls.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Toggle replace",
      "Find",
      "Match case",
      "Match whole word",
      "Use regular expression",
      "Previous match",
      "Next match",
      "Close",
      "Replace",
      "Replace next match",
      "Replace all",
    ]);
    for (const el of controls) {
      expect(el.tabIndex).toBe(0);
      if (el instanceof HTMLButtonElement) {
        expect(el.title).not.toBe("");
      }
    }
  });

  it("the option toggles drive the CodeMirror query and mirror it in aria-pressed", () => {
    const { view, ui } = open("foo Foo", "foo");
    for (const [label, key] of [
      ["Match case", "caseSensitive"],
      ["Match whole word", "wholeWord"],
      ["Use regular expression", "regexp"],
    ] as const) {
      const button = ui.button(label);
      expect(button.getAttribute("aria-pressed")).toBe("false");
      button.click();
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(getSearchQuery(view.state)[key]).toBe(true);
      button.click();
      expect(getSearchQuery(view.state)[key]).toBe(false);
    }
  });

  it("follows a query set from outside the widget", () => {
    const { view, ui } = open("foo Foo");
    view.dispatch({
      effects: setSearchQuery.of(
        new SearchQuery({ search: "Foo", replace: "bar", caseSensitive: true })
      ),
    });
    expect(ui.find.value).toBe("Foo");
    expect(ui.replace().value).toBe("bar");
    expect(ui.button("Match case").getAttribute("aria-pressed")).toBe("true");
    expect(ui.count()).toBe("? of 1");
  });

  it("Enter / Shift+Enter, F3 / Shift+F3 and the arrows step through the matches", () => {
    const { view, ui } = open("foo foo foo", "foo");
    enter(ui.find);
    expect(main(view)).toEqual([0, 3]);
    enter(ui.find);
    expect(main(view)).toEqual([4, 7]);
    enter(ui.find, { shiftKey: true });
    expect(main(view)).toEqual([0, 3]);
    press(ui.find, "F3", { keyCode: 114 });
    expect(main(view)).toEqual([4, 7]);
    press(ui.find, "F3", { keyCode: 114, shiftKey: true });
    expect(main(view)).toEqual([0, 3]);
    ui.button("Next match").click();
    expect(main(view)).toEqual([4, 7]);
    ui.button("Previous match").click();
    expect(main(view)).toEqual([0, 3]);
  });

  it("leaves Enter and Escape to an IME composition", () => {
    const { view, ui } = open("foo foo", "foo");
    enter(ui.find, { isComposing: true });
    press(ui.find, "Escape", { keyCode: 27, isComposing: true });
    expect(main(view)).toEqual([0, 0]);
    expect(searchPanelOpen(view.state)).toBe(true);
  });

  it("Escape closes the widget and returns focus to the editor", () => {
    const { view, ui } = open("foo", "foo");
    press(ui.find, "Escape", { keyCode: 27 });
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(view.root.activeElement).toBe(view.contentDOM);
  });

  it("replaces one match from the button or Enter, and every match from Replace all", () => {
    const { handle, view, ui } = open("foo foo foo foo", "foo");
    ui.button("Toggle replace").click();
    type(ui.replace(), "bar");
    enter(ui.find);
    enter(ui.replace());
    expect(view.state.sliceDoc()).toBe("bar foo foo foo");
    ui.button("Replace next match").click();
    expect(view.state.sliceDoc()).toBe("bar bar foo foo");
    ui.button("Replace all").click();
    expect(view.state.sliceDoc()).toBe("bar bar bar bar");
    handle.flushPending();
    expect(posted.filter(isEdit).map((m) => m.content)).toEqual(["bar bar bar bar"]);
  });

  it("offers no replace UI while read-only, and tracks a change of that state", () => {
    const { handle, view, ui } = open("foo foo", "foo", false);
    const toggle = ui.button("Toggle replace");
    expect(toggle.hidden).toBe(true);
    expect(ui.replaceRow.hidden).toBe(true);
    const seed = { content: "foo foo", eol: "\n" as const, externalEpoch: 0, settledEditId: 0 };
    handle.applyDocument({ ...seed, canWrite: true, docVersion: 2, epochGeneration: 1 });
    expect(view.state.readOnly).toBe(false);
    expect(toggle.hidden).toBe(false);
    toggle.click();
    ui.replace().focus();
    handle.applyDocument({ ...seed, canWrite: false, docVersion: 3, epochGeneration: 1 });
    expect(toggle.hidden).toBe(true);
    expect(ui.replaceRow.hidden).toBe(true);
    expect(view.root.activeElement).toBe(ui.find);
  });

  describe("Alt+Enter selects every match of the query", () => {
    const cases = [
      ["a case-insensitive query", "foo Foo x foobar", "foo", null, ["foo", "Foo", "foo"]],
      ["a regexp query", "f1 f2 g3", "f\\d", "Use regular expression", ["f1", "f2"]],
    ] as const;
    for (const [name, doc, search, option, expected] of cases) {
      for (const field of ["find", "replace"] as const) {
        it(`${name}, from the ${field} field`, () => {
          const { view, ui } = open(doc, search);
          if (option) {
            ui.button(option).click();
          }
          ui.button("Toggle replace").click();
          type(ui.replace(), "X");
          const target = field === "find" ? ui.find : ui.replace();
          target.focus();
          const event = enter(target, { altKey: true });
          expect(event.defaultPrevented).toBe(true);
          // Neither find next (one range) nor replace (a changed document).
          expect(selected(view)).toEqual(expected);
          expect(view.state.sliceDoc()).toBe(doc);
          // Ready to type over all of them.
          expect(view.root.activeElement).toBe(view.contentDOM);
        });
      }
    }

    const notice = (ui: ReturnType<typeof widget>) =>
      ui.dom.querySelector('.quoll-find-notice[role="status"]')?.textContent;

    it("selects 1,000 matches without a notice", () => {
      const { view, ui } = open("e ".repeat(1000), "e");
      enter(ui.find, { altKey: true });
      expect(view.state.selection.ranges).toHaveLength(1000);
      expect(notice(ui)).toBe("");
    });

    it("says so when 1,001 matches are over the limit, until something changes", () => {
      const { view, ui } = open("e ".repeat(1001), "e");
      for (const change of [
        () => type(ui.find, ui.find.value === "e" ? "E" : "e"),
        () => view.dispatch({ changes: { from: 0, insert: "e" } }),
        () => view.dispatch({ selection: { anchor: 3 } }),
      ]) {
        enter(ui.find, { altKey: true });
        expect(view.state.selection.ranges).toHaveLength(1);
        expect(notice(ui)).toBe("Too many matches to select (limit: 1,000)");
        // The only place a very narrow widget shows the text.
        expect(ui.find.title).toBe(notice(ui));
        expect(view.root.activeElement).toBe(ui.find);
        change();
        expect(notice(ui)).toBe("");
        expect(ui.find.title).toBe("");
      }
    });

    it("stays in the widget when nothing matches", () => {
      const { view, ui } = open("foo", "zzz");
      enter(ui.find, { altKey: true });
      expect(main(view)).toEqual([0, 0]);
      expect(view.root.activeElement).toBe(ui.find);
      expect(notice(ui)).toBe("");
    });
  });

  describe("replace chord", () => {
    // happy-dom is not a Mac, so this is the Windows / Linux half. The macOS
    // half runs in test/webview-browser/find-widget.browser.test.ts.
    const ctrlH = (target: HTMLElement) => press(target, "h", { keyCode: 72, ctrlKey: true });

    it("Ctrl+H opens the widget with the replace row, on Find when nothing is selected", () => {
      const { view } = mount("foo", true);
      expect(ctrlH(view.contentDOM).defaultPrevented).toBe(true);
      const ui = widget(view);
      expect(ui.replaceRow.hidden).toBe(false);
      expect(view.root.activeElement).toBe(ui.find);
      expect(view.state.sliceDoc()).toBe("foo");
    });

    it("goes to Replace when the selection or the Find field already supplies the term", () => {
      const { view } = mount("foo bar", true);
      view.dispatch({ selection: { anchor: 0, head: 3 } });
      ctrlH(view.contentDOM);
      const ui = widget(view);
      expect(ui.find.value).toBe("foo");
      expect(view.root.activeElement).toBe(ui.replace());
      ui.find.focus();
      ctrlH(ui.find);
      expect(view.root.activeElement).toBe(ui.replace());
    });

    // CodeMirror's openSearchPanel rebuilds the query from the selection and
    // forgets the replacement; a Replace all after that would delete matches.
    const opened = () => {
      const m = open("f1 f2 f3", "f\\d");
      m.ui.button("Use regular expression").click();
      m.ui.button("Toggle replace").click();
      type(m.ui.replace(), "bar");
      enter(m.ui.find);
      expect(selected(m.view)).toEqual(["f1"]);
      return m;
    };
    const ctrlF = (target: HTMLElement) => press(target, "f", { keyCode: 70, ctrlKey: true });

    for (const [name, chord, field] of [
      ["Ctrl+H", ctrlH, "Replace"],
      ["Ctrl+F", ctrlF, "Find"],
    ] as const) {
      it(`${name} inside the widget keeps the whole query`, () => {
        for (const from of ["Replace", "Next match"]) {
          const { view, ui } = opened();
          ui.button(from).focus();
          chord(ui.button(from));
          expect(getSearchQuery(view.state)).toMatchObject({
            search: "f\\d",
            replace: "bar",
            regexp: true,
          });
          expect(ui.replaceRow.hidden).toBe(false);
          expect(view.root.activeElement).toBe(ui.button(field));
        }
      });

      it(`${name} from the document takes the selected term but keeps the replacement`, () => {
        const { view, ui } = opened();
        view.focus();
        chord(view.contentDOM);
        expect(ui.find.value).toBe("f1");
        expect(ui.replace().value).toBe("bar");
        ui.button("Replace all").click();
        expect(view.state.sliceDoc()).toBe("bar f2 f3");
      });
    }

    it("a command that falls back to opening the panel keeps the replacement", () => {
      for (const run of [
        (ui: ReturnType<typeof widget>) => enter(ui.replace()),
        (ui: ReturnType<typeof widget>) => press(ui.replace(), "F3", { keyCode: 114 }),
        (ui: ReturnType<typeof widget>) => ui.button("Replace all").click(),
        (ui: ReturnType<typeof widget>) => ui.button("Next match").click(),
      ]) {
        const { view, ui } = opened();
        type(ui.find, "(");
        ui.replace().focus();
        run(ui);
        expect(getSearchQuery(view.state).replace).toBe("bar");
        expect(view.state.sliceDoc()).toBe("f1 f2 f3");
      }
    });

    it("opens Find alone while read-only", () => {
      const { view } = mount("foo", false);
      ctrlH(view.contentDOM);
      const ui = widget(view);
      expect(ui.replaceRow.hidden).toBe(true);
      expect(view.root.activeElement).toBe(ui.find);
    });
  });

  describe("match count", () => {
    it("shows the position once the selection is a match", () => {
      const { view, ui } = open("foo Foo foo", "foo");
      expect(ui.count()).toBe("? of 3");
      enter(ui.find);
      enter(ui.find);
      expect(ui.count()).toBe("2 of 3");
      view.dispatch({ selection: { anchor: 1 } });
      expect(ui.count()).toBe("? of 3");
    });

    it("follows the options, the document and an emptied field", () => {
      const { view, ui } = open("foo Foo food", "foo");
      ui.button("Match case").click();
      expect(ui.count()).toBe("? of 2");
      ui.button("Match whole word").click();
      expect(ui.count()).toBe("? of 1");
      view.dispatch({ changes: { from: 0, insert: "foo " } });
      expect(ui.count()).toBe("? of 2");
      type(ui.find, "zzz");
      expect(ui.count()).toBe("No results");
      type(ui.find, "");
      expect(ui.count()).toBe("No results");
    });

    it("counts a long document outside the keystroke, and agrees with replace-all's matches", async () => {
      // 17 does not divide the scan's window: a match straddling a window edge
      // must be counted once, and must shift the matches that follow it.
      const { view, ui } = open("a".repeat(200_001));
      type(ui.find, "a".repeat(17));
      expect(ui.count()).not.toMatch(/11764/);
      await vi.waitFor(() => expect(ui.count()).toBe("? of 11764"));
      view.dispatch({ selection: { anchor: 199_971, head: 199_988 } });
      expect(ui.count()).toBe("11764 of 11764");
    });

    it("a superseded count never overwrites the current query's", async () => {
      // "zzz" has to scan everything; "foo" stops early at the cap. Left
      // running, the older scan would finish last and publish "No results".
      const { ui } = open("foo ".repeat(200_000));
      type(ui.find, "zzz");
      type(ui.find, "foo");
      await vi.waitFor(() => expect(ui.count()).toBe("? of 19999+"));
      await new Promise((r) => setTimeout(r, 300));
      expect(ui.count()).toBe("? of 19999+");
    });

    it("closing the widget drops a pending count", async () => {
      const { ui } = open("foo ".repeat(50_000));
      type(ui.find, "foo");
      ui.button("Close").click();
      await new Promise((r) => setTimeout(r, 150));
      expect(ui.count()).toBe("No results");
    });

    // The count must promise exactly what Replace all then does, zero-width
    // matches included.
    for (const doc of ["", "\n", "a\n\nb", "a\n\n"]) {
      for (const pattern of ["^$", "^", "$", "x*", "[^b]*"]) {
        it(`counts what Replace all replaces: /${pattern}/ in ${JSON.stringify(doc)}`, () => {
          const { view, ui } = open(doc, pattern);
          ui.button("Use regular expression").click();
          type(ui.replace(), "#");
          const counted = Number(/ of (\d+)$/.exec(ui.count() ?? "")?.[1] ?? 0);
          ui.button("Replace all").click();
          expect(counted).toBe(view.state.sliceDoc().split("#").length - 1);
        });
      }
    }

    it("stops at the cap and says so", async () => {
      const { view, ui } = open("e ".repeat(30_000), "e");
      await vi.waitFor(() => expect(ui.count()).toBe("? of 19999+"));
      enter(ui.find);
      expect(ui.count()).toBe("1 of 19999+");
      view.dispatch({ selection: { anchor: 59_998, head: 59_999 } });
      expect(ui.count()).toBe("? of 19999+");
    });
  });

  it("reports an invalid regular expression on the Find field", () => {
    const pattern = "[";
    const { ui } = open("foo", pattern);
    ui.button("Use regular expression").click();
    expect(ui.find.getAttribute("aria-invalid")).toBe("true");
    const message = ui.dom.querySelector(`#${ui.find.getAttribute("aria-describedby")}`);
    // Without a translation the browser's own reason shows, word for word.
    let reason = "";
    try {
      new RegExp(pattern, "gmu");
    } catch (err) {
      reason = (err as Error).message;
    }
    expect(reason).toMatch(/regular expression/i);
    expect(message?.textContent).toBe(reason);
    expect(ui.find.title).toBe(message?.textContent);
    expect(ui.count()).toBe("No results");
    type(ui.find, "[f]");
    expect(ui.find.hasAttribute("aria-invalid")).toBe(false);
    expect(ui.find.hasAttribute("aria-describedby")).toBe(false);
    expect(ui.find.title).toBe("");
    expect(ui.count()).toBe("? of 1");
  });
});
