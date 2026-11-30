// Offer same-document slugs that a click on the closed link would resolve.
// The closing label mark identifies unfinished links so completion can check
// them against a provisionally closed document without editing the view.

import {
  autocompletion,
  type Completion,
  type CompletionSource,
  pickedCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { headingSlugs, linkDestination, resolveLinkTarget } from "./link-resolve.js";
import { classifyLinkTarget } from "./link-target.js";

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

function fragmentEnd(state: EditorState, link: SyntaxNode, to: number): number {
  const destination = linkDestination(link, state.doc);
  if (destination !== null) {
    return destination.from <= to && to <= destination.to ? destination.to : to;
  }
  // Match the output alphabet of slugifyHeadingText in headings.ts.
  const tail = state.sliceDoc(to, state.doc.lineAt(to).to);
  return to + (tail.match(/^[\p{L}\p{N}\p{M}_-]*/u)?.[0].length ?? 0);
}

function resolvableSlugs(state: EditorState, link: SyntaxNode, end: number): string[] {
  // An unfinished destination counts as heading text until the closing paren
  // is present, which can change the heading's slug and later duplicate suffixes.
  const probe =
    linkDestination(link, state.doc) === null
      ? state.update({ changes: { from: end, insert: ")" } }).state
      : state;
  const tree =
    ensureSyntaxTree(probe, probe.doc.length, COMPLETION_PARSE_BUDGET_MS) ?? syntaxTree(probe);
  // Slugs contain only letters, numbers, marks, underscores and hyphens,
  // so the destination needs no decoding before classification.
  return headingSlugs(probe, tree).filter(
    (slug) =>
      resolveLinkTarget(probe, tree, classifyLinkTarget(`#${slug}`), "viewport-only").kind ===
      "scroll"
  );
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

  const link = linkAt(syntaxTree(state), from - 1);
  if (link === null) {
    return;
  }

  const end = fragmentEnd(state, link, to);
  const { label } = completion;
  if (!resolvableSlugs(state, link, end).includes(label)) {
    return;
  }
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
  const end = fragmentEnd(state, link, context.pos);
  const slugs = resolvableSlugs(state, link, end);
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
