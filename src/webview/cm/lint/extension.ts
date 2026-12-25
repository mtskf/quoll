import {
  type EditorState,
  type Extension,
  Facet,
  type Range,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import {
  type LintDiagnosticWire,
  MAX_LINT_DIAGNOSTICS,
  MAX_LINT_MESSAGE_LENGTH,
} from "../../../shared/protocol.js";
import { createIncrementalLinter, lintMarkdown } from "./engine.js";
import type { Steps } from "./steps.js";
import type { LintDiagnostic, LintSeverity } from "./types.js";

// Fail-open wrapper: lint is advisory, so a parser/rule throw must degrade to
// "no diagnostics" + a logged error rather than break the editor transaction.
// Generic over the work so both the one-shot full lint and one slice of the
// per-view run share one guard. `null` means the slice ended before the run did.
function safeLint<T extends readonly LintDiagnostic[] | null>(
  lint: () => T
): T | readonly LintDiagnostic[] {
  try {
    return lint();
  } catch (err) {
    console.error("[quoll] lint threw; surfacing no diagnostics", err);
    return [];
  }
}

// Gates the opt-in advisory PROSE rules (passive-voice / filler-words /
// long-sentence). Held in a Compartment in editor.ts and reconfigured by the
// host's editor-config push (setProseLint), mirroring the lint-gutter compartment
// shape. A Facet — not a StateField — so it is always readable with a fail-safe
// default (no source ⇒ `false`, e.g. in tests that mount quollLint() without the
// compartment) and has no create-order dependency. Read by lintField.create and
// the debounced compute plugin, both of which pass it to the engine as
// `{ prose }`. Last-writer-wins over the single source the compartment provides.
export const proseLintEnabled = Facet.define<boolean, boolean>({
  combine: (values) => values.at(-1) ?? false,
});

// Publishes a freshly-computed diagnostic set. Dispatched by the debounced
// compute plugin; carries NO document change, so applying it never mutates bytes.
// Exported for tests.
export const setLintDiagnostics = StateEffect.define<readonly LintDiagnostic[]>();

// Holds the current diagnostics. Cheap on every transaction: it applies a fresh
// result when one is published, else MAPS the held diagnostics through the
// change — it never re-lints synchronously on docChanged (that would put a full
// re-parse on the keystroke critical path). The initial value is computed once
// at field creation so a document present at creation lints immediately.
export const lintField = StateField.define<readonly LintDiagnostic[]>({
  create(state) {
    const prose = state.facet(proseLintEnabled);
    return safeLint(() => lintMarkdown(state.doc.toString(), { prose }));
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setLintDiagnostics)) {
        return effect.value;
      }
    }
    // No fresh result yet (the debounce or a sliced run is still pending). Map the held
    // diagnostics through the change so their ranges stay positionally valid:
    // no out-of-bounds `to`, no misplaced underline, and a range the edit
    // collapses is dropped. Matches @codemirror/lint's between-runs mapping, and
    // avoids both the stale-offset glitch and a clear->repaint flicker. The `fix`
    // descriptor is deliberately NOT mapped here: the apply command re-lints the
    // live doc instead of reading this display cache, so a stale cached fix is
    // never applied (see cm/lint/apply-fix.ts).
    if (tr.docChanged && value.length > 0) {
      const mapped: LintDiagnostic[] = [];
      for (const d of value) {
        if (d.wholeLine) {
          // Re-anchor the whole-line diagnostic to its line-start position. assoc -1
          // keeps it before any insertion AT the line start, so typing at the start
          // of the blank line does not push the anchor mid-line. A deletion that
          // merges the blank line into its neighbour can leave the mapped offset off
          // a line start; keep the diagnostic only while its anchor is still a line
          // start (so the gutter dot / hover stay attributed to the right line),
          // otherwise drop it and let the next fresh compute republish the corrected
          // set. This avoids the per-keystroke flicker — the diagnostic is
          // mapped, not dropped — while keeping the line anchor honest.
          const from = tr.changes.mapPos(d.from, -1);
          if (tr.newDoc.lineAt(from).from === from) {
            mapped.push({ ...d, from, to: from });
          }
          continue;
        }
        const from = tr.changes.mapPos(d.from, 1);
        const to = tr.changes.mapPos(d.to, -1);
        if (from < to) {
          mapped.push({ ...d, from, to });
        }
      }
      return mapped;
    }
    return value;
  },
});

