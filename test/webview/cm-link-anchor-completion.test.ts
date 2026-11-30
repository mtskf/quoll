// @vitest-environment happy-dom
import {
  acceptCompletion,
  CompletionContext,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import {
  linkAnchorCompletionSource,
  quollLinkAnchorCompletion,
} from "../../src/webview/cm/link-anchor-completion.js";
import { headingSlugs } from "../../src/webview/cm/link-resolve.js";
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

describe("linkAnchorCompletionSource", () => {
  it("offers the document's heading slugs at the end of an open destination", async () => {
    const state = stateOf("# Intro\n\n# Notes\n\n# Notes\n\nsee [x](#");
    const pos = state.doc.length;
    const result = await linkAnchorCompletionSource(new CompletionContext(state, pos, false));
    expect(result?.from).toBe(pos);
    expect(result?.options).toEqual(
      headingSlugs(state, fullTree(state)).map((label) => ({ label, type: "heading" }))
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
    expect(result?.options).toEqual([{ label: "notes", type: "heading" }]);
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
  const view = new EditorView({
    extensions: [quollMarkdownLanguage(), history(), quollLinkAnchorCompletion()],
    parent: document.body,
  });
  try {
    view.dispatch({
      changes: { from: 0, insert: before },
      selection: { anchor: before.length },
      userEvent: "input.type",
    });
    expect(completionStatus(view.state)).toBe("pending");
    settledView(view);
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"), { timeout: 2000 });
    // CodeMirror briefly suppresses acceptance after opening the popup.
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    expect(view.state.doc.toString()).toBe("# Intro\n\nsee [x](#intro");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
  } finally {
    view.destroy();
  }
});
