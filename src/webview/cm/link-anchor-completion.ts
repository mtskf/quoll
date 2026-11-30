// Complete same-document anchors with the slugs the link resolver uses.
// The closing label mark identifies links even before the destination has
// a closing parenthesis and the parser can assign it a URL node.

import {
  autocompletion,
  type Completion,
  type CompletionSource,
  pickedCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { findHeadingBySlug, headingSlugs, linkDestination } from "./link-resolve.js";

// User-initiated like the click path, with a smaller budget for typing.
// A partial tree still gives a correct prefix of the slug list.
const COMPLETION_PARSE_BUDGET_MS = 100;

function linkAt(tree: ReturnType<typeof syntaxTree>, hashPos: number) {
  const mark = tree.resolveInner(hashPos - 1, -1);
  const link = mark.parent;
  return mark.name === "LinkMark" && mark.from === hashPos - 2 && link?.name === "Link"
    ? link
    : null;
}

function applyHeadingCompletion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number
) {
  const { state } = view;
  // The popup may stay open after a read-only transition, and mouse acceptance
  // bypasses the keyboard guard. Check the current state when applying.
  if (state.readOnly) {
    return;
  }

  const tree =
    ensureSyntaxTree(state, state.doc.length, COMPLETION_PARSE_BUDGET_MS) ?? syntaxTree(state);
  const link = linkAt(tree, from - 1);
  const { label } = completion;
  if (link === null || findHeadingBySlug(state, tree, label) === null) {
    return;
  }

  const destination = linkDestination(link, state.doc);
  const end = destination && destination.from <= to && to <= destination.to ? destination.to : to;
  const changes = state.changes({ from, to: end, insert: label });
  const { ranges, mainIndex } = state.selection;
  const selection = EditorSelection.create(
    ranges.map((range, index) =>
      index === mainIndex ? EditorSelection.cursor(from + label.length) : range.map(changes)
    ),
    mainIndex
  );
  view.dispatch({
    changes,
    selection,
    userEvent: "input.complete",
    annotations: pickedCompletion.of(completion),
    scrollIntoView: true,
  });
}

export const linkAnchorCompletionSource: CompletionSource = (context) => {
  const { state } = context;
  if (state.readOnly) {
    return null;
  }
  const match = context.matchBefore(/\]\(#[^\s()]*/);
  if (match === null) {
    return null;
  }
  const link = linkAt(syntaxTree(state), match.from + 2);
  if (link === null) {
    return null;
  }
  // An unfinished destination still contributes text to its ATX heading's slug.
  // Wait for the closing parenthesis to make that slug stable.
  for (let node = link.parent; node !== null; node = node.parent) {
    if (/^ATXHeading\d$/.test(node.name) && !linkDestination(link, state.doc)) {
      return null;
    }
  }
  const tree =
    ensureSyntaxTree(state, state.doc.length, COMPLETION_PARSE_BUDGET_MS) ?? syntaxTree(state);
  const slugs = headingSlugs(state, tree);
  if (slugs.length === 0) {
    return null;
  }
  return {
    from: match.from + 3,
    options: slugs.map((label) => ({ label, type: "heading", apply: applyHeadingCompletion })),
  };
};

// CodeMirror's base styles are unlayered, so style the tooltip with a CM theme.
const theme = EditorView.theme({
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor:
      "var(--vscode-editorSuggestWidget-background, var(--vscode-editor-background))",
    color: "var(--vscode-editorSuggestWidget-foreground, var(--vscode-editor-foreground))",
    border:
      "1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-editorWidget-border, transparent))",
    "& > ul": {
      fontFamily: "var(--vscode-editor-font-family)",
    },
    "& > ul > li[aria-selected]": {
      backgroundColor:
        "var(--vscode-editorSuggestWidget-selectedBackground, var(--vscode-editor-selectionBackground))",
      color:
        "var(--vscode-editorSuggestWidget-selectedForeground, var(--vscode-editor-foreground))",
    },
  },
});

export function quollLinkAnchorCompletion(): Extension {
  return [autocompletion({ override: [linkAnchorCompletionSource], icons: false }), theme];
}
