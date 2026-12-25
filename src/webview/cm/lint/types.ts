import type { syntaxTree } from "@codemirror/language";
import type { ScannedLine } from "./line-scan.js";
import type { Steps } from "./steps.js";

// The Lezer tree type, derived from syntaxTree's return type rather than
// imported from @lezer/common: `@lezer/common` is a direct dep (added in PR #66
// for the lint incremental parser's `TreeFragment`), but this type is derived
// rather than imported to avoid widening the direct-dep import surface.
// Mirrors src/webview/cm/decorations/types.ts.
export type LezerTree = ReturnType<typeof syntaxTree>;

// Advisory severities only. The lint layer NEVER emits "error" and never
// blocks storage. Render/open sinks validate independently. Keeping "error" out by
// policy stops an advisory squiggle from ever reading as a write-blocking
// failure. Shaped to map 1:1 onto CodeMirror's Diagnostic so a future
// @codemirror/lint adapter is a pure rename, not a redesign.
export type LintSeverity = "warning" | "info";

// Closed union of every first-party lint rule id. Each rule stamps its
// diagnostics with one of these literals (LintDiagnostic.code below), so a
// typo, a rename, or a collision fails at COMPILE time rather than silently
// shipping an unrecognised code. This is the single source of truth: adding a
// rule means adding its id here first, then the rule's `code` literal is
// checked against it via the diagnostic's return type. NOTE the wire boundary
// (protocol.ts LintDiagnostic) deliberately keeps `code: string` — it cannot
// import this webview-internal union (the protocol module keeps zero imports)
// and re-validates `typeof code === "string"` defensively. The union lives
// here, not on-wire.
export type LintRuleCode =
  | "heading-increment"
  | "no-trailing-spaces"
  | "no-multiple-blanks"
  | "duplicate-heading-text"
  | "table-column-count"
  | "frontmatter-duplicate-key"
  | "frontmatter-malformed-line"
  // Opt-in advisory PROSE rules (gated behind quoll.lint.prose.enabled; run only
  // when the prose facet is on — see engine.ts LintOptions). All emit "info".
  | "passive-voice"
  | "filler-words"
  | "long-sentence";

// A single advisory finding over the raw Markdown text. Offsets are absolute
// UTF-16 code-unit positions into the document (CodeMirror's position space),
// so a diagnostic maps 1:1 onto a CodeMirror range.
export type LintDiagnostic = {
  readonly from: number;
  readonly to: number;
  readonly severity: LintSeverity;
  // Stable rule id, e.g. "heading-increment". Typed against the shared
  // LintRuleCode union (above) so each rule's literal is compile-checked.
  // Shown in the tooltip + asserted by tests.
  readonly code: LintRuleCode;
  readonly message: string;
  // Optional autofix descriptor (a CodeMirror ChangeSpec). Populated by
  // no-trailing-spaces and no-multiple-blanks; applied ONLY by the explicit applyLintFixAtSelection
  // command (Mod-.), which re-lints the live doc before applying — NEVER
  // automatically. The display cache (lintField) does not map this field: the
  // apply path re-lints fresh rather than trusting the cached range. Stays
  // off-wire (toWireDiagnostics never projects it).
  readonly fix?: { readonly from: number; readonly to: number; readonly insert: string };
  // Marks a finding that covers a whole line whose flagged content is empty or
  // whitespace-only — e.g. a blank line (no-multiple-blanks), where an inline mark
  // would be invisible. Such a finding is given NO in-editor decoration:
  // buildLintDecorations skips it because a filled full-line `Decoration.line` with
  // an inset left-bar is indistinguishable from a blockquote's left rule and would
  // read as a phantom blockquote. It surfaces instead via the Problems mirror, the
  // opt-in gutter dot, and the hover tooltip. CONTRACT: `from` is a line-start
  // offset; `to` is the line's content end (equal to `from` for a truly empty line,
  // the whitespace-run end for a whitespace-only line) and is INCLUSIVE in the hover
  // hit-test so the tooltip covers the whole blank line. The field mapping
  // (lintField.update) re-anchors `from` after every change and drops the diagnostic
  // if it stops being a line start (collapsing `to` to `from` for the debounce
  // window) so the gutter dot / hover stay attributed to the correct line.
  // Display-only and off-wire: `toWireDiagnostics` ignores the flag; it only steers
  // the debounce-window mapping and the hover hit-test.
  readonly wholeLine?: boolean;
};

// Input a rule sees: the raw document text plus its fully-parsed Lezer tree.
// Rules are pure — (text, tree) in, diagnostics out, no CodeMirror view, no DOM.
export type LintContext = {
  readonly text: string;
  readonly tree: LezerTree;
};

// A lint rule: a pure function from context to zero or more diagnostics, written
// as pausable steps: no stretch between two yields may grow with the document
// (see UNITS_PER_STEP in steps.ts).
export type LintRule = (ctx: LintContext) => Steps<LintDiagnostic[]>;

// Input a frontmatter rule sees: the content lines of a file-leading YAML
// frontmatter block — the lines STRICTLY BETWEEN the opener/closer `---` fences,
// each carrying its absolute `from` offset. Distinct from LintContext: the lint
// engine slices the frontmatter OFF before body rules run (frontmatter is not
// Markdown — see engine.ts), so a frontmatter rule can never be a body RULES
// member, and it needs no Lezer tree — the block is scanned by line, not parsed.
// Fence detection is done upstream (frontmatter-range.ts); the rule receives
// only content lines and classifies them. Because the block starts at document
// offset 0, the offsets a rule emits are ALREADY absolute and the engine merges
// them WITHOUT the body-rule bodyStart shift.
export type FrontmatterLintContext = {
  readonly contentLines: readonly ScannedLine[];
};

// A frontmatter lint rule: a pure function from content lines to diagnostics, in
// pausable steps like a LintRule.
export type FrontmatterLintRule = (ctx: FrontmatterLintContext) => Steps<LintDiagnostic[]>;
