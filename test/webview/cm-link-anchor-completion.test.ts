// @vitest-environment happy-dom
import {
  acceptCompletion,
  CompletionContext,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import {
  linkAnchorCompletionSource,
  quollLinkAnchorCompletion,
} from "../../src/webview/cm/link-anchor-completion.js";
import { findHeadingBySlug, headingSlugs } from "../../src/webview/cm/link-resolve.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { fullTree } from "./helpers/full-tree.js";
import { settledState } from "./helpers/settled-state.js";
import { settledView } from "./helpers/settled-view.js";

function stateOf(doc: string, readOnly = false): EditorState {
  return settledState(
    EditorState.create({
      doc,
      extensions: [quollMarkdownLanguage(), EditorState.readOnly.of(readOnly)],
    })
  );
}

function mountCompletion(doc: string, selection: EditorSelection, extensions: Extension[] = []) {
  return new EditorView({
    doc,
    selection,
    extensions: [quollMarkdownLanguage(), history(), quollLinkAnchorCompletion(), ...extensions],
    parent: document.body,
  });
}

async function openCompletion(view: EditorView) {
  settledView(view);
  expect(startCompletion(view)).toBe(true);
  await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"), { timeout: 2000 });
}

async function acceptHeading(view: EditorView) {
  await openCompletion(view);
  // CodeMirror briefly suppresses keyboard acceptance after opening the popup.
  await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
}

describe("linkAnchorCompletionSource", () => {
  it("offers the document's heading slugs at the end of an open destination", async () => {
    const state = stateOf("# Intro\n\n# Notes\n\n# Notes\n\nsee [x](#");
    const pos = state.doc.length;
    const result = await linkAnchorCompletionSource(new CompletionContext(state, pos, false));
    expect(result?.from).toBe(pos);
    expect(result?.options).toEqual(
      headingSlugs(state, fullTree(state)).map((label) => ({
        label,
        type: "heading",
        apply: expect.any(Function),
      }))
    );
  });

  it.each(["", ")"])("completes a partial slug with trailing text %j", async (suffix) => {
    const prefix = "# Notes\n\nsee [x](#";
    const beforeCaret = `${prefix}no`;
    const state = stateOf(beforeCaret + suffix);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, beforeCaret.length, false)
    );
    expect(result?.from).toBe(prefix.length);
    expect(result?.options.map(({ label }) => label)).toEqual(["notes"]);
  });

  it("waits for the destination to close before offering a heading's own slug", async () => {
    const beforeCaret = "# Intro [x](#in";
    const incomplete = stateOf(beforeCaret);
    expect(
      await linkAnchorCompletionSource(new CompletionContext(incomplete, beforeCaret.length, false))
    ).toBeNull();

    const closed = stateOf(`${beforeCaret})`);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(closed, beforeCaret.length, false)
    );
    expect(result?.options.map(({ label }) => label)).toEqual(["intro-x"]);
  });

  it.each([
    ["inline code", "# Intro\n\n`[x](#", "`", false],
    ["fenced code", "# Intro\n\n```\n[x](#", "\n```", false],
    ["plain text", "# Intro\n\nsee (#", "", false],
    ["a space before the destination", "# Intro\n\n[x] (#", "", false],
    ["an image", "# Intro\n\n![x](#", "", false],
    ["a read-only document", "# Intro\n\n[x](#", "", true],
    ["a document without headings", "see [x](#", "", false],
  ])("returns null for %s", async (_label, beforeCaret, afterCaret, readOnly) => {
    const state = stateOf(beforeCaret + afterCaret, readOnly);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, beforeCaret.length, false)
    );
    expect(result).toBeNull();
  });
});

it("accepts a heading completion in a real editor and undoes it in one step", async () => {
  const before = "# Intro\n\nsee [x](#";
  const view = mountCompletion("", EditorSelection.single(0));
  try {
    view.dispatch({
      changes: { from: 0, insert: before },
      selection: { anchor: before.length },
      userEvent: "input.type",
    });
    expect(completionStatus(view.state)).toBe("pending");
    await acceptHeading(view);
    expect(view.state.doc.toString()).toBe("# Intro\n\nsee [x](#intro");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
  } finally {
    view.destroy();
  }
});

it("applies a heading completion only at the main caret", async () => {
  const before = "# Notes\n\nProse\n\nsee [x](#";
  const secondary = before.indexOf("Prose") + 3;
  const selection = EditorSelection.create(
    [EditorSelection.cursor(secondary), EditorSelection.cursor(before.length)],
    1
  );
  const view = mountCompletion(before, selection, [EditorState.allowMultipleSelections.of(true)]);
  try {
    await acceptHeading(view);
    const expected = "# Notes\n\nProse\n\nsee [x](#notes";
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection).toEqual(
      EditorSelection.create(
        [EditorSelection.cursor(secondary), EditorSelection.cursor(expected.length)],
        1
      )
    );
  } finally {
    view.destroy();
  }
});

it.each([")", ' "t")'])("replaces the complete fragment before %j", async (suffix) => {
  const prefix = "# Notes\n\nsee [x](#";
  const before = `${prefix}notes${suffix}`;
  const view = mountCompletion(before, EditorSelection.single(prefix.length + 2));
  try {
    await acceptHeading(view);
    const { state } = view;
    expect(state.doc.toString()).toBe(before);
    const slug = state.sliceDoc(prefix.length, state.selection.main.head);
    expect(findHeadingBySlug(state, fullTree(state), slug)).toBe(0);
  } finally {
    view.destroy();
  }
});

it("blocks mouse acceptance of a cached option after switching to read-only", async () => {
  const before = "# Notes\n\nsee [x](#";
  const readOnly = new Compartment();
  const view = mountCompletion(before, EditorSelection.single(before.length), [
    readOnly.of(EditorState.readOnly.of(false)),
  ]);
  try {
    await openCompletion(view);
    view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(true)) });
    expect(view.state.readOnly).toBe(true);
    const option = view.dom.querySelector(".cm-tooltip-autocomplete li[aria-selected]");
    expect(option?.textContent).toBe("notes");
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    option?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
  } finally {
    view.destroy();
  }
});
