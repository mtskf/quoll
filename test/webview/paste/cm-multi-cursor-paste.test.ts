// @vitest-environment happy-dom
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { frontmatterBlockField } from "../../../src/webview/cm/frontmatter/index.js";
import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";
import { createClipboardPaste } from "../../../src/webview/cm/paste/clipboard-paste.js";
import { type ClipboardFlavours, firePasteAt } from "../helpers/clipboard-double.js";

const views: EditorView[] = [];
afterEach(() => {
  views.forEach((view) => {
    view.destroy();
  });
  views.length = 0;
  vi.restoreAllMocks();
});

type Range = readonly [anchor: number, head: number];

function mount(
  doc: string,
  ranges: readonly Range[],
  options: { readOnly?: boolean; canWrite?: boolean; extensions?: Extension } = {}
) {
  const post = vi.fn();
  const onFailure = vi.fn();
  const paste = createClipboardPaste({
    canWrite: () => options.canWrite ?? true,
    post,
    onFailure,
  });
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(
        ranges.map(([anchor, head]) => EditorSelection.range(anchor, head))
      ),
      extensions: [
        quollMarkdownLanguage(),
        history(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(options.readOnly ?? false),
        paste.extension,
        options.extensions ?? [],
      ],
    }),
  });
  Object.defineProperty(view, "hasFocus", { get: () => true, configurable: true });
  views.push(view);
  return { view, paste, post, onFailure };
}

type Mounted = ReturnType<typeof mount>;

const docOf = ({ view }: Mounted) => view.state.doc.toString();
const rangesOf = ({ view }: Mounted) =>
  view.state.selection.ranges.map((range) => [range.anchor, range.head]);

const LINE_ENDS: readonly Range[] = [
  [3, 3],
  [7, 7],
];

/** The two paste entry points; the HTML flavour is what used to route Cmd+V to one range. */
const ENTRY_POINTS: [string, (mounted: Mounted, text: string) => void][] = [
  ["plain", ({ view, paste }, text) => paste.pastePlain(view, text)],
  [
    "HTML-carrying",
    ({ view }, text) =>
      firePasteAt(view.contentDOM, { text, html: `<p><strong>${text}</strong></p>` }),
  ],
];

