// Pure view-state codec: capture the editor's view (primary selection, folds,
// scroll anchor) into the wire shape, and turn a saved wire state into a
// validated restore plan for the live document.
//
// Integrity: offsets are only meaningful against the exact text they were
// captured on, so a restore whose `docLength` + `docHash` do not match the live
// document drops folds and selection (never misfold, never a caret inside a
// stale structure) and only clamps the scroll anchor. Even on a match each fold
// is re-validated against the live tree with `foldable()`.
//
// The plan carries offsets and effects only: it never constructs a `Text`
// (`Text.of`, `ChangeSet.fromJSON`, `EditorState.fromJSON`), so restoring can
// never change the document.
import { foldable, foldEffect, foldedRanges } from "@codemirror/language";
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
  const folds: [number, number][] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    if (folds.length >= MAX_VIEW_STATE_FOLDS) {
      return false;
    }
    folds.push([from, to]);
    return undefined;
  });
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
    const kept: { from: number; to: number }[] = [];
    for (const [from, to] of saved.folds) {
      if (from > doc.length) {
        continue;
      }
      const line = doc.lineAt(from);
      const range = foldable(state, line.from, line.to);
      if (range !== null && range.from === from && range.to === to) {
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
