// @vitest-environment happy-dom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isWebviewToHost,
  type LintDiagnosticWire,
  MAX_LINT_DIAGNOSTICS,
  MAX_LINT_MESSAGE_LENGTH,
  PROTOCOL_VERSION,
} from "../../../src/shared/protocol.js";
import { lintMarkdown } from "../../../src/webview/cm/lint/engine.js";
import {
  buildLintDecorations,
  diagnosticsAt,
  lintField,
  proseLintEnabled,
  quollLint,
  setLintDiagnostics,
  toWireDiagnostics,
} from "../../../src/webview/cm/lint/extension.js";
import type { LintDiagnostic } from "../../../src/webview/cm/lint/types.js";

function stateFor(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ base: markdownLanguage }), quollLint()],
  });
}

// Collect the lint underline marks the view currently contributes (via the mapped
// lintDecorationsField → EditorView.decorations facet), as {from,to,cls} tuples.
function lintMarkRanges(view: EditorView): { from: number; to: number; cls?: string }[] {
  const out: { from: number; to: number; cls?: string }[] = [];
  for (const source of view.state.facet(EditorView.decorations)) {
    const set = typeof source === "function" ? source(view) : source;
    const iter = set.iter();
    while (iter.value !== null) {
      const cls = (iter.value.spec as { class?: string }).class;
      if (cls?.startsWith("quoll-lint-mark-")) {
        out.push({ from: iter.from, to: iter.to, cls });
      }
      iter.next();
    }
  }
  return out;
}