// The rendered underline DecorationSet, held as a MAPPED RangeSet rather than
// rebuilt from lintField on every keystroke. On a fresh lint publish the set is
// built once from the new diagnostics; between publishes (inside the debounce
// window) each doc change MAPS the existing set through tr.changes (O(changes)),
// matching @codemirror/lint's own shape and avoiding an O(D) range-creation +
// Decoration.set(sorted) rebuild per keystroke. lintField still owns the raw
// diagnostics array (hover / gutter / Problems wire read it); this field is
// display-only and is derived solely from that same published array on each fresh
// publish, so the inline marks in the two structures never diverge (both drop a
// range the edit collapses under the same from-side/to-side mapping).
const lintDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    const diagnostics = state.field(lintField, false);
    return diagnostics ? buildLintDecorations(diagnostics) : Decoration.none;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setLintDiagnostics)) {
        return buildLintDecorations(effect.value);
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const LINT_DEBOUNCE_MS = 250;

// How long one slice of a run may keep the thread before it hands it back. The
// bar is 5 ms per task (PERF.md); the rest is room for the step that crosses the
// deadline. Measurements: PERF-log.md, PERF-05.
const LINT_SLICE_MS = 2;

type LintRun = Steps<LintDiagnostic[]>;

// Recompute off the keystroke critical path: on every doc change, (re)arm a
// trailing-edge debounce; when it fires, lint the latest document text in slices
// of about LINT_SLICE_MS, one task each, and publish via setLintDiagnostics when
// the run ends. A small document finishes in its first slice. Mirrors the
// codebase's existing debounce/bounded-recompute pattern (edit-sync, image-field)
// so lint never stalls typing on a large document. Display-only: the dispatch
// carries an effect, never a change.
const lintComputePlugin = ViewPlugin.fromClass(
  class {
    // The one pending task: the debounce, the next slice of a run, or its publish.
    // Clearing it is what drops a run, so a result only ever reaches the document
    // it was computed from.
    private timer: ReturnType<typeof setTimeout> | undefined;
    // One incremental linter per view: it caches the previous parse tree and
    // reuses it via TreeFragment, so a typing pause re-parses only the changed
    // region instead of the whole document. Not primed at construction — the
    // view mounts with doc:"" and the real content arrives via the applyDocument
    // reseed, whose own docChanged schedules the first (unavoidable) full parse
    // that warms prevTree. Every subsequent typing pause reuses it.
    private readonly lint = createIncrementalLinter();

    update(update: ViewUpdate): void {
      // Recompute on a doc change OR a prose-gate toggle. The toggle reconfigures
      // the prose compartment (a transaction with no doc change), so compare the
      // facet across the transaction; when it flips, re-lint so the prose
      // underlines appear/clear. The run starts LINT_DEBOUNCE_MS after the last edit
      // or toggle and publishes when its last slice is done: soon after on a small
      // document, up to about a second later at 1 MB (PERF-log.md, PERF-05).
      const proseToggled =
        update.startState.facet(proseLintEnabled) !== update.state.facet(proseLintEnabled);
      if (update.docChanged || proseToggled) {
        this.schedule(update.view);
      }
    }

    private schedule(view: EditorView): void {
      this.defer(LINT_DEBOUNCE_MS, () => {
        const run = this.start(view.state);
        const result = this.runSlice(run);
        if (result === null) {
          this.resume(view, run);
        } else {
          this.publish(view, result);
        }
      });
    }

    // Reads the state at FIRE time (post-transaction), so the newest text and
    // prose toggle are used even if they landed after the run was scheduled.
    private *start(state: EditorState): LintRun {
      const raw = state.doc.toString();
      yield; // a copy of the whole document: counted in the slice like any other step
      return yield* this.lint(raw, { prose: state.facet(proseLintEnabled) });
    }

    private resume(view: EditorView, run: LintRun): void {
      this.defer(0, () => {
        const result = this.runSlice(run);
        if (result === null) {
          this.resume(view, run);
        } else {
          // A task of its own: the slice may already have used its time, and
          // publishing a large set costs a few ms more.
          this.defer(0, () => this.publish(view, result));
        }
      });
    }

    /** Advance `run` for one slice: its result, or null when there is more to do. */
    private runSlice(run: LintRun): readonly LintDiagnostic[] | null {
      return safeLint(() => {
        const deadline = performance.now() + LINT_SLICE_MS;
        do {
          const step = run.next();
          if (step.done) {
            return step.value;
          }
        } while (performance.now() < deadline);
        return null;
      });
    }

    private publish(view: EditorView, diagnostics: readonly LintDiagnostic[]): void {
      view.dispatch({ effects: setLintDiagnostics.of(diagnostics) });
    }

    /** Make `task` the one pending task, replacing any other. */
    private defer(ms: number, task: () => void): void {
      clearTimeout(this.timer);
      this.timer = setTimeout(task, ms);
    }

    destroy(): void {
      clearTimeout(this.timer);
    }
  }
);

// The underline marks carry ONLY a severity class — no role/aria (A11Y-04). A
// `Decoration.mark` wraps the ranged prose in a <span> inside the contenteditable;
// putting an `aria-label`/`role` on a text-wrapping span overrides that span's own
// text in the accessibility name computation, so a screen reader would announce the
// lint label INSTEAD OF (or jumbled with) the underlying document words — corrupting
// the reading of the very prose being edited. So the underline stays a visual-only
// cue; the assistive-tech representation of each finding is the host Problems-panel
// mirror (quoll.lint.problems.enabled, ON by default — a native
// vscode.DiagnosticCollection that carries the same range + severity + message +
// rule code, see extension/lint/lint-diagnostics.ts and the completeness pins in
// test/webview/lint/lint-extension.test.ts). Two honest bounds on that mirror, so
// this comment does not overclaim unconditional completeness: (1) it is
// user-disableable — turning quoll.lint.problems.enabled OFF suppresses the Problems
// entries while the visual underlines remain, a deliberate opt-out (per the setting's
// own markdownDescription) that also drops the AT surface; (2) the mirror is
// bounded per file. The DiagnosticCollection keeps the full set (collection.get
// returns all of it), but VS Code forwards at most 1000 entries per file to the
// Problems surface (most severe first) and appends its own Info marker
// "Not showing N further errors and warnings.", so an overflow is never silent.
// That 1000 limit and marker are VS Code internals (extHostDiagnostics), not an
// API contract; they were read in the bundles of 1.94.0 (the engines.vscode
// floor) and 1.151.0. Quoll's own wire
// cap (MAX_LINT_DIAGNOSTICS = 2000, capForWire below) sits above it and only
// changes the N that marker reports (undercounted past 2000). Do NOT lower the
// cap to 1000 or below: VS Code would then never overflow, so no native marker
// would appear and the mirror would become silently partial. Quoll adds no
// overflow marker of its own (it would duplicate VS Code's). Neither bound
// weakens the default path.
const MARK_BY_SEVERITY: Record<LintSeverity, Decoration> = {
  warning: Decoration.mark({ class: "quoll-lint-mark-warning" }),
  info: Decoration.mark({ class: "quoll-lint-mark-info" }),
};

// Map diagnostics -> in-editor decorations. ONLY a non-empty inline range becomes a
// severity-classed underline mark. A `wholeLine` diagnostic (currently the blank-line
// no-multiple-blanks info finding) is given NO in-editor decoration: a filled
// full-line `Decoration.line` with an inset left-bar is visually indistinguishable
// from a blockquote's left rule (block-style.ts), so painting blank section-spacers
// that way read as a phantom blockquote even though there is no `>` in the source.
// Whole-line findings surface instead via the Problems mirror, the opt-in gutter dot,
// and the hover tooltip — none of which read this decoration set. `Decoration.set`'s
// `true` sorts the marks, so the caller need not pre-sort. Exported for unit tests.
// Exported for tests.
export function buildLintDecorations(diagnostics: readonly LintDiagnostic[]): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const d of diagnostics) {
    if (!d.wholeLine && d.to > d.from) {
      ranges.push(MARK_BY_SEVERITY[d.severity].range(d.from, d.to));
    }
  }
  return Decoration.set(ranges, true);
}

