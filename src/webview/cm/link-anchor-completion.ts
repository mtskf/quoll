// Complete same-document anchors with the slugs the link resolver uses.
// The closing label mark identifies links even before the destination has
// a closing parenthesis and the parser can assign it a URL node.

import { autocompletion, type CompletionSource } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { headingSlugs } from "./link-resolve.js";

// User-initiated like the click path, with a smaller budget for typing.
// A partial tree still gives a correct prefix of the slug list.
const COMPLETION_PARSE_BUDGET_MS = 100;

export const linkAnchorCompletionSource: CompletionSource = (context) => {
  const { state } = context;
  if (state.readOnly) {
    return null;
  }
  const match = context.matchBefore(/\]\(#[^\s()]*/);
  if (match === null) {
    return null;
  }
  const mark = syntaxTree(state).resolveInner(match.from + 1, -1);
  if (mark.name !== "LinkMark" || mark.from !== match.from || mark.parent?.name !== "Link") {
    return null;
  }
  const tree =
    ensureSyntaxTree(state, state.doc.length, COMPLETION_PARSE_BUDGET_MS) ?? syntaxTree(state);
  const slugs = headingSlugs(state, tree);
  if (slugs.length === 0) {
    return null;
  }
  return {
    from: match.from + 3,
    options: slugs.map((label) => ({ label, type: "heading" })),
    validFor: /^[^\s()]*$/,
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
