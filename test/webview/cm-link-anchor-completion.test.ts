// @vitest-environment happy-dom
import {
  acceptCompletion,
  CompletionContext,
  completionStatus,
  currentCompletions,
  selectedCompletion,
  setSelectedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import {
  linkAnchorCompletionSource,
  quollLinkCompletion,
} from "../../src/webview/cm/link-anchor-completion.js";
import {
  findHeadingBySlug,
  headingSlugs,
  resolveLinkTarget,
} from "../../src/webview/cm/link-resolve.js";
import { classifyLinkTarget } from "../../src/webview/cm/link-target.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { fullTree } from "./helpers/full-tree.js";
import { settledState } from "./helpers/settled-state.js";
import { settledView } from "./helpers/settled-view.js";

vi.mock("@codemirror/language", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codemirror/language")>();
  return { ...actual, ensureSyntaxTree: vi.fn(actual.ensureSyntaxTree) };
});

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
    extensions: [quollMarkdownLanguage(), history(), quollLinkCompletion(), ...extensions],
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
  it("offers a heading when the link is beyond the published parse frontier", async () => {
    const state = EditorState.create({
      doc: `# Notes\n\n${"Ordinary paragraph.\n\n".repeat(1000)}see [x](#`,
      extensions: [quollMarkdownLanguage()],
    });
    const pos = state.doc.length;
    expect(syntaxTree(state).length).toBeLessThan(pos);
    // The budget is a latency cap, not the behaviour under test: lift it so the
    // result cannot depend on machine load. A starved clock (every read jumps
    // past any finite budget) proves the lift holds.
    const parse = vi.mocked(ensureSyntaxTree);
    const actual =
      await vi.importActual<typeof import("@codemirror/language")>("@codemirror/language");
    parse.mockClear().mockImplementation((s, upto) => actual.ensureSyntaxTree(s, upto, Infinity));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 60_000));
    try {
      const result = await linkAnchorCompletionSource(new CompletionContext(state, pos, false));
      expect(parse).toHaveBeenNthCalledWith(1, state, state.doc.lineAt(pos).to, expect.any(Number));
      expect(result?.from).toBe(pos);
      expect(result?.options.map(({ label }) => label)).toEqual(["notes"]);
    } finally {
      clock.mockRestore();
      parse.mockReset();
    }
  });

  it("keeps headings from the caret-line parse when the full parse returns null", async () => {
    const paragraphs = "Ordinary paragraph.\n\n".repeat(1000);
    const state = EditorState.create({
      doc: `${paragraphs}# Notes\n\nsee [x](#no)\n\n${paragraphs}`,
      extensions: [quollMarkdownLanguage()],
    });
    const pos = paragraphs.length + "# Notes\n\nsee [x](#no".length;
    expect(syntaxTree(state).length).toBeLessThan(paragraphs.length);

    const parse = vi.mocked(ensureSyntaxTree);
    const actual =
      await vi.importActual<typeof import("@codemirror/language")>("@codemirror/language");
    parse.mockClear().mockImplementationOnce(actual.ensureSyntaxTree).mockReturnValueOnce(null);
    try {
      const result = await linkAnchorCompletionSource(new CompletionContext(state, pos, false));
      expect(parse).toHaveBeenNthCalledWith(1, state, state.doc.lineAt(pos).to, expect.any(Number));
      expect(parse.mock.results[0]?.value?.length).toBeGreaterThan(pos);
      expect(parse).toHaveBeenNthCalledWith(2, state, state.doc.length, expect.any(Number));
      expect(parse.mock.results[1]?.value).toBeNull();
      expect(result?.options.map(({ label }) => label)).toEqual(["notes"]);
    } finally {
      parse.mockReset();
    }
  });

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

  it("offers only the GitHub slug, not the one of earlier versions", async () => {
    const state = stateOf("# A & B\n\nsee [x](#");
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, state.doc.length, false)
    );
    expect(result?.options.map(({ label }) => label)).toEqual(["a--b"]);
  });

  it("offers completions for an unfinished link in a Setext heading", async () => {
    const beforeCaret = "# Notes\n\nSee [x](#";
    const state = stateOf(`${beforeCaret}\n---`);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, beforeCaret.length, false)
    );
    // The Setext heading being typed is itself a fragment target, as an ATX one is.
    expect(result?.options.map(({ label }) => label)).toEqual(["notes", "see-x"]);
  });

  it("offers a slug after a 248-character typed prefix", async () => {
    const slug = "a".repeat(249);
    const prefix = `# ${slug}\n\nsee [x](#`;
    const state = stateOf(prefix + slug.slice(0, -1));
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, state.doc.length, false)
    );
    expect(result?.from).toBe(prefix.length);
    expect(result?.options.map(({ label }) => label)).toEqual([slug]);
  });

  it("includes the leading hash in the click destination length limit", async () => {
    const slug = "a".repeat(8191);
    const prefix = "see [x](#\n\n";
    const state = stateOf(`${prefix}# ${slug}\n\n# ${slug}a`);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(state, prefix.indexOf("#") + 1, false)
    );
    expect(result?.options.map(({ label }) => label.length)).toEqual([8191]);
    expect(result?.options[0].label).toBe(slug);
    const target = classifyLinkTarget(`#${slug}`);
    expect(resolveLinkTarget(state, fullTree(state), target, "viewport-only")).toEqual({
      kind: "scroll",
      pos: prefix.length,
    });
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

it("preserves a secondary caret inside the replaced fragment", async () => {
  const doc = "# Notes\n\nsee [x](#notes)";
  const from = doc.indexOf("](#") + 3;
  const view = mountCompletion(
    doc,
    EditorSelection.create([EditorSelection.cursor(from + 2), EditorSelection.cursor(from + 3)]),
    [EditorState.allowMultipleSelections.of(true)]
  );
  try {
    await acceptHeading(view);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection).toEqual(
      EditorSelection.create(
        [EditorSelection.cursor(from), EditorSelection.cursor(from + "notes".length)],
        1
      )
    );
  } finally {
    view.destroy();
  }
});