// Diagnostics covering a position. Marks use CodeMirror's half-open [from, to)
// convention; a `wholeLine` diagnostic (a blank line) is hit anywhere on its line
// via the INCLUSIVE [from, to] range its rule emits (to === from for a truly empty
// line, the whitespace run's end for a whitespace-only line), so a hover over the
// blank line's whitespace still surfaces the tooltip. Pure + exported so the hover
// hit-test is unit-testable.
// Exported for tests.
export function diagnosticsAt(
  diagnostics: readonly LintDiagnostic[],
  pos: number
): LintDiagnostic[] {
  return diagnostics.filter((d) =>
    d.wholeLine ? pos >= d.from && pos <= d.to : pos >= d.from && pos < d.to
  );
}

// Project the editor's LF-internal offset diagnostics to the wire's 0-based
// line/character form. `doc` is the CodeMirror document the offsets index into
// (LF-internal; see editor.ts applyDocument). `doc.lineAt(offset)` yields the
// 1-based line + its start offset, from which the 0-based VS Code line and the
// in-line character fall out. Explicit field-by-field projection so the
// reserved `fix` field of LintDiagnostic never crosses the wire.
//
// Bound the set to MAX_LINT_DIAGNOSTICS: the host's `lint-diagnostics` boundary
// validator REJECTS the whole message when `diagnostics.length` exceeds the cap,
// which would blank the Problems mirror entirely. Since prose findings (esp.
// filler-words) can be far denser than the sparse structural rules, a long
// document could realistically cross 2000. Under the cap the set is unchanged
// (position order preserved). Over the cap we keep EVERY `warning` (the sparse,
// structural rules) and fill the remaining budget with `info` findings — which
// include the dense advisory prose — so advisory prose can never evict a
// structural warning from the mirror (the same "prose never degrades structural"
// invariant the per-rule isolation gives the in-editor layer). Warnings are far
// under 2000 in practice; the trailing `.slice` is a defensive backstop for the
// pathological warning-only overflow. A partial mirror beats a rejected/blank
// one. The in-editor layer reads the uncapped lintField, so the cap never drops a
// finding there (a `wholeLine` finding has no underline by design — see
// buildLintDecorations — and surfaces via hover and the opt-in gutter); only the
// host Problems mirror is bounded. Why there is no Quoll-side overflow marker,
// and why the cap must stay above 1000: see the MARK_BY_SEVERITY comment above.
function capForWire(diagnostics: readonly LintDiagnostic[]): readonly LintDiagnostic[] {
  if (diagnostics.length <= MAX_LINT_DIAGNOSTICS) {
    return diagnostics;
  }
  const warnings = diagnostics.filter((d) => d.severity === "warning");
  const infos = diagnostics.filter((d) => d.severity === "info");
  const budget = Math.max(0, MAX_LINT_DIAGNOSTICS - warnings.length);
  return [...warnings, ...infos.slice(0, budget)]
    .sort((a, b) => a.from - b.from || a.to - b.to)
    .slice(0, MAX_LINT_DIAGNOSTICS);
}

