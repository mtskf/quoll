// StateField that renders a file-leading YAML frontmatter fence and drives its
// C8b reveal lifecycle. Holds a RevealState (reveal-state.ts); every view
// artefact below derives from it:
//   - decorations: a `block: true` read-only widget over [0, span.to] ONLY when
//     collapsed; revealed shows the raw source (no decoration).
//   - atomicRanges: the same span ONLY when collapsed (caret skips the opaque
//     block); revealed source is freely navigable.
//   - transactionFilter: read-only (veto a transaction touching the CLOSED
//     interval [0, span.to]; a Replace All drops only its span-side matches)
//     ONLY when collapsed — EXCEPT a
//     whole-block-covering bulk replace (select-all → type/Delete; see the
//     `transactionFilterFor` JSDoc).
//     A `changeFilter` range-array is NOT
//     enough — its boundaries are OPEN, so a zero-width insertion at 0 or at
//     span.to is admitted, and atomicRanges' caret-skip only fires on the strict
//     interior, letting a keystroke corrupt the `---` opener/closer. Host
//     reseeds (hostDocumentReseed annotation) always pass, in every state. NOTE:
//     keyed on hostDocumentReseed, NOT addToHistory — `addToHistory=false` is a
//     generic history flag, not a host-reseed marker.
//   - quollSyntaxExclusionZones: the span range whenever a span exists, so
//     inline marks + list-hang-indent drop inside the frontmatter whether shown
//     OR revealed (de-markdown in all states).
//
// Does NOT contribute to quollBlockReplaceZones (that drives shown-widget arrow
// navigation, meaningless here; reveal navigation is the custom ArrowUp keymap +
// click handler). Block widgets MUST come from a StateField (CM forbids a
// ViewPlugin `block: true` replace).

import {
  ChangeSet,
  type ChangeSpec,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

import { quollSyntaxExclusionZones } from "../decorations/orchestrator.js";
import { hostDocumentReseed } from "../host-reseed.js";
import { FrontmatterBlockWidget } from "./frontmatter-widget.js";
import {
  initialRevealState,
  isWritable,
  nextRevealState,
  type RevealState,
  writabilityFacets,
} from "./reveal-state.js";

/** The collapsed span as a bare atomic range (empty in every other state) — for
 *  the atomicRanges provider, which only reads each range's from/to to skip the
 *  caret over the opaque block (verified against @codemirror/view: skipAtomicRanges
 *  never touches the decoration value). No widget, no `canWrite`: building either
 *  here would be pure waste on a hot path that fires on every cursor move. */
function collapsedRanges(rs: RevealState): DecorationSet {
  if (rs.kind !== "collapsed") {
    return Decoration.none;
  }
  return Decoration.set([Decoration.replace({}).range(rs.span.from, rs.span.to)]);
}

/** The collapsed block-replace widget set (empty in every other state) — for the
 *  decorations provider. `canWrite` is baked into the widget so the
 *  writability-gated aria-description stays in lockstep with the document's real
 *  write access (frontmatter-widget.ts). */
function collapsedWidgetSet(rs: RevealState, canWrite: boolean): DecorationSet {
  if (rs.kind !== "collapsed") {
    return Decoration.none;
  }
  return Decoration.set([
    Decoration.replace({
      widget: new FrontmatterBlockWidget(rs.span.body, rs.span.slice, canWrite),
      block: true,
    }).range(rs.span.from, rs.span.to),
  ]);
}

/** Read-only guard. Host reseeds (hostDocumentReseed) rewrite the whole doc and
 *  must pass untouched in every state. Otherwise: when collapsed, DROP every
 *  change that touches the CLOSED interval [0, span.to] — a body change has
 *  fromA > span.to so it is kept, while a boundary insertion at 0 or at span.to
 *  (which a `changeFilter` range-array would admit through its OPEN boundaries)
 *  is dropped. For a Replace All (`input.replace.all`) only the span-side
 *  changes go, so its body matches still apply instead of a silent no-op
 *  (`withoutSpanChanges`); every other mixed transaction is vetoed whole,
 *  because its changes may be coupled (moveLine, drag-move). The
 *  reveal dispatch (effect + selection, no doc change) has empty changes →
 *  passes. When revealed/absent, allow.
 *
 *  EXCEPTION — bulk replace (select-all → type/Delete): when a NON-EMPTY
 *  selection that spans the WHOLE document (or the whole frontmatter block AND on
 *  into the body) is being rewritten by a change that covers the whole span
 *  [span.from, span.to], the transaction is allowed. The collapsed frontmatter is
 *  overwritten together with the body in one clean edit — it is never left
 *  half-corrupt (re-detection then collapses whatever valid frontmatter remains,
 *  or goes absent). Without this the veto would drop the whole transaction and the
 *  keystroke would be a SILENT no-op (even the body would not change). The signal
 *  is the covering *selection*, not change geometry:
 *    - a Backspace at the boundary (empty cursor, atomicRanges expands the delete
 *      to [0, span.to]) has NO covering RANGE selection → stays vetoed;
 *    - a selection of EXACTLY [0, span.to] in a document that still has body past
 *      the block is a block-ONLY selection, not a bulk replace → stays vetoed (it
 *      must NOT silently delete the metadata card while the body survives);
 *    - a frontmatter-only doc (span.to === doc length) IS the whole document, so
 *      a whole-doc selection is allowed even though it ends AT span.to.
 *  Hence the selection must reach past span.to into the body OR reach doc end. */
function transactionFilterFor(
  rs: RevealState
): (tr: Transaction) => Transaction | TransactionSpec | readonly [] {
  return (tr) => {
    if (tr.annotation(hostDocumentReseed) === true) {
      return tr;
    }
    if (rs.kind !== "collapsed") {
      return tr;
    }
    const { span } = rs;
    const docLength = tr.startState.doc.length;
    const selectionCoversSpan = tr.startState.selection.ranges.some(
      (r) => !r.empty && r.from <= span.from && (r.to > span.to || r.to >= docLength)
    );

    const kept: ChangeSpec[] = [];
    const dropped: ChangeSpec[] = [];
    let changeCoversSpan = false;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      (fromA <= span.to ? dropped : kept).push({ from: fromA, to: toA, insert: inserted });
      if (fromA <= span.from && toA >= span.to) {
        changeCoversSpan = true;
      }
    });
    if (dropped.length === 0 || (selectionCoversSpan && changeCoversSpan)) {
      return tr;
    }
    // Partial-drop only Replace All: its changes are independent matches. Any
    // other mixed transaction may be two halves of one operation (moveLine's
    // delete + insert, a drag-move's delete + drop) — applying half corrupts or
    // loses text, so it keeps the whole-transaction veto.
    if (kept.length === 0 || !tr.isUserEvent("input.replace.all")) {
      return [];
    }
    return withoutSpanChanges(tr, kept, dropped);
  };
}