it.each([
  ['see [x](#no|(tes) "title")', 'see [x](#notes "title")'],
  ["**see [x](#|**", "**see [x](#notes**"],
])("respects the destination boundary in %j", async (link, expected) => {
  const heading = "# Notes\n\n";
  const from = heading.length + link.indexOf("](#") + 3;
  const caret = heading.length + link.indexOf("|");
  const view = mountCompletion(heading + link.replace("|", ""), EditorSelection.single(caret));
  try {
    await acceptHeading(view);
    const { state } = view;
    expect(state.doc.toString()).toBe(heading + expected);
    const slug = state.sliceDoc(from, state.selection.main.head);
    expect(findHeadingBySlug(state, fullTree(state), slug)).toBe(0);
  } finally {
    view.destroy();
  }
});

it.each([
  ["# Notes\n\nsee [x](#no|tes", "# Notes\n\nsee [x](#notes|", ["notes"], "# Notes"],
  ["# Notes\n\n__see [x](#|__", "# Notes\n\n__see [x](#notes|__", ["notes"], "# Notes"],
  [
    "# Release_Notes\n\nsee [x](#release|_notes",
    "# Release_Notes\n\nsee [x](#release_notes|",
    ["release_notes"],
    "# Release_Notes",
  ],
  ["# See [x](#lat|\n\n# Later", "# See [x](#later|\n\n# Later", ["see-x", "later"], "# Later"],
  [
    "# See [x](#see-x|\n\n# See x",
    "# See [x](#see-x-1|\n\n# See x",
    ["see-x", "see-x-1"],
    "# See x",
  ],
])("completes and resolves the unfinished link in %j", async (input, expected, slugs, heading) => {
  const caret = input.indexOf("|");
  const view = mountCompletion(input.replace("|", ""), EditorSelection.single(caret));
  try {
    settledView(view);
    const result = await linkAnchorCompletionSource(
      new CompletionContext(view.state, caret, false)
    );
    expect(result?.options.map(({ label }) => label)).toEqual(slugs);
    await openCompletion(view);
    const label = slugs.at(-1);
    const index = currentCompletions(view.state).findIndex((option) => option.label === label);
    expect(index).toBeGreaterThanOrEqual(0);
    view.dispatch({ effects: setSelectedCompletion(index) });
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    expect(view.state.doc.toString()).toBe(expected.replace("|", ""));

    const closeAt = view.state.selection.main.head;
    expect(closeAt).toBe(expected.indexOf("|"));
    view.dispatch({ changes: { from: closeAt, insert: ")" } });
    const { state } = view;
    const tree = fullTree(state);
    expect(headingSlugs(state, tree)).toEqual(slugs);
    const url = tree.resolveInner(closeAt, -1);
    expect(url.name).toBe("URL");
    const target = classifyLinkTarget(state.sliceDoc(url.from, url.to));
    expect(resolveLinkTarget(state, tree, target, "viewport-only")).toEqual({
      kind: "scroll",
      pos: state.doc.toString().indexOf(heading),
    });
  } finally {
    view.destroy();
  }
});

