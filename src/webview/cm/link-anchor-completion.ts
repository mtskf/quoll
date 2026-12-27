// Offer exactly the slugs that clicking the closed link would resolve.
// Check unfinished links against a provisionally closed document.
// A completion option applies only to the document it was computed from.

import {
  autocompletion,
  type Completion,
  type CompletionSource,
  pickedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { linkDestination } from "./link-destination.js";
import { headingSlugs, resolveLinkTarget } from "./link-resolve.js";
import { classifyLinkTarget } from "./link-target.js";

// User-initiated like the click path, with a smaller budget for typing.
// A partial tree still gives a correct prefix of the slug list.
const COMPLETION_PARSE_BUDGET_MS = 100;

export function linkAtDestination(tree: Tree, destinationFrom: number) {
  const mark = tree.resolveInner(destinationFrom - 1, -1);
  const link = mark.parent;
  return mark.name === "LinkMark" &&
    mark.from === destinationFrom - 2 &&
    (link?.name === "Link" || link?.name === "Image")
    ? link
    : null;
}

export function linkCompletionTree(state: EditorState, lineEnd: number): Tree {
  // The published tree may stop short of the caret. Parse through its line first.
  return ensureSyntaxTree(state, lineEnd, COMPLETION_PARSE_BUDGET_MS) ?? syntaxTree(state);
}

function fragmentEnd(state: EditorState, tree: Tree, link: SyntaxNode, to: number): number {
  const destination = linkDestination(link, state.doc);
  if (destination !== null) {
    return destination.from <= to && to <= destination.to ? destination.to : to;
  }
  // Match the output alphabet of slugifyHeadingText in headings.ts.
  const tail = state.sliceDoc(to, state.doc.lineAt(to).to);
  let end = to + (tail.match(/^[\p{L}\p{N}\p{M}_-]*/u)?.[0].length ?? 0);
  if (end > to) {
    tree.iterate({
      from: to,
      to: end,
      enter(node) {
        if (node.name === "EmphasisMark" && node.from >= to) {
          end = Math.min(end, node.from);
        }
      },
    });
  }
  return end;
}

function resolvableSlugs(state: EditorState, tree: Tree, link: SyntaxNode, end: number): string[] {
  // An unfinished destination counts as heading text until the closing paren
  // is present, which can change the heading's slug and later duplicate suffixes.
  const probe =
    linkDestination(link, state.doc) === null
      ? state.update({ changes: { from: end, insert: ")" } }).state
      : state;
  // Keep the caret-line parse when its offsets still belong to the probe.
  const full =
    ensureSyntaxTree(probe, probe.doc.length, COMPLETION_PARSE_BUDGET_MS) ??
    (probe === state ? tree : syntaxTree(probe));
  // Slugs contain only letters, numbers, marks, underscores and hyphens,
  // so the destination needs no decoding before classification.
  return headingSlugs(probe, full).flatMap((slug) => {
    const target = resolveLinkTarget(probe, full, classifyLinkTarget(`#${slug}`), "viewport-only");
    return target.kind === "scroll" ? [slug] : [];
  });
}

function applyHeadingCompletion(
  view: EditorView,
  completion: Completion,
  doc: Text,
  from: number,
  end: number
) {
  const { state } = view;
  // CodeMirror can keep options across edits outside the fragment and across
  // a read-only switch. Re-query on rejection so a null result closes the popup.
  if (state.readOnly || state.doc !== doc) {
    startCompletion(view);
    return;
  }
  const { label } = completion;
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

// Exported for tests.
export const linkAnchorCompletionSource: CompletionSource = (context) => {
  const { state, pos } = context;
  if (state.readOnly) {
    return null;
  }
  const line = state.doc.lineAt(pos);
  const match = /\]\(#[^\s()]*$/.exec(state.sliceDoc(line.from, pos));
  if (match === null) {
    return null;
  }
  const from = line.from + match.index + 3;
  const tree = linkCompletionTree(state, line.to);
  const link = linkAtDestination(tree, from - 1);
  if (link?.name !== "Link") {
    return null;
  }
  const end = fragmentEnd(state, tree, link, pos);
  const slugs = resolvableSlugs(state, tree, link, end);
  if (slugs.length === 0) {
    return null;
  }
  const { doc } = state;
  return {
    from,
    options: slugs.map(
      (slug): Completion => ({
        label: slug,
        type: "heading",
        apply: (view, completion) => applyHeadingCompletion(view, completion, doc, from, end),
      })
    ),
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

export function quollLinkCompletion(pathSource?: CompletionSource): Extension {
  const sources = pathSource
    ? [linkAnchorCompletionSource, pathSource]
    : [linkAnchorCompletionSource];
  return [autocompletion({ override: sources, icons: false }), theme];
}
