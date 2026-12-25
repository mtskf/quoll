import { EditorSelection, type Extension, type Line, Prec, type Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  layer,
  RectangleMarker,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

// The browser paints one selection, so with several cursors only the main one
// shows. This paints the others and leaves the main one native. CodeMirror's
// drawSelection() would replace the native one too, and its fill sits behind the
// text, where code backgrounds hide it.

const fill = Decoration.mark({ class: "quoll-secondary-selection" });

/** The visible parts of every non-empty range except the main one. */
function visibleSpans(view: EditorView): { from: number; to: number }[] {
  const { main, ranges } = view.state.selection;
  return ranges.flatMap((range) =>
    range === main || range.empty
      ? []
      : view.visibleRanges
          .map(({ from, to }) => ({
            from: Math.max(range.from, from),
            to: Math.min(range.to, to),
          }))
          .filter(({ from, to }) => from < to)
  );
}

function buildFills(view: EditorView): DecorationSet {
  return Decoration.set(
    visibleSpans(view).map(({ from, to }): Range<Decoration> => fill.range(from, to))
  );
}

const fills = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildFills(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildFills(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations }
);

// The layers keep pixel positions, and a font change moves text without CodeMirror
// reporting new geometry. Redrawing measures nothing for a single selection.
const redrawAlways = () => true;

// CodeMirror's own cursor classes bring its blinking, its hiding while the
// editor is unfocused, and the caret colour from cm/theme.ts.
const carets = layer({
  above: true,
  class: "cm-cursorLayer",
  update: redrawAlways,
  markers(view) {
    const { main, ranges } = view.state.selection;
    const { from, to } = view.viewport;
    return ranges
      .filter((r) => r !== main && r.empty && r.head >= from && r.head <= to)
      .flatMap((range) => RectangleMarker.forRange(view, "cm-cursor cm-cursor-secondary", range));
  },
});

// Right-to-left scripts and direction marks. CodeMirror's `bidiSpans` cannot say,
// since it reports any line over 4096 characters as left to right.
const RIGHT_TO_LEFT =
  /[\u0590-\u08ff\u200f\u202b\u202e\u2067\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/** How far right of the end of `line` the text of that visual row reaches. The
 *  end is not the rightmost point when the row has right-to-left text. */
function textPastLineEnd(view: EditorView, line: Line): number {
  const end = view.coordsAtPos(line.to, -1);
  if (!end || !RIGHT_TO_LEFT.test(line.text)) {
    return 0;
  }
  let { right } = end;
  for (let pos = line.to - 1; pos >= line.from; pos--) {
    const char = view.coordsForChar(pos);
    if (char && char.bottom < (end.top + end.bottom) / 2) {
      break; // the row above
    }
    right = Math.max(right, char?.right ?? right);
  }
  return right - end.left;
}

/** A band where a selected line break is, as the native selection has. Without
 *  it a selected blank line would show nothing at all. */
function lineBreakBands(view: EditorView): RectangleMarker[] {
  const { doc } = view.state;
  const bands: RectangleMarker[] = [];
  for (const { from, to } of visibleSpans(view)) {
    for (let line = doc.lineAt(from); line.to < to; line = doc.line(line.number + 1)) {
      const { node } = view.domAtPos(line.to);
      const element = node instanceof Element ? node : node.parentElement;
      if (!element) {
        continue;
      }
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      const end = EditorSelection.cursor(line.to, -1);
      for (const { left, top, height } of RectangleMarker.forRange(view, "", end)) {
        bands.push(
          new RectangleMarker(
            "quoll-secondary-line-break",
            left + textPastLineEnd(view, line),
            top - (lineHeight - height) / 2,
            null,
            lineHeight
          )
        );
      }
    }
  }
  return bands;
}

const lineBreaks = layer({
  above: true,
  class: "quoll-secondary-line-breaks",
  update: redrawAlways,
  markers: lineBreakBands,
});

const WINDOW_FOCUSED = "data-quoll-window-focused";

// The browser greys its selection when the whole webview loses focus, not when
// focus moves to a button in it or when a read-only document cannot take focus.
// So the fill follows the window, where CodeMirror's `.cm-focused` would not.
const windowFocus = ViewPlugin.define((view) => {
  const { ownerDocument } = view.dom;
  const win = ownerDocument.defaultView;
  const set = (focused: boolean) => view.dom.toggleAttribute(WINDOW_FOCUSED, focused);
  const onFocus = () => set(true);
  const onBlur = () => set(false);
  set(ownerDocument.hasFocus());
  win?.addEventListener("focus", onFocus);
  win?.addEventListener("blur", onBlur);
  return {
    destroy() {
      win?.removeEventListener("focus", onFocus);
      win?.removeEventListener("blur", onBlur);
      set(false);
    },
  };
});

// Off macOS the browser also recolours the selected text, since `Highlight` can be
// a strong colour there; on macOS it leaves the text as it is.
const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

// The property carries the colour past the !important reset in styles.css.
const selectedText = { color: "HighlightText", "--quoll-ink-override": "HighlightText" };

const theme = EditorView.theme({
  // The colours the browser paints the main selection with: `Highlight`, and
  // while the window is unfocused a grey that CSS has no name for (measured in
  // Chromium).
  "&": { "--quoll-secondary-selection-fill": "rgb(197 197 197 / 0.6)" },
  [`&[${WINDOW_FOCUSED}]`]: { "--quoll-secondary-selection-fill": "Highlight" },
  // The fill is one line box high, centred, whatever the font's own height; the
  // padding only makes room for it. Whole pixels: a fractional padding moves the
  // text by a pixel. Chromium 124 has no round(), so there the fill is lower.
  ".quoll-secondary-selection": {
    background:
      "linear-gradient(var(--quoll-secondary-selection-fill) 0 0) center / 100% 1lh repeat-x",
    paddingBlock: "round(up, (1lh - 1em) / 2, 1px)",
  },
  [`&[${WINDOW_FOCUSED}] .quoll-secondary-selection`]: IS_MAC ? {} : selectedText,
  ".quoll-secondary-line-breaks": { pointerEvents: "none" },
  ".quoll-secondary-line-break": {
    backgroundColor: "var(--quoll-secondary-selection-fill)",
    width: "0.3em",
  },
  // Forced colours (Windows contrast themes) drop gradients and replace colours.
  // Set on the elements: a "&" key inside an at-rule compiles to nothing.
  "@media (forced-colors: active)": {
    ".quoll-secondary-selection, .quoll-secondary-line-break": {
      forcedColorAdjust: "none",
      "--quoll-secondary-selection-fill": "Highlight",
    },
    ".quoll-secondary-selection": selectedText,
  },
});

// Highest precedence makes the mark the innermost element, so it paints over the
// backgrounds of inline code and highlights.
export const quollSecondarySelections: Extension = [
  Prec.highest(fills),
  carets,
  lineBreaks,
  windowFocus,
  theme,
];