// Bound a single diagnostic's message to the wire cap so ONE oversize message
// can never sink the whole `lint-diagnostics` batch. The host boundary validator
// (`isWebviewToHost`) rejects the entire message when ANY entry fails
// `isLintDiagnosticWire` (invoked via `.every(...)` over the batch) — including
// a `message` over MAX_LINT_MESSAGE_LENGTH — which would silently blank
// the Problems mirror for that doc. Rules that embed unbounded document text
// (e.g. duplicate-heading-text quotes the heading) can realistically cross the
// cap, so truncate HERE — the single choke point every rule funnels through — rather
// than per-rule. The host check stays as-is (defence in depth). The trailing "…"
// is included in the budget; a lone high surrogate at the cut is dropped so the
// truncation never emits an unpaired surrogate.
const ELLIPSIS = "…";
function truncateMessage(message: string): string {
  if (message.length <= MAX_LINT_MESSAGE_LENGTH) {
    return message;
  }
  let cut = MAX_LINT_MESSAGE_LENGTH - ELLIPSIS.length;
  const lastUnit = message.charCodeAt(cut - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    cut -= 1; // avoid splitting a surrogate pair at the boundary
  }
  return message.slice(0, cut) + ELLIPSIS;
}

// Exported for tests.
export function toWireDiagnostics(
  doc: Text,
  diagnostics: readonly LintDiagnostic[]
): LintDiagnosticWire[] {
  return capForWire(diagnostics).map((d) => {
    const start = doc.lineAt(d.from);
    const end = d.to <= start.to ? start : doc.lineAt(d.to); // most findings end on their first line
    return {
      startLine: start.number - 1,
      startCharacter: d.from - start.from,
      endLine: end.number - 1,
      endCharacter: d.to - end.from,
      severity: d.severity,
      code: d.code,
      message: truncateMessage(d.message),
    };
  });
}