describe.each(ENTRY_POINTS)("%s paste with two cursors", (_name, run) => {
  it("inserts at both cursors and keeps both", () => {
    const mounted = mount("one\ntwo", LINE_ENDS);
    run(mounted, "XY");
    expect(docOf(mounted)).toBe("oneXY\ntwoXY");
    expect(rangesOf(mounted)).toEqual([
      [5, 5],
      [11, 11],
    ]);
  });

  it("hands out one line per cursor when the counts match", () => {
    const mounted = mount("one\ntwo", LINE_ENDS);
    run(mounted, "A\nBC");
    expect(docOf(mounted)).toBe("oneA\ntwoBC");
    expect(rangesOf(mounted)).toEqual([
      [4, 4],
      [10, 10],
    ]);
  });

  it("inserts the whole text at each cursor when the counts differ", () => {
    const mounted = mount("one\ntwo", LINE_ENDS);
    run(mounted, "A\nB\nC");
    expect(docOf(mounted)).toBe("oneA\nB\nC\ntwoA\nB\nC");
    expect(rangesOf(mounted)).toEqual([
      [8, 8],
      [17, 17],
    ]);
  });

  it("restores the document and both selections with one undo", () => {
    const ranges: readonly Range[] = [
      [0, 3],
      [7, 4],
    ];
    const mounted = mount("one\ntwo", ranges);
    run(mounted, "X");
    expect(docOf(mounted)).toBe("X\nX");
    expect(undo(mounted.view)).toBe(true);
    expect(docOf(mounted)).toBe("one\ntwo");
    expect(rangesOf(mounted)).toEqual(ranges);
    expect(undo(mounted.view)).toBe(false);
  });

  it.each([{ readOnly: true }, { canWrite: false }])("changes nothing when %j", (options) => {
    const mounted = mount("one\ntwo", LINE_ENDS, options);
    run(mounted, "X");
    expect(docOf(mounted)).toBe("one\ntwo");
    expect(rangesOf(mounted)).toEqual(LINE_ENDS);
  });

  it("stays its own undo step when typing follows", () => {
    const mounted = mount("one\ntwo", LINE_ENDS);
    const { view } = mounted;
    run(mounted, "X");
    view.dispatch(view.state.replaceSelection("y"), { userEvent: "input.type" });
    expect(docOf(mounted)).toBe("oneXy\ntwoXy");
    undo(view);
    expect(docOf(mounted)).toBe("oneX\ntwoX");
  });

  it("reports failure and changes nothing when collapsed frontmatter vetoes it", () => {
    const doc = "---\na: 1\n---\nBody";
    const ranges: readonly Range[] = [
      [0, 0],
      [doc.length, doc.length],
    ];
    const mounted = mount(doc, ranges, { extensions: frontmatterBlockField });
    run(mounted, "X");
    expect(docOf(mounted)).toBe(doc);
    expect(rangesOf(mounted)).toEqual(ranges);
    expect(mounted.onFailure).toHaveBeenCalledOnce();
  });

  it("reports failure when building the transaction throws", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mounted = mount("one\ntwo", LINE_ENDS, {
      extensions: EditorState.transactionFilter.of(() => {
        throw new Error("filter failed");
      }),
    });
    run(mounted, "X");
    expect(docOf(mounted)).toBe("one\ntwo");
    expect(mounted.onFailure).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });

  it("reports once and never reinserts when dispatch throws after adopting the edit", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const mounted = mount("one\ntwo", LINE_ENDS);
    const { view } = mounted;
    const dispatch = vi.spyOn(view, "dispatch").mockImplementation((...specs: unknown[]) => {
      view.update(specs as Transaction[]);
      throw new Error("listener failed");
    });
    run(mounted, "X");
    expect(docOf(mounted)).toBe("oneX\ntwoX");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(mounted.onFailure).toHaveBeenCalledOnce();
  });
});

it("a URL replaces each of two selections", () => {
  const mounted = mount("one\ntwo", [
    [0, 3],
    [4, 7],
  ]);
  const event = firePasteAt(mounted.view.contentDOM, { text: "https://a.example" });
  expect(event.defaultPrevented).toBe(true);
  expect(docOf(mounted)).toBe("https://a.example\nhttps://a.example");
  expect(rangesOf(mounted)).toEqual([
    [17, 17],
    [35, 35],
  ]);
});

it("a list fragment lands verbatim at both indented cursors", () => {
  // Both cursors sit where a single-cursor paste would re-indent the fragment.
  const mounted = mount("- a\n  - b\n  \n  more\n- c\n  - d\n  \n  more", [
    [12, 12],
    [32, 32],
  ]);
  firePasteAt(mounted.view.contentDOM, { text: "- x\n- y\n- z" });
  expect(docOf(mounted)).toBe(
    "- a\n  - b\n  - x\n- y\n- z\n  more\n- c\n  - d\n  - x\n- y\n- z\n  more"
  );
  expect(rangesOf(mounted)).toEqual([
    [23, 23],
    [54, 54],
  ]);
});

it("HTML without text reports failure and leaves both selections alone", () => {
  const ranges: readonly Range[] = [
    [0, 3],
    [4, 7],
  ];
  const mounted = mount("one\ntwo", ranges);
  firePasteAt(mounted.view.contentDOM, { html: "<p><strong>X</strong></p>" });
  expect(docOf(mounted)).toBe("one\ntwo");
  expect(rangesOf(mounted)).toEqual(ranges);
  expect(mounted.onFailure).toHaveBeenCalledOnce();
});

