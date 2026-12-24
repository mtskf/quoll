// @vitest-environment happy-dom
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { quollMarkdownLanguage } from "../../../src/webview/cm/markdown.js";
import { createClipboardPaste } from "../../../src/webview/cm/paste/clipboard-paste.js";
import { type ClipboardFlavours, firePasteAt } from "../helpers/clipboard-double.js";

const views: EditorView[] = [];
afterEach(() => {
  views.forEach((view) => {
    view.destroy();
  });
  views.length = 0;
});

type Range = readonly [anchor: number, head: number];

function mount(
  doc: string,
  ranges: readonly Range[],
  options: { readOnly?: boolean; canWrite?: boolean } = {}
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
});

it("plain paste stays its own undo step when typing follows", () => {
  const mounted = mount("one\ntwo", LINE_ENDS);
  const { view, paste } = mounted;
  paste.pastePlain(view, "X");
  view.dispatch(view.state.replaceSelection("y"), { userEvent: "input.type" });
  expect(docOf(mounted)).toBe("oneXy\ntwoXy");
  undo(view);
  expect(docOf(mounted)).toBe("oneX\ntwoX");
});

it("a URL replaces each of two selections", () => {
  const mounted = mount("one\ntwo", [
    [0, 3],
    [4, 7],
  ]);
  firePasteAt(mounted.view.contentDOM, { text: "https://a.example" });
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