/** Rebuild `tr` with only its `kept` changes. The selection and effects were
 *  resolved against the FULL change set, so map them back out of the dropped
 *  part: full = kept ∘ droppedAfterKept, hence the kept-only document is
 *  reached from the full one by `droppedAfterKept.invertedDesc`. Annotations are
 *  not enumerable on a Transaction, so the standard ones that steer history and
 *  input handling are carried over by name (Replace All is `input.replace.all`). */
function withoutSpanChanges(
  tr: Transaction,
  kept: ChangeSpec[],
  dropped: ChangeSpec[]
): TransactionSpec {
  const length = tr.startState.doc.length;
  const keptSet = ChangeSet.of(kept, length);
  const back = ChangeSet.of(dropped, length).map(keptSet).invertedDesc;
  const annotations = [];
  const userEvent = tr.annotation(Transaction.userEvent);
  if (userEvent !== undefined) {
    annotations.push(Transaction.userEvent.of(userEvent));
  }
  const addToHistory = tr.annotation(Transaction.addToHistory);
  if (addToHistory !== undefined) {
    annotations.push(Transaction.addToHistory.of(addToHistory));
  }
  return {
    changes: keptSet,
    selection: tr.newSelection.map(back),
    effects: StateEffect.mapEffects(tr.effects, back),
    annotations,
    scrollIntoView: tr.scrollIntoView,
  };
}

/** De-markdown zone — the span range whenever a span exists (any reveal state). */
function exclusionRanges(rs: RevealState): readonly { from: number; to: number }[] {
  if (rs.kind === "collapsed" || rs.kind === "revealed") {
    return [{ from: rs.span.from, to: rs.span.to }];
  }
  return [];
}

export const frontmatterBlockField = StateField.define<RevealState>({
  create: (state: EditorState) => initialRevealState(state),
  update: (prev, tr) => nextRevealState(prev, tr),
  provide: (f) => [
    // Depend on the writability facets too: a read-only flip is a config-only
    // reconfigure that leaves the reveal-state value (and so `f`) reference-
    // unchanged, so `.from(f, …)` alone would never rebuild the widget and its
    // baked aria-description would go stale.
    EditorView.decorations.compute([f, ...writabilityFacets], (state) =>
      collapsedWidgetSet(state.field(f), isWritable(state))
    ),
    // atomicRanges is writability-invariant (the caret skips the collapsed span
    // either way) so it stays keyed on `f` alone — and reads only each range's
    // from/to, so it takes the bare range set, never a widget.
    EditorView.atomicRanges.from(f, (rs) => () => collapsedRanges(rs)),
    EditorState.transactionFilter.from(f, transactionFilterFor),
    quollSyntaxExclusionZones.from(f, exclusionRanges),
  ],
});