// Mirror the editor's current advisory lint set out of CodeMirror to a sink
// (the host bridge in editor.ts posts it as a `lint-diagnostics` message → the
// Problems panel). Fires on every `setLintDiagnostics` effect (the debounced
// fresh compute) — NOT on the intermediate doc-change re-maps, so the host is
// updated at the lint cadence (at most one post per finished run), never per
// keystroke. The `setLintDiagnostics` transaction carries no doc change, so
// `view.state.doc` at update() time is the exact document the offsets index into.
// No mount-time constructor fire: in production the editor always mounts with an
// empty doc and real content arrives via a host reseed (a docChange that schedules
// the debounced compute → a `setLintDiagnostics` effect → the publisher posts),
// so a constructor fire would only ever post a redundant empty set during
// half-initialized mount (before the shell subscribes to host messages).
function lintDiagnosticsPublisher(
  sink: (diagnostics: readonly LintDiagnosticWire[]) => void
): Extension {
  return ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        for (const tr of update.transactions) {
          for (const effect of tr.effects) {
            if (effect.is(setLintDiagnostics)) {
              sink(toWireDiagnostics(update.state.doc, effect.value));
            }
          }
        }
      }
    }
  );
}

// Hover a marked range -> a tooltip listing every diagnostic covering the position.
// Mouse-affordance only, carries no ARIA (A11Y-04): a hoverTooltip is shown solely
// on pointer hover and is never focus- or keyboard-reachable, so a screen-reader /
// keyboard user never triggers it — a `role="tooltip"` here would advertise an AT
// relationship that no trigger fulfils. Its content (the finding messages + rule
// codes) is fully mirrored, per finding, into the Problems panel via the host
// DiagnosticCollection (quoll.lint.problems.enabled, ON by default), which is the
// keyboard/AT path.
const lintHoverTooltip = hoverTooltip((view, pos) => {
  const diagnostics = view.state.field(lintField, false);
  if (!diagnostics) {
    return null;
  }
  const hits = diagnosticsAt(diagnostics, pos);
  if (hits.length === 0) {
    return null;
  }
  let from = hits[0].from;
  let to = hits[0].to;
  for (const h of hits) {
    if (h.from < from) {
      from = h.from;
    }
    if (h.to > to) {
      to = h.to;
    }
  }
  return {
    pos: from,
    end: to,
    above: true,
    create() {
      const dom = document.createElement("div");
      dom.className = "quoll-lint-tooltip";
      for (const h of hits) {
        const row = document.createElement("div");
        row.className = "quoll-lint-tooltip-row";
        row.textContent = `${h.message} (${h.code})`;
        dom.appendChild(row);
      }
      return { dom };
    },
  };
});

// Severity-coloured wavy underlines + a VS Code-styled hover tooltip. Colours
// resolve from the same --vscode-* tokens the rest of the editor uses, so the
// lint surface follows the active theme with no JS bridge. Lint is the only
// hover tooltip in the editor, so styling .cm-tooltip-hover directly is safe.
const quollLintTheme = EditorView.theme({
  ".quoll-lint-mark-warning": {
    textDecoration: "underline wavy var(--vscode-editorWarning-foreground, #bf8803)",
    textDecorationSkipInk: "none",
  },
  ".quoll-lint-mark-info": {
    textDecoration: "underline wavy var(--vscode-editorInfo-foreground, #3794ff)",
    textDecorationSkipInk: "none",
  },
  ".cm-tooltip-hover": {
    backgroundColor: "var(--vscode-editorHoverWidget-background, var(--vscode-editor-background))",
    color: "var(--vscode-editorHoverWidget-foreground, var(--vscode-editor-foreground))",
    border:
      "1px solid var(--vscode-editorHoverWidget-border, var(--vscode-widget-border, transparent))",
    borderRadius: "3px",
  },
  ".quoll-lint-tooltip": {
    padding: "4px 8px",
    maxWidth: "32em",
    fontSize: "0.9em",
    fontFamily: "var(--vscode-font-family)",
    whiteSpace: "normal",
  },
  ".quoll-lint-tooltip-row + .quoll-lint-tooltip-row": {
    marginTop: "2px",
  },
});

// The advisory Markdown lint layer: recompute findings on change (debounced),
// underline them, and show the message on hover. Display-only (byte-identical
// round-trip) and independent of the host — it never blocks a write.
// Optional `sink`: when provided, a ViewPlugin publishes the current diagnostic
// set (as wire objects) on every debounced fresh compute, so the host can mirror
// them into VS Code's Problems panel. Omitting `sink` is
// backward-compatible — existing callers and tests that pass no argument are
// unaffected.
export function quollLint(sink?: (diagnostics: readonly LintDiagnosticWire[]) => void): Extension {
  const base = [
    lintField,
    lintDecorationsField,
    lintComputePlugin,
    lintHoverTooltip,
    quollLintTheme,
  ];
  return sink ? [...base, lintDiagnosticsPublisher(sink)] : base;
}