it("refreshes an open popup after a heading edit and rejects a stale option", async () => {
  const doc = "# Intro [x](#in)";
  const from = doc.indexOf("](#") + 3;
  const view = mountCompletion(
    doc,
    EditorSelection.create(
      [EditorSelection.cursor("# Intro".length), EditorSelection.cursor(doc.length - 1)],
      1
    ),
    [EditorState.allowMultipleSelections.of(true)]
  );
  try {
    await openCompletion(view);
    const stale = selectedCompletion(view.state);
    expect(stale?.label).toBe("intro-x");
    if (typeof stale?.apply !== "function") {
      throw new Error("Expected the heading option to have an apply callback");
    }
    view.dispatch({
      ...view.state.changeByRange((range) => ({
        changes: { from: range.from, insert: "t" },
        range: EditorSelection.cursor(range.from + 1),
      })),
      userEvent: "input.type",
    });
    const beforeAccept = "# Introt [x](#int)";
    expect(view.state.doc.toString()).toBe(beforeAccept);
    const mappedFrom = from + 1;
    stale.apply(view, stale, mappedFrom, view.state.selection.main.head);
    expect(view.state.doc.toString()).toBe(beforeAccept);

    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe("introt-x"), {
      timeout: 2000,
    });
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    const { state } = view;
    expect(state.doc.toString()).toBe("# Introt [x](#introt-x)");
    const slug = state.sliceDoc(mappedFrom, state.selection.main.head);
    expect(findHeadingBySlug(state, fullTree(state), slug)).toBe(0);
  } finally {
    view.destroy();
  }
});

it("rejects a cached option after the link opener becomes prose", async () => {
  const doc = "# Notes\n\nsee [x](#no)";
  const view = mountCompletion(doc, EditorSelection.single(doc.length - 1));
  try {
    await openCompletion(view);
    const cached = selectedCompletion(view.state);
    expect(cached?.label).toBe("notes");
    const paren = doc.indexOf("(");
    view.dispatch({ changes: { from: paren, to: paren + 1, insert: " " } });
    expect(selectedCompletion(view.state)).toBe(cached);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    expect(view.state.doc.toString()).toBe("# Notes\n\nsee [x] #no)");
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull(), { timeout: 2000 });
  } finally {
    view.destroy();
  }
});

it("refreshes a cached duplicate slug after a heading with identical text is inserted", async () => {
  const doc = "see [x](#no)\n\n# Notes\n\nFirst\n\n# Notes\n\nOriginal";
  const view = mountCompletion(doc, EditorSelection.single(doc.indexOf(")")));
  try {
    await openCompletion(view);
    const index = currentCompletions(view.state).findIndex(({ label }) => label === "notes-1");
    expect(index).toBeGreaterThanOrEqual(0);
    view.dispatch({ effects: setSelectedCompletion(index) });
    const cached = selectedCompletion(view.state);
    expect(cached?.label).toBe("notes-1");

    view.dispatch({
      changes: { from: doc.lastIndexOf("# Notes"), insert: "# Notes\n\nInserted\n\n" },
    });
    const edited = "see [x](#no)\n\n# Notes\n\nFirst\n\n# Notes\n\nInserted\n\n# Notes\n\nOriginal";
    expect(view.state.doc.toString()).toBe(edited);
    expect(selectedCompletion(view.state)).toBe(cached);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    expect(view.state.doc.toString()).toBe(edited);

    await vi.waitFor(
      () => {
        expect(completionStatus(view.state)).toBe("active");
        expect(selectedCompletion(view.state)).not.toBe(cached);
        expect(currentCompletions(view.state).map(({ label }) => label)).toEqual(
          headingSlugs(view.state, fullTree(view.state))
        );
      },
      { timeout: 2000 }
    );
    const originalIndex = currentCompletions(view.state).findIndex(
      ({ label }) => label === "notes-2"
    );
    expect(originalIndex).toBeGreaterThanOrEqual(0);
    view.dispatch({ effects: setSelectedCompletion(originalIndex) });
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true), { timeout: 2000 });
    const { state } = view;
    const completed = edited.replace("#no)", "#notes-2)");
    expect(state.doc.toString()).toBe(completed);
    const tree = fullTree(state);
    const url = tree.resolveInner(state.selection.main.head, -1);
    expect(url.name).toBe("URL");
    const target = classifyLinkTarget(state.sliceDoc(url.from, url.to));
    expect(resolveLinkTarget(state, tree, target, "viewport-only")).toEqual({
      kind: "scroll",
      pos: completed.indexOf("# Notes\n\nOriginal"),
    });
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
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull(), { timeout: 2000 });
  } finally {
    view.destroy();
  }
});
