// @vitest-environment happy-dom

import { insertNewline, undo } from "@codemirror/commands";
import { replaceAll, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFenceLanguage } from "../../src/webview/cm/fenced-code/fenced-code-language-command.js";
import type { OpenLineOffset } from "../../src/webview/cm/fenced-code/fenced-code-node.js";
import { revealFrontmatterAt } from "../../src/webview/cm/frontmatter/reveal-state.js";
import { type EditorHandle, mountEditor } from "../../src/webview/editor.js";
import { type Action, initialState, reducer, type WebviewState } from "../../src/webview/state.js";

const postMessage = vi.fn();
vi.mock("../../src/webview/host.js", () => ({
  getHost: () => ({ postMessage }),
  readPersistedState: () => ({}),
  patchPersistedState: () => {},
}));

let handle: EditorHandle | null = null;

afterEach(() => {
  handle?.dispose();
  handle = null;
  document.body.textContent = "";
  postMessage.mockReset();
  vi.useRealTimers();
});

const posts = (type: string) =>
  postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type);

function mountPage({ canWrite = true, content = "seed" } = {}) {
  let state: WebviewState = { ...initialState, ready: true, canWrite, docVersion: 1 };
  const dispatch = (action: Action) => {
    const next = reducer(state, action);
    if (next !== state) {
      state = next;
      editor.onReducerCommit(state.editInFlight);
    }
  };
  const editor = mountEditor({
    parent: document.body,
    nonce: "test",
    getState: () => state,
    dispatch,
  });
  handle = editor;
  const view = EditorView.findFromDOM(document.querySelector(".quoll-editor") as HTMLElement);
  if (!view) {
    throw new Error("EditorView not found");
  }
  const seed = (text: string, docVersion: number) =>
    editor.applyDocument({
      ...{ content: text, eol: "\n", canWrite, docVersion },
      ...{ externalEpoch: 0, epochGeneration: 1, settledEditId: 0 },
    });
  seed(content, 1);
  return {
    editor,
    view,
    seed,
    text: () => view.state.doc.toString(),
    type: (insert: string) =>
      view.dispatch({ changes: { from: 0, insert }, userEvent: "input.type" }),
    hostLost: (hostLost: boolean) => dispatch({ type: "host-lost", hostLost }),
  };
}

describe("a page whose host is lost", () => {
  it("takes no input, but keeps the caret, the selection and the focus", () => {
    const { view, text, type, hostLost } = mountPage();
    hostLost(true);
    type("x");
    insertNewline(view);
    expect(text()).toBe("seed");
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(true);
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    expect(view.state.selection.main.to).toBe(4);
  });

  it("refuses paste, replace and undo as well", () => {
    const { view, text, type, hostLost } = mountPage();
    type("x");
    hostLost(true);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: { getData: () => "pasted", items: [], files: [], types: ["text/plain"] },
    });
    view.contentDOM.dispatchEvent(paste);
    view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: "seed", replace: "y" })),
    });
    replaceAll(view);
    // History dispatches past the transaction filters, so it is its own path.
    undo(view);
    expect(text()).toBe("xseed");
  });

  it("refuses the widgets that write", () => {
    const content = "text\n\n- [ ] task\n\n```js\nlet a;\n```\n";
    const { view, text, hostLost } = mountPage({ content });
    const pressCheckbox = () =>
      document
        .querySelector("[role=checkbox]")
        ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    hostLost(true);
    pressCheckbox();
    setFenceLanguage(view, content.indexOf("```js") as OpenLineOffset, "css");
    expect(text()).toBe(content);
    hostLost(false);
    pressCheckbox();
    expect(text()).toContain("[x] task");
  });

  it("still follows the host's document", () => {
    const { seed, text, hostLost } = mountPage();
    hostLost(true);
    seed("changed", 2);
    expect(text()).toBe("changed");
  });

  it("keeps and sends what was typed in the debounce before the pause", () => {
    vi.useFakeTimers();
    const { type, hostLost, editor } = mountPage();
    type("x");
    hostLost(true);
    expect(editor.unsavedTexts()).toEqual(["xseed"]);
    vi.advanceTimersByTime(300);
    expect(posts("edit").map((m) => m.content)).toEqual(["xseed"]);
  });

  it("returns at once from a switch request, without a post or a lock of its own", async () => {
    const { editor, type, text, hostLost } = mountPage();
    hostLost(true);
    await editor.requestSwitch();
    expect(posts("switch-to-text")).toEqual([]);
    hostLost(false);
    type("x");
    expect(text()).toBe("xseed");
    editor.flushPending();
  });

  it("is not released by a switch that the host gave up", async () => {
    const { editor, type, text, hostLost } = mountPage();
    await editor.requestSwitch();
    expect(posts("switch-to-text")).toHaveLength(1);
    hostLost(true);
    editor.abortSwitch();
    type("x");
    expect(text()).toBe("seed");
  });

  it("takes input and undo again once the host is back", () => {
    const { view, type, text, hostLost } = mountPage();
    hostLost(true);
    hostLost(false);
    expect(view.state.readOnly).toBe(false);
    type("x");
    expect(text()).toBe("xseed");
    undo(view);
    expect(text()).toBe("seed");
  });

  it("leaves frontmatter open where the user was editing it", () => {
    const { view, text, hostLost } = mountPage({ content: "---\ntitle: a\n---\n\ntext\n" });
    const caret = "---\ntitle: a".length;
    const typeAtCaret = () => view.dispatch(view.state.replaceSelection("x"));
    const isOpen = () => document.querySelector(".cm-content")?.textContent?.includes("---");
    revealFrontmatterAt(view, caret);
    hostLost(true);
    expect(isOpen()).toBe(true);
    typeAtCaret();
    expect(text()).toContain("title: a\n");
    hostLost(false);
    typeAtCaret();
    expect(text()).toContain("title: ax\n");
  });

  it("shows the header bars of its code blocks only while they work", () => {
    const { hostLost } = mountPage({ content: "text\n\n```js\nlet a;\n```\n" });
    const headers = () => document.querySelectorAll(".quoll-fenced-code-has-language").length;
    expect(headers()).toBeGreaterThan(0);
    hostLost(true); // changes readOnly, and nothing else
    expect(headers()).toBe(0);
    hostLost(false);
    expect(headers()).toBeGreaterThan(0);
  });

  it("leaves a read-only document read-only afterwards", () => {
    const { view, hostLost } = mountPage({ canWrite: false });
    hostLost(true);
    hostLost(false);
    expect(view.state.readOnly).toBe(true);
  });
});