describe("quollLint extension (state-level)", () => {
  it("computes initial diagnostics at field creation", () => {
    const diags = stateFor("# Title\n\n### Skip\n").field(lintField);
    expect(diags.some((d) => d.code === "heading-increment")).toBe(true);
  });

  it("never mutates the document (display-only, byte-identical)", () => {
    const doc = "# Title \n\n### Skip\n"; // trailing space + heading skip -> both rules
    const state = stateFor(doc);
    expect(state.sliceDoc()).toBe(doc);
    expect(state.field(lintField).length).toBeGreaterThanOrEqual(2);
  });

  it("applies the setLintDiagnostics effect to the field", () => {
    const state = stateFor("x");
    const next = state.update({
      effects: setLintDiagnostics.of([
        { from: 0, to: 1, severity: "warning", code: "no-trailing-spaces", message: "m" },
      ]),
    }).state;
    expect(next.field(lintField)).toEqual([
      { from: 0, to: 1, severity: "warning", code: "no-trailing-spaces", message: "m" },
    ]);
  });

  it("buildLintDecorations maps to severity-classed marks and sorts defensively", () => {
    // Deliberately UNSORTED + one zero-length entry that must be dropped.
    const diags: LintDiagnostic[] = [
      { from: 5, to: 9, severity: "info", code: "no-trailing-spaces", message: "n" },
      { from: 7, to: 7, severity: "warning", code: "no-trailing-spaces", message: "zero" },
      { from: 0, to: 3, severity: "warning", code: "no-trailing-spaces", message: "m" },
    ];
    const set = buildLintDecorations(diags);
    const out: { from: number; to: number; cls?: string }[] = [];
    const iter = set.iter();
    while (iter.value !== null) {
      out.push({
        from: iter.from,
        to: iter.to,
        cls: (iter.value.spec as { class?: string }).class,
      });
      iter.next();
    }
    expect(out).toEqual([
      { from: 0, to: 3, cls: "quoll-lint-mark-warning" },
      { from: 5, to: 9, cls: "quoll-lint-mark-info" },
    ]);
  });

  it("buildLintDecorations emits NO in-editor decoration for a wholeLine info diagnostic", () => {
    // A blank-line (no-multiple-blanks) info finding must not paint a full-line
    // block: a filled `Decoration.line` with an inset left-bar is indistinguishable
    // from a blockquote's left rule and would read as a phantom blockquote. The
    // finding surfaces via the Problems mirror / opt-in gutter dot / hover tooltip
    // instead. REVERT-CHECK: restoring the old `LINE_BY_SEVERITY[...].range(d.from)`
    // emission re-introduces a `.quoll-lint-line-info` line decoration and fails this.
    const diags: LintDiagnostic[] = [
      {
        from: 4,
        to: 4,
        severity: "info",
        code: "no-multiple-blanks",
        message: "blank",
        wholeLine: true,
      },
    ];
    const set = buildLintDecorations(diags);
    expect(set.iter().value).toBeNull(); // nothing painted in the editor
  });

  it("buildLintDecorations suppresses a wholeLine diagnostic but keeps a co-occurring mark", () => {
    const diags: LintDiagnostic[] = [
      { from: 10, to: 14, severity: "warning", code: "no-trailing-spaces", message: "mark" },
      {
        from: 4,
        to: 4,
        severity: "info",
        code: "no-trailing-spaces",
        message: "blank",
        wholeLine: true,
      },
    ];
    const set = buildLintDecorations(diags);
    const out: { from: number; to: number; cls?: string }[] = [];
    const iter = set.iter();
    while (iter.value !== null) {
      out.push({
        from: iter.from,
        to: iter.to,
        cls: (iter.value.spec as { class?: string }).class,
      });
      iter.next();
    }
    // Only the inline mark survives; the wholeLine diagnostic paints nothing.
    expect(out).toEqual([{ from: 10, to: 14, cls: "quoll-lint-mark-warning" }]);
  });

  it("diagnosticsAt uses a half-open hit-test [from, to)", () => {
    const ds: LintDiagnostic[] = [
      { from: 3, to: 6, severity: "warning", code: "no-trailing-spaces", message: "m" },
    ];
    expect(diagnosticsAt(ds, 2)).toHaveLength(0); // before from
    expect(diagnosticsAt(ds, 3)).toHaveLength(1); // at from -> included
    expect(diagnosticsAt(ds, 5)).toHaveLength(1); // inside
    expect(diagnosticsAt(ds, 6)).toHaveLength(0); // at to -> excluded (half-open)
  });

  it("diagnosticsAt matches a zero-length wholeLine diagnostic at its line start", () => {
    const ds: LintDiagnostic[] = [
      {
        from: 4,
        to: 4,
        severity: "info",
        code: "no-multiple-blanks",
        message: "m",
        wholeLine: true,
      },
    ];
    expect(diagnosticsAt(ds, 4)).toHaveLength(1); // at the line start -> hit
    expect(diagnosticsAt(ds, 3)).toHaveLength(0); // off the line start -> miss
  });

  it("diagnosticsAt hits a whitespace-spanning wholeLine diagnostic across its inclusive range", () => {
    const ds: LintDiagnostic[] = [
      {
        from: 3,
        to: 6,
        severity: "info",
        code: "no-multiple-blanks",
        message: "m",
        wholeLine: true,
      },
    ];
    expect(diagnosticsAt(ds, 3)).toHaveLength(1); // line start
    expect(diagnosticsAt(ds, 5)).toHaveLength(1); // mid-whitespace
    expect(diagnosticsAt(ds, 6)).toHaveLength(1); // inclusive content end
    expect(diagnosticsAt(ds, 7)).toHaveLength(0); // next line -> miss
  });

  it("re-anchors a held wholeLine diagnostic through an unrelated edit (no flicker)", () => {
    const state = stateFor("a\n\n\nb\n"); // blank lines at offsets 2 and 3
    const withDiag = state.update({
      effects: setLintDiagnostics.of([
        {
          from: 3,
          to: 3,
          severity: "info",
          code: "no-multiple-blanks",
          message: "x",
          wholeLine: true,
        },
      ]),
    }).state;
    // Append at EOF: the blank-line anchor at 3 is unaffected and must SURVIVE the
    // debounce-window mapping (the old `from < to` guard dropped all zero-length).
    const after = withDiag.update({ changes: { from: withDiag.doc.length, insert: "c\n" } }).state;
    const wl = after.field(lintField).filter((d) => d.wholeLine);
    expect(wl).toHaveLength(1);
    expect(wl[0]!.from).toBe(3);
    expect(wl[0]!.to).toBe(3);
  });

  it("drops a held wholeLine diagnostic whose mapped offset stops being a line start", () => {
    const state = stateFor("aa\n\nbb\n"); // blank line at offset 3
    const withDiag = state.update({
      effects: setLintDiagnostics.of([
        {
          from: 3,
          to: 3,
          severity: "info",
          code: "no-multiple-blanks",
          message: "x",
          wholeLine: true,
        },
      ]),
    }).state;
    // Delete the newline ending "aa" (index 2): the blank line merges into "aa" and
    // its mapped anchor (offset 2) is mid-line, no longer a line start -> dropped.
    const after = withDiag.update({ changes: { from: 2, to: 3, insert: "" } }).state;
    expect(after.field(lintField).some((d) => d.wholeLine)).toBe(false);
  });

  it("maps held diagnostics through a doc change so stale ranges stay in-bounds", () => {
    const state = stateFor("# Title\n\n### Skip\n"); // heading-increment over the "### Skip" node
    const before = state.field(lintField).find((d) => d.code === "heading-increment")!;
    expect(before.from).toBe(9);
    // Insert 3 chars at the start: the held diagnostic must shift +3 with NO re-lint
    // (debounced), and its mapped range must still point at "### Skip" and stay in-bounds.
    const next = state.update({ changes: { from: 0, insert: "xxx" } }).state;
    const after = next.field(lintField).find((d) => d.code === "heading-increment")!;
    expect(after.from).toBe(12);
    expect(after.to).toBeLessThanOrEqual(next.doc.length);
    expect(next.sliceDoc(after.from, after.to)).toBe("### Skip");
  });

  it("drops a held diagnostic whose range the edit collapses", () => {
    const state = stateFor("# Title\n\n### Skip\n");
    const heading = state.field(lintField).find((d) => d.code === "heading-increment")!;
    // Delete the whole flagged heading range: the mapped range collapses -> dropped.
    const next = state.update({
      changes: { from: heading.from, to: heading.to, insert: "" },
    }).state;
    expect(next.field(lintField).some((d) => d.code === "heading-increment")).toBe(false);
  });
});