it("a paste carrying a File keeps converting at the main selection", async () => {
  const clipboard: ClipboardFlavours = {
    text: "X",
    html: "<p><strong>X</strong></p>",
    files: [{ type: "image/png" }],
  };
  const mounted = mount("one\ntwo", LINE_ENDS);
  firePasteAt(mounted.view.contentDOM, clipboard);
  await vi.waitFor(() => expect(mounted.post).toHaveBeenCalledTimes(1));
  mounted.paste.resolve(mounted.post.mock.calls[0][0].requestId, null);
  expect(docOf(mounted)).toBe("one\n\n**X**\n\ntwo");
});

it("an HTML table lands as its plain text at both cursors", () => {
  const mounted = mount("one\ntwo", LINE_ENDS);
  firePasteAt(mounted.view.contentDOM, {
    text: "A B",
    html: "<table><tr><th>A</th></tr><tr><td>B</td></tr></table>",
  });
  expect(docOf(mounted)).toBe("oneA B\ntwoA B");
  expect(rangesOf(mounted)).toEqual([
    [6, 6],
    [13, 13],
  ]);
});

it("a text-only paste at one cursor changes nothing when canWrite is false but the state is writable", () => {
  const mounted = mount("one", [[0, 3]], { canWrite: false });
  firePasteAt(mounted.view.contentDOM, { text: "X" });
  expect(docOf(mounted)).toBe("one");
  expect(rangesOf(mounted)).toEqual([[0, 3]]);
});

it("an empty plain paste reports failure instead of deleting both selections", () => {
  const ranges: readonly Range[] = [
    [0, 3],
    [4, 7],
  ];
  const mounted = mount("one\ntwo", ranges);
  mounted.paste.pastePlain(mounted.view, "");
  expect(docOf(mounted)).toBe("one\ntwo");
  expect(rangesOf(mounted)).toEqual(ranges);
  expect(mounted.onFailure).toHaveBeenCalledOnce();
});

it("a vetoed plain paste reports failure even when it would not change the text", () => {
  // The first range starts at the end of the collapsed block, so the edit is vetoed.
  const doc = "---\na: 1\n---\nBody\nx\nBody\n";
  const ranges: readonly Range[] = [
    [12, 18],
    [19, 25],
  ];
  const mounted = mount(doc, ranges, { extensions: frontmatterBlockField });
  expect(ranges.map(([from, to]) => doc.slice(from, to))).toEqual(["\nBody\n", "\nBody\n"]);
  mounted.paste.pastePlain(mounted.view, "\nBody\n");
  expect(docOf(mounted)).toBe(doc);
  expect(rangesOf(mounted)).toEqual(ranges);
  expect(mounted.onFailure).toHaveBeenCalledOnce();
});

it("a URL paste over two selections stays its own undo step when typing follows", () => {
  const mounted = mount("one\ntwo", [
    [0, 3],
    [4, 7],
  ]);
  const { view } = mounted;
  firePasteAt(view.contentDOM, { text: "https://a.example" });
  view.dispatch(view.state.replaceSelection("y"), { userEvent: "input.type" });
  undo(view);
  expect(docOf(mounted)).toBe("https://a.example\nhttps://a.example");
});

it("a normal paste that fails still consumes the event", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const mounted = mount("one\ntwo", [
    [0, 3],
    [4, 7],
  ]);
  vi.spyOn(mounted.view, "dispatch").mockImplementation(() => {
    throw new Error("dispatch failed");
  });
  const event = firePasteAt(mounted.view.contentDOM, { text: "https://a.example" });
  expect(event.defaultPrevented).toBe(true);
  expect(docOf(mounted)).toBe("one\ntwo");
  expect(mounted.onFailure).toHaveBeenCalledOnce();
});

