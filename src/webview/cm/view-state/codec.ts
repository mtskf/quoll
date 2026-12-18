// Pure view-state codec: capture the editor's view (primary selection, folds,
// scroll anchor) into the wire shape, and turn a saved wire state into a
// validated restore plan for the live document.
//
// Integrity: offsets are only meaningful against the exact text they were
// captured on, so a restore whose `docLength` + `docHash` do not match the live
// document drops folds and selection (never misfold, never a caret inside a
// stale structure) and only clamps the scroll anchor. On a match the folds are
// replayed exactly as recorded, after a bounds check only: the text is
// byte-identical, so the ranges mean what they meant when saved. They are not
// re-validated with `foldable()` — CodeMirror's fold field never consults it
// (it holds any range, and every unfold path works on any range), and
// `foldable()` needs a syntax tree that a budget-limited parse may not reach
// (the background ParseWorker stops around viewport.to + 100000).
//
// The plan carries offsets and effects only: it never constructs a `Text`
// (`Text.of`, `ChangeSet.fromJSON`, `EditorState.fromJSON`), so restoring can
// never change the document.
import { foldEffect, foldedRanges } from "@codemirror/language";
import { EditorSelection, type EditorState, type StateEffect, type Text } from "@codemirror/state";
import {
  MAX_LINT_COORDINATE,
  MAX_VIEW_STATE_FOLDS,
  type ViewStateWire,
} from "../../../shared/protocol.js";
import { fnv1aChunks } from "../../../shared/view-state-hash.js";

/** A scroll position as `{anchor, offset}`: `anchor` is the document offset of
 *  the line block at the viewport top, `offset` the signed CSS-pixel distance
 *  from that block's top to the viewport top (negative inside the top inset). */
export type ScrollPair = { anchor: number; offset: number };

/** "Scrolled to the native top": the restore loop turns it into
 *  `scrollTop = 0` (its write clamps at the native minimum). Never `{0, 0}`,
 *  which means "first line at the viewport top" and would scroll the editor's
 *  top inset away. */
export const NATIVE_TOP_SCROLL: ScrollPair = Object.freeze({
  anchor: 0,
  offset: -MAX_LINT_COORDINATE,
});

export type ViewStateRestorePlan = {
  selection: EditorSelection | null;
  scroll: ScrollPair;
  folds: StateEffect<unknown>[];
};

const hashCache = new WeakMap<Text, string>();

/** `fnv1aChunks` over the LF text. Memoised per `Text` (immutable). */
// Exported for tests.
export function hashDoc(doc: Text): string {
  let hash = hashCache.get(doc);
  if (hash === undefined) {
    hash = fnv1aChunks(doc.iter());
    hashCache.set(doc, hash);
  }
  return hash;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function captureViewState(state: EditorState, scroll: ScrollPair): ViewStateWire {
  const { anchor, head } = state.selection.main;
  // The first MAX_VIEW_STATE_FOLDS in document order. `iter()` is ordered
  // across the set's layers; `between` visits one layer before the next, so a
  // nested fold could lose its slot to a later outer one at the cap.
  const folds: [number, number][] = [];
  for (
    const cursor = foldedRanges(state).iter();
    cursor.value !== null && folds.length < MAX_VIEW_STATE_FOLDS;
    cursor.next()
  ) {
    folds.push([cursor.from, cursor.to]);
  }
  return {
    docLength: state.doc.length,
    docHash: hashDoc(state.doc),
    anchor,
    head,
    scrollAnchor: clamp(Math.round(scroll.anchor), 0, state.doc.length),
    scrollOffset: clamp(scroll.offset, -MAX_LINT_COORDINATE, MAX_LINT_COORDINATE),
    folds,
  };
}

export function planViewStateRestore(
  state: EditorState,
  saved: ViewStateWire
): ViewStateRestorePlan {
  try {
    const { doc } = state;
    const scrollAnchor = Math.min(saved.scrollAnchor, doc.length);
    const matches = saved.docLength === doc.length && saved.docHash === hashDoc(doc);
    if (!matches) {
      // A top-inset offset stays meaningful on any document (anchor 0 is always
      // the first block); any other offset is relative to a block that may have
      // moved, so it collapses to the block top.
      const keepOffset = saved.scrollAnchor === 0 && saved.scrollOffset <= 0;
      return {
        selection: null,
        scroll: { anchor: scrollAnchor, offset: keepOffset ? saved.scrollOffset : 0 },
        folds: [],
      };
    }
    // Bounds only (the wire validator checks the same; re-checked here so the
    // planner never depends on it), deduplicated.
    const kept: { from: number; to: number }[] = [];
    for (const [from, to] of saved.folds) {
      if (
        Number.isInteger(from) &&
        Number.isInteger(to) &&
        from >= 0 &&
        from < to &&
        to <= doc.length &&
        !kept.some((r) => r.from === from && r.to === to)
      ) {
        kept.push({ from, to });
      }
    }
    // The fold field inserts a batch in one RangeSet update, which throws on
    // unsorted ranges; the wire guarantees no order. Outer before inner.
    kept.sort((a, b) => a.from - b.from || b.to - a.to);
    // CM clears a fold the selection head lies strictly inside, so keep the
    // fold and drop the selection instead.
    const head = saved.head;
    const headInsideFold = kept.some((r) => r.from < head && head < r.to);
    return {
      selection: headInsideFold ? null : EditorSelection.single(saved.anchor, head),
      scroll: { anchor: scrollAnchor, offset: saved.scrollOffset },
      folds: kept.map((r) => foldEffect.of(r)),
    };
  } catch {
    return { selection: null, scroll: NATIVE_TOP_SCROLL, folds: [] };
  }
}