describe("quollLint debounced recompute (view-level)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("re-lints after the debounce window and dispatches no document change", () => {
    const view = new EditorView({
      doc: "# A\n\n## B\n", // clean
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      const headingFindings = () =>
        view.state.field(lintField).filter((d) => d.code === "heading-increment");
      expect(headingFindings()).toHaveLength(0);

      view.dispatch({ changes: { from: view.state.doc.length, insert: "\n#### D\n" } });
      const docAfterEdit = view.state.sliceDoc();
      // The field is still stale right after the edit — recompute is debounced.
      expect(headingFindings()).toHaveLength(0);

      vi.advanceTimersByTime(300);
      // The debounced compute has now published the new diagnostics...
      expect(headingFindings()).toHaveLength(1);
      // ...via an effect only: the document is byte-identical to the user edit.
      expect(view.state.sliceDoc()).toBe(docAfterEdit);
    } finally {
      view.destroy();
    }
  });

  it("debounced incremental compute stays byte-identical to a full lintMarkdown", () => {
    // Drives the plugin's per-view incremental linter and asserts the published
    // field deep-equals a full-parse lintMarkdown of the same text. A finding-COUNT
    // check would miss an incremental/full divergence in a finding's range or
    // message; this pins the whole diagnostic set.
    //
    // TWO debounce cycles are required to actually exercise the incremental path:
    // at mount CM calls the plugin's constructor but NOT update(ViewUpdate), so no
    // timer is scheduled and prevBody stays null. The FIRST edit+advance fires a
    // pass with prevBody === null → the full-parse branch (this seeds prevTree).
    // Only the SECOND edit+advance runs with prevBody set → the incremental branch.
    // A single cycle would test only the full-parse fallback.
    const view = new EditorView({
      doc: "# A\n\n## B\n\npara text\n",
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      // Cycle 1 — seeds prevTree via the full-parse branch.
      view.dispatch({ changes: { from: view.state.doc.length, insert: "### C\n" } });
      vi.advanceTimersByTime(300);
      expect(view.state.field(lintField)).toEqual(lintMarkdown(view.state.doc.toString()));

      // Cycle 2 — prevBody/prevTree are now set, so this pass takes the INCREMENTAL
      // branch. A structural, multi-line edit: skipped heading + trailing spaces +
      // a blank run, so a divergence would surface across several rules.
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "#### D  \n\n\n\nmore   \n" },
      });
      vi.advanceTimersByTime(300);
      expect(view.state.field(lintField)).toEqual(lintMarkdown(view.state.doc.toString()));
    } finally {
      view.destroy();
    }
  });

  it("holds a wholeLine diagnostic in a mounted view without painting a line block", () => {
    // Blank line "" starts at offset 3 in "a\n\n\nb\n" (a@0, ""@2, ""@3, b@4). A
    // wholeLine diagnostic there is held in the field but emits NO in-editor
    // decoration (buildLintDecorations skips it), so the mounted view applies the
    // resulting decoration set fine and the finding stays available to the gutter /
    // Problems mirror / hover.
    const view = new EditorView({
      doc: "a\n\n\nb\n",
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      view.dispatch({
        effects: setLintDiagnostics.of([
          {
            from: 3,
            to: 3,
            severity: "info",
            code: "no-multiple-blanks",
            message: "x",
            wholeLine: true,
          },
        ]),
      });
      expect(view.state.field(lintField).some((d) => d.wholeLine)).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("drives a real no-multiple-blanks (wholeLine) finding through the mounted publisher onto the wire (A11Y-04 AT-completeness)", () => {
    // Companion to the toWireDiagnostics wholeLine unit pin (in the toWireDiagnostics
    // describe): that one feeds toWireDiagnostics directly, so it only guards that
    // projection's map body. This one drives a REAL blank-line finding through the
    // whole production chain — the debounced lintComputePlugin → lintDiagnosticsPublisher
    // → capForWire → toWireDiagnostics → sink — so a future "wholeLine is display-only,
    // drop it" cleanup ANYWHERE in that chain (not just in the wire projection) turns
    // this red. wholeLine findings have no underline, so this sink is their sole path
    // to the Problems-panel AT surface; losing it silently is the exact regression
    // A11Y-04 exists to prevent.
    const sink = vi.fn();
    const view = new EditorView({
      doc: "aa\n\n\nbb\n", // two consecutive blank lines -> no-multiple-blanks (wholeLine)
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint(sink)],
    });
    try {
      // The publisher does not fire at mount; a doc change schedules the debounced
      // compute, whose setLintDiagnostics effect drives the sink. The blank run
      // survives the edit, so the finding is still present when the debounce fires.
      view.dispatch({ changes: { from: view.state.doc.length, insert: "cc\n" } });
      vi.advanceTimersByTime(300);
      expect(sink).toHaveBeenCalled();
      const wire = sink.mock.calls[sink.mock.calls.length - 1][0] as LintDiagnosticWire[];
      expect(wire.some((d) => d.code === "no-multiple-blanks")).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("maps the underline DecorationSet through a doc change instead of leaving it stale or rebuilding", () => {
    // Pin lintDecorationsField's per-keystroke mapping: an inline mark published by a
    // fresh lint must FOLLOW an edit made inside the debounce window (no re-lint) —
    // the set is mapped through tr.changes, not left at its stale offset. If the
    // docChanged branch returned the set unmapped, the underline would stay at [6,11)
    // over the shifted text and this assertion would go red.
    const view = new EditorView({
      doc: "hello world\n",
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      view.dispatch({
        effects: setLintDiagnostics.of([
          { from: 6, to: 11, severity: "warning", code: "no-trailing-spaces", message: "m" },
        ]),
      });
      expect(lintMarkRanges(view)).toEqual([{ from: 6, to: 11, cls: "quoll-lint-mark-warning" }]);
      // Insert 3 chars at the very start — no timer advance, so no debounced re-lint.
      view.dispatch({ changes: { from: 0, insert: "xxx" } });
      expect(lintMarkRanges(view)).toEqual([{ from: 9, to: 14, cls: "quoll-lint-mark-warning" }]);
    } finally {
      view.destroy();
    }
  });

  it("does not throw when an edit merges a flagged blank line into the previous line", () => {
    const view = new EditorView({
      doc: "aa\n\nbb\n", // blank line at offset 3
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      view.dispatch({
        effects: setLintDiagnostics.of([
          {
            from: 3,
            to: 3,
            severity: "info",
            code: "no-multiple-blanks",
            message: "x",
            wholeLine: true,
          },
        ]),
      });
      // Merge the blank line into "aa": the held wholeLine anchor maps to offset 2
      // (mid-line) and must be dropped rather than mis-attributed to "aa"'s line
      // (the next debounced compute republishes the corrected set). Reaching the
      // assertion = the field mapping handled the off-line-start anchor cleanly.
      view.dispatch({ changes: { from: 2, to: 3, insert: "" } });
      expect(view.state.field(lintField).some((d) => d.wholeLine)).toBe(false);
    } finally {
      view.destroy();
    }
  });

  it("lints after a wholesale reseed (production doc:'' -> applyDocument path)", () => {
    // The real editor mounts with doc:"" then reseeds via applyDocument's
    // wholesale 0..len replace (editor.ts). Initial diagnostics therefore arrive
    // one debounce window after the seed — acceptable for an advisory layer
    // (the doc just opened; there is no keystroke latency to protect here).
    const view = new EditorView({
      doc: "",
      parent: document.body,
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    try {
      expect(view.state.field(lintField)).toHaveLength(0); // empty seed -> nothing
      view.dispatch({ changes: { from: 0, to: 0, insert: "# A\n\n### C\n" } });
      expect(
        view.state.field(lintField).filter((d) => d.code === "heading-increment")
      ).toHaveLength(0); // debounced -> not yet
      vi.advanceTimersByTime(300);
      expect(
        view.state.field(lintField).filter((d) => d.code === "heading-increment")
      ).toHaveLength(1);
      expect(view.state.sliceDoc()).toBe("# A\n\n### C\n");
    } finally {
      view.destroy();
    }
  });
});

describe("toWireDiagnostics (offset → 0-based line/character)", () => {
  it("converts an absolute offset range to line/character", () => {
    // "# Title"(7) "\n"(8) "\n"(9 start of line idx 2) "### Skip"(9..17)
    const doc = Text.of(["# Title", "", "### Skip"]);
    const wire = toWireDiagnostics(doc, [
      { from: 9, to: 17, severity: "warning", code: "heading-increment", message: "m" },
    ]);
    expect(wire).toEqual<LintDiagnosticWire[]>([
      {
        startLine: 2,
        startCharacter: 0,
        endLine: 2,
        endCharacter: 8,
        severity: "warning",
        code: "heading-increment",
        message: "m",
      },
    ]);
  });

  // Offsets: "one"(0..3) "two"(4..7) "three"(8..13).
  it.each([
    ["inside a later line", 1, 10, { endLine: 2, endCharacter: 2 }],
    ["at the start of the next line", 1, 4, { endLine: 1, endCharacter: 0 }],
    ["at the end of its first line", 1, 3, { endLine: 0, endCharacter: 3 }],
  ])("places the end of a finding %s", (_label, from, to, end) => {
    const doc = Text.of(["one", "two", "three"]);
    const [wire] = toWireDiagnostics(doc, [
      { from, to, severity: "info", code: "long-sentence", message: "m" },
    ]);
    expect(wire).toMatchObject({ startLine: 0, startCharacter: 1, ...end });
  });

  it("does not carry a reserved fix field onto the wire", () => {
    const doc = Text.of(["abc"]);
    const wire = toWireDiagnostics(doc, [
      {
        from: 0,
        to: 1,
        severity: "info",
        code: "no-trailing-spaces",
        message: "m",
        fix: { from: 0, to: 1, insert: "" },
      },
    ]);
    expect(Object.keys(wire[0]).sort()).toEqual(
      [
        "code",
        "endCharacter",
        "endLine",
        "message",
        "severity",
        "startCharacter",
        "startLine",
      ].sort()
    );
  });

  it("caps the wire set at MAX_LINT_DIAGNOSTICS so the host never rejects the whole mirror", () => {
    // The host's lint-diagnostics boundary validator rejects the ENTIRE message
    // when diagnostics.length > MAX_LINT_DIAGNOSTICS, which would blank the
    // Problems mirror. A dense prose document can realistically exceed the cap;
    // bound here so a partial mirror survives instead. REVERT-CHECK: removing the
    // cap makes this length assertion fail.
    const over = MAX_LINT_DIAGNOSTICS + 5;
    const doc = Text.of(["a".repeat(over + 1)]);
    const diags: LintDiagnostic[] = Array.from({ length: over }, (_, i) => ({
      from: i,
      to: i + 1,
      severity: "info" as const,
      code: "filler-words" as const,
      message: "f",
    }));
    expect(toWireDiagnostics(doc, diags)).toHaveLength(MAX_LINT_DIAGNOSTICS);
  });

  it("keeps every structural warning when prose info overflows the cap", () => {
    // A late structural warning (by position) must NOT be evicted from the mirror
    // by dense earlier prose info: warnings are kept unconditionally, info fills
    // the remaining budget. REVERT-CHECK: a naive first-N-by-position slice drops
    // this warning (it sits past position MAX_LINT_DIAGNOSTICS), failing the
    // `.some(warning)` assertion.
    const infoCount = MAX_LINT_DIAGNOSTICS + 1;
    const doc = Text.of(["a".repeat(infoCount + 2)]);
    const diags: LintDiagnostic[] = Array.from({ length: infoCount }, (_, i) => ({
      from: i,
      to: i + 1,
      severity: "info" as const,
      code: "filler-words" as const,
      message: "f",
    }));
    // A structural warning positioned AFTER the whole info run.
    diags.push({
      from: infoCount,
      to: infoCount + 1,
      severity: "warning",
      code: "no-trailing-spaces",
      message: "w",
    });
    const wire = toWireDiagnostics(doc, diags);
    expect(wire).toHaveLength(MAX_LINT_DIAGNOSTICS);
    expect(wire.some((d) => d.severity === "warning" && d.code === "no-trailing-spaces")).toBe(
      true
    );
  });

  it("truncates an over-long message so ONE oversize entry can't sink the whole batch", () => {
    // The host's isWebviewToHost enforces MAX_LINT_MESSAGE_LENGTH via
    // `.every(isLintDiagnosticWire)` over the batch, so a single message > the cap
    // rejects the ENTIRE lint-diagnostics batch and silently blanks the Problems
    // mirror. Rules that embed unbounded document text (duplicate-heading-text
    // quotes the heading) can cross it.
    // Truncate at the wire choke point so the batch stays acceptable and the other
    // diagnostics survive. REVERT-CHECK: dropping the truncation makes the length
    // assertion fail AND the host validator reject the batch below.
    const longText = "x".repeat(MAX_LINT_MESSAGE_LENGTH + 500);
    const doc = Text.of([longText]);
    const wire = toWireDiagnostics(doc, [
      { from: 0, to: 1, severity: "warning", code: "duplicate-heading-text", message: longText },
      { from: 1, to: 2, severity: "info", code: "filler-words", message: "short" },
    ]);
    expect(wire[0].message.length).toBeLessThanOrEqual(MAX_LINT_MESSAGE_LENGTH);
    expect(wire[0].message.endsWith("…")).toBe(true);
    expect(wire[0].message.startsWith("xxx")).toBe(true);
    // A message already within the cap is passed through verbatim.
    expect(wire[1].message).toBe("short");
    // The host boundary validator now ACCEPTS the whole batch (before truncation the
    // oversize entry made isWebviewToHost reject it — asserted immediately below).
    const message = { protocol: PROTOCOL_VERSION, type: "lint-diagnostics", diagnostics: wire };
    expect(isWebviewToHost(message)).toBe(true);
    // Non-vacuity: the same batch with the message left un-truncated is rejected.
    const rejected = {
      protocol: PROTOCOL_VERSION,
      type: "lint-diagnostics",
      diagnostics: [{ ...wire[0], message: longText }, wire[1]],
    };
    expect(isWebviewToHost(rejected)).toBe(false);
  });

  it("drops a lone high surrogate instead of splitting a surrogate pair at the cut", () => {
    // Build a message where the code unit landing exactly on the truncation
    // boundary (index MAX_LINT_MESSAGE_LENGTH - ELLIPSIS.length - 1) is the
    // high half of a surrogate pair (e.g. an emoji), so the naive slice would
    // emit an unpaired lead surrogate onto the wire.
    const cutIndex = MAX_LINT_MESSAGE_LENGTH - 1; // ELLIPSIS.length === 1
    const prefix = "x".repeat(cutIndex - 1);
    const pair = "😀"; // high surrogate lands at prefix.length === cutIndex - 1
    const message = prefix + pair + "y".repeat(50);
    const doc = Text.of([message]);
    const wire = toWireDiagnostics(doc, [
      { from: 0, to: 1, severity: "warning", code: "duplicate-heading-text", message },
    ]);
    // No lone surrogate: every high surrogate must be immediately followed by
    // its low surrogate partner (or absent entirely).
    for (let i = 0; i < wire[0].message.length; i++) {
      const unit = wire[0].message.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        expect(wire[0].message.charCodeAt(i + 1)).toBeGreaterThanOrEqual(0xdc00);
        expect(wire[0].message.charCodeAt(i + 1)).toBeLessThanOrEqual(0xdfff);
      }
    }
    expect(wire[0].message.endsWith("…")).toBe(true);
    const posted = { protocol: PROTOCOL_VERSION, type: "lint-diagnostics", diagnostics: wire };
    expect(isWebviewToHost(posted)).toBe(true);
  });

  it("passes a message of exactly MAX_LINT_MESSAGE_LENGTH through unchanged (boundary: <= does not truncate)", () => {
    const exact = "x".repeat(MAX_LINT_MESSAGE_LENGTH);
    const doc = Text.of([exact]);
    const wire = toWireDiagnostics(doc, [
      { from: 0, to: 1, severity: "warning", code: "duplicate-heading-text", message: exact },
    ]);
    expect(wire[0].message).toBe(exact); // unchanged, no ellipsis appended
    expect(wire[0].message.length).toBe(MAX_LINT_MESSAGE_LENGTH);
  });

  it("truncates to exactly the wire cap, not merely under it", () => {
    const longText = "x".repeat(MAX_LINT_MESSAGE_LENGTH + 500);
    const doc = Text.of([longText]);
    const wire = toWireDiagnostics(doc, [
      { from: 0, to: 1, severity: "warning", code: "duplicate-heading-text", message: longText },
    ]);
    // Pin the exact length (not just an upper bound) so an over-aggressive
    // truncation regression is caught.
    expect(wire[0].message.length).toBe(MAX_LINT_MESSAGE_LENGTH);
  });

  // AT-completeness pin (A11Y-04): a `wholeLine` finding is the ONE diagnostic
  // type that gets NO in-editor underline (buildLintDecorations skips it, above),
  // so its only visual surface is the mouse-only gutter dot / hover tooltip and
  // the Problems-panel mirror is its SOLE assistive-tech path. The mirror is
  // therefore only complete if wholeLine findings cross the wire. Guard that: a
  // zero-length blank-line finding must project to a valid same-position range
  // with severity/code/message intact. REVERT-CHECK: dropping wholeLine findings
  // from the wire (the sole AT path for blank-line findings) fails this.
  it("carries a wholeLine (blank-line) finding onto the wire so the Problems AT path is complete", () => {
    // "aa"(2) "\n"(3) ""(3 = start of blank line idx 1) "\n"(4) "bb"
    const doc = Text.of(["aa", "", "bb"]);
    const wire = toWireDiagnostics(doc, [
      {
        from: 3,
        to: 3,
        severity: "info",
        code: "no-multiple-blanks",
        message: "m",
        wholeLine: true,
      },
    ]);
    expect(wire).toEqual<LintDiagnosticWire[]>([
      {
        startLine: 1,
        startCharacter: 0,
        endLine: 1,
        endCharacter: 0,
        severity: "info",
        code: "no-multiple-blanks",
        message: "m",
      },
    ]);
  });
});

describe("quollLint diagnostics publisher (sink)", () => {
  function viewWithSink(doc: string, sink: (d: readonly LintDiagnosticWire[]) => void) {
    return new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdown({ base: markdownLanguage }), quollLint(sink)],
      }),
    });
  }

  it("does NOT fire the sink on mount; fires only on a setLintDiagnostics effect", () => {
    // The publisher skips the constructor-time fire: in production the editor
    // mounts with an empty doc and real content arrives via a host reseed
    // (docChange → debounced compute → setLintDiagnostics → publisher).
    // A mount-time post would be a redundant empty set during half-initialized mount.
    const sink = vi.fn();
    const view = viewWithSink("# Title\n\n### Skip\n", sink);
    try {
      // No synchronous fire on mount.
      expect(sink).not.toHaveBeenCalled();
      // Dispatching a setLintDiagnostics effect DOES call the sink.
      view.dispatch({
        effects: setLintDiagnostics.of([
          { from: 9, to: 17, severity: "warning", code: "heading-increment", message: "m" },
        ]),
      });
      expect(sink).toHaveBeenCalledTimes(1);
      const wire = sink.mock.calls[0][0] as LintDiagnosticWire[];
      const skip = wire.find((d) => d.code === "heading-increment");
      expect(skip).toBeDefined();
      expect(skip?.startLine).toBe(2);
    } finally {
      view.destroy();
    }
  });

  it("fires the sink on a setLintDiagnostics effect (fresh compute)", () => {
    const sink = vi.fn();
    const view = viewWithSink("x", sink);
    try {
      sink.mockClear();
      view.dispatch({
        effects: setLintDiagnostics.of([
          { from: 0, to: 1, severity: "warning", code: "no-trailing-spaces", message: "m" },
        ]),
      });
      expect(sink).toHaveBeenCalledTimes(1);
      expect(sink.mock.calls[0][0]).toHaveLength(1);
      expect((sink.mock.calls[0][0] as LintDiagnosticWire[])[0].startLine).toBe(0);
    } finally {
      view.destroy();
    }
  });

  it("does NOT fire the sink on a plain document change (no fresh compute)", () => {
    const sink = vi.fn();
    const view = viewWithSink("# Title\n\n### Skip\n", sink);
    try {
      sink.mockClear();
      view.dispatch({ changes: { from: 0, insert: "z" } });
      expect(sink).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  it("quollLint() with no sink still works (backward compatible)", () => {
    const state = EditorState.create({
      doc: "# Title\n\n### Skip\n",
      extensions: [markdown({ base: markdownLanguage }), quollLint()],
    });
    expect(state.field(lintField).some((d) => d.code === "heading-increment")).toBe(true);
  });
});

describe("prose-lint live toggle (facet + compartment)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Trailing spaces ⇒ a structural finding (no-trailing-spaces); "very" ⇒ a prose
  // finding (filler-words) once the gate is on. So both layers are observable.
  const DOC = "This is very good.   \n";
  const PROSE = new Set(["passive-voice", "filler-words", "long-sentence"]);
  const has = (view: EditorView, code: string) =>
    view.state.field(lintField).some((d) => d.code === code);
  const anyProse = (view: EditorView) => view.state.field(lintField).some((d) => PROSE.has(d.code));

  // Mount a view wired exactly like editor.ts: quollLint + a prose compartment
  // defaulting off. Returns the view + a reconfigure(enabled) helper.
  function mount(doc = DOC) {
    const comp = new Compartment();
    const view = new EditorView({
      doc,
      parent: document.body,
      extensions: [
        markdown({ base: markdownLanguage }),
        quollLint(),
        comp.of(proseLintEnabled.of(false)),
      ],
    });
    const setProse = (enabled: boolean) =>
      view.dispatch({ effects: comp.reconfigure(proseLintEnabled.of(enabled)) });
    return { view, setProse };
  }

  it("no prose findings at mount; structural findings present immediately", () => {
    const { view } = mount();
    try {
      expect(anyProse(view)).toBe(false);
      expect(has(view, "no-trailing-spaces")).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("enabling adds prose underlines within one debounce window; disabling clears them", () => {
    const { view, setProse } = mount();
    try {
      setProse(true);
      expect(anyProse(view)).toBe(false); // still debounced right after the toggle
      vi.advanceTimersByTime(300);
      expect(has(view, "filler-words")).toBe(true);
      expect(has(view, "no-trailing-spaces")).toBe(true); // structural unaffected

      setProse(false);
      vi.advanceTimersByTime(300);
      expect(anyProse(view)).toBe(false);
      expect(has(view, "no-trailing-spaces")).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("resolves to the latest flag regardless of toggle/docChange order", () => {
    // docChange then enable (both before advancing) → prose on.
    const a = mount();
    try {
      a.view.dispatch({ changes: { from: a.view.state.doc.length, insert: "Really nice.\n" } });
      a.setProse(true);
      vi.advanceTimersByTime(300);
      expect(a.view.state.field(lintField).filter((d) => d.code === "filler-words").length).toBe(2);
    } finally {
      a.view.destroy();
    }

    // Rapid enable → disable → docChange (no advance between) must settle OFF.
    const b = mount();
    try {
      b.setProse(true);
      b.setProse(false);
      b.view.dispatch({ changes: { from: b.view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(300);
      expect(anyProse(b.view)).toBe(false);
      expect(has(b.view, "no-trailing-spaces")).toBe(true);
    } finally {
      b.view.destroy();
    }
  });
});