/** Copy through CodeMirror's own handler, so it records a whole-line copy. */
function copyFrom(view: EditorView, carets: readonly number[]): string {
  // The handler ignores the event unless the DOM selection is inside the editor.
  document.body.append(view.dom);
  view.focus();
  setCarets(view, carets);
  let copied = "";
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      clearData: () => {},
      setData: (_type: string, value: string) => {
        copied = value;
      },
    },
  });
  view.contentDOM.dispatchEvent(event);
  return copied;
}

function setCarets(view: EditorView, carets: readonly number[]) {
  view.dispatch({
    selection: EditorSelection.create(carets.map((pos) => EditorSelection.cursor(pos))),
  });
}

it("a plain paste of one newline at two carets hands out two empty lines without a failure", () => {
  const mounted = mount("one\ntwo", LINE_ENDS);
  mounted.paste.pastePlain(mounted.view, "\n");
  expect(docOf(mounted)).toBe("one\ntwo");
  expect(rangesOf(mounted)).toEqual(LINE_ENDS);
  expect(mounted.onFailure).not.toHaveBeenCalled();
});

describe("a list fragment at several carets behaves like any text-only paste", () => {
  const LIST = "- x\n- y\n- z";

  it("undoes together with typing that follows", () => {
    const doc = "- a\n  - b\n  \n  more\n- c\n  - d\n  \n  more";
    const mounted = mount(doc, [
      [12, 12],
      [32, 32],
    ]);
    const { view } = mounted;
    firePasteAt(view.contentDOM, { text: LIST });
    view.dispatch(view.state.replaceSelection("!"), { userEvent: "input.type" });
    expect(docOf(mounted)).toContain("- z!");
    undo(view);
    expect(docOf(mounted)).toBe(doc);
  });

  it("stays silent when collapsed frontmatter vetoes it", () => {
    const doc = "---\na: 1\n---\n- a\n  \n  more";
    // Main caret on the indented blank list line, the other one in the frontmatter.
    const mounted = mount(
      doc,
      [
        [19, 19],
        [5, 5],
      ],
      { extensions: frontmatterBlockField }
    );
    const before = mounted.view.state.selection;
    firePasteAt(mounted.view.contentDOM, { text: LIST });
    expect(docOf(mounted)).toBe(doc);
    expect(mounted.view.state.selection.eq(before)).toBe(true);
    expect(mounted.onFailure).not.toHaveBeenCalled();
  });
});

describe("whole lines copied without a selection keep CodeMirror's linewise paste", () => {
  it("goes in once for two carets on one line", () => {
    const mounted = mount("one\ntwo", LINE_ENDS);
    const copied = copyFrom(mounted.view, [1]);
    expect(copied).toBe("one");
    setCarets(mounted.view, [5, 6]);
    firePasteAt(mounted.view.contentDOM, { text: copied });
    expect(docOf(mounted)).toBe("one\none\ntwo");
  });

  // The main caret sits where a single-cursor paste would re-indent the list lines.
  it("hands out copied list lines above each destination line", () => {
    const mounted = mount("- a\n  - b\n  \n  more", LINE_ENDS);
    const copied = copyFrom(mounted.view, [0, 5]);
    expect(copied).toBe("- a\n  - b");
    setCarets(mounted.view, [12, 19]);
    firePasteAt(mounted.view.contentDOM, { text: copied });
    expect(docOf(mounted)).toBe("- a\n  - b\n- a\n  \n  - b\n  more");
  });

  it("puts copied list lines in once for two carets on one list line", () => {
    const mounted = mount("- a\n- b\n- c\n  \n  more", LINE_ENDS);
    const copied = copyFrom(mounted.view, [0, 4, 8]);
    expect(copied).toBe("- a\n- b\n- c");
    // Main caret at the end of the indentation.
    setCarets(mounted.view, [14, 13]);
    firePasteAt(mounted.view.contentDOM, { text: copied });
    expect(docOf(mounted)).toBe("- a\n- b\n- c\n- a\n- b\n- c\n  \n  more");
  });
});
