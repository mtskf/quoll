// Readers that turn every changed-range-bounded field's value into comparable strings, for
// the differential suites that hold a bounded field against a full rebuild:
// cm-structural-guard-fuzz.test.ts, cm-frontier-mapped-oracle.test.ts and
// fenced-code/cm-fenced-collapse-bounded.test.ts. One copy, so a field whose value grows a
// new reusable part is added to every differential at once.
import type { EditorState, RangeSet } from "@codemirror/state";
import type { Decoration, DecorationSet, GutterMarker } from "@codemirror/view";
import { calloutMarkerConcealField } from "../../../src/webview/cm/decorations/callout-marker-conceal.js";
import {
  fencedCodeCollapseField,
  fencedCodeCollapseFieldFullRecompute,
} from "../../../src/webview/cm/fenced-code/fenced-code-collapse.js";
import {
  headingFoldGutterLineClass,
  headingRhythmFoldGutterLineClass,
  listFoldGutterLineClass,
} from "../../../src/webview/cm/fold/index.js";
import { imageBlockField } from "../../../src/webview/cm/image/image-field.js";
import { ImageBlockWidget } from "../../../src/webview/cm/image/image-widget.js";
import { tableBlockField } from "../../../src/webview/cm/table/table-field.js";
import { recordsOf } from "./structural-records.js";

/** Typed against the fields' REAL value type. `elementClass` is the only thing here that
 *  distinguishes one gutter marker from another — the three fold fields emit
 *  `quoll-fold-heading-1..3` at ranges that are identical whichever level is tagged — so a
 *  hand-rolled `unknown` + cast would let a marker refactor that drops the property degrade
 *  every entry to `from-to:undefined` on BOTH sides, silently reducing the differential to
 *  range-only. With the real type that refactor is a compile error. */
export function serializeGutter(set: RangeSet<GutterMarker>): string {
  const out: string[] = [];
  const c = set.iter();
  while (c.value) {
    out.push(`${c.from}-${c.to}:${c.value.elementClass}`);
    c.next();
  }
  return out.join("|");
}

/** Each emitted image decoration's range and rendered payload. */
function serializeImages(set: ReturnType<typeof Decoration.set>): string {
  const out: string[] = [];
  const c = set.iter();
  while (c.value) {
    const w = (c.value.spec as { widget?: unknown }).widget;
    out.push(
      w instanceof ImageBlockWidget
        ? `${c.from}-${c.to}:${w.alt}:${String(w.safeUrl)}:${w.slice}`
        : `${c.from}-${c.to}:?`
    );
    c.next();
  }
  return out.join("|");
}

/** Every bounded field's value, keyed by field part. The state must mount the fold, table,
 *  image and callout fields; the fenced columns are added only when
 *  `fencedCodeCollapseField` is mounted.
 *
 *  Image is read TWICE on purpose: `records` is what the bounded path reuses, and it holds
 *  images on selected lines that `decorations` filters out, so a stale retained record can
 *  be invisible in the decorations on both sides.
 *
 *  Fenced: only the expansion-INDEPENDENT columns. A field created fresh starts with an
 *  empty expansion set, so `key` membership, `expanded`, `decoFrom` / `decoTo` and the
 *  decoration ranges legitimately differ from a state with a sticky-expanded fence. Those go
 *  through `fencedMismatches`, which compares against a full-recompute field that saw the
 *  same history. */
export function boundedFieldSnapshot(state: EditorState): Record<string, string> {
  const callout = state.field(calloutMarkerConcealField);
  const out: Record<string, string> = {
    table: JSON.stringify(recordsOf(state.field(tableBlockField).records)),
    imageRecords: JSON.stringify(recordsOf(state.field(imageBlockField).records)),
    image: serializeImages(state.field(imageBlockField).decorations),
    // The WHOLE callout value: `records` / `markers` / `zones` are what the selection-only
    // path reuses, so comparing `decorations` alone would miss a stale record.
    calloutRecords: JSON.stringify(callout.records),
    calloutMarkers: JSON.stringify(callout.markers),
    calloutZones: JSON.stringify(callout.zones),
    foldHeading: serializeGutter(state.field(headingFoldGutterLineClass)),
    foldList: serializeGutter(state.field(listFoldGutterLineClass)),
    foldRhythm: serializeGutter(state.field(headingRhythmFoldGutterLineClass)),
  };
  const fenced = state.field(fencedCodeCollapseField, false);
  if (fenced !== undefined) {
    out.fencedGeometry = JSON.stringify(
      fenced.blocks.map((b) => [b.blockFrom, b.blockTo, b.hiddenCount])
    );
  }
  return out;
}

export interface FencedRow {
  key: number;
  blockFrom: number;
  blockTo: number;
  expanded: boolean;
  hiddenCount: number;
  decoFrom: number;
  decoTo: number;
}

/** The fenced field's rows; `full` reads the full-recompute oracle field. */
export function fencedRows(state: EditorState, full: boolean): FencedRow[] {
  const s = state.field(full ? fencedCodeCollapseFieldFullRecompute : fencedCodeCollapseField);
  return s.blocks.map((b) => ({
    key: b.key,
    blockFrom: b.blockFrom,
    blockTo: b.blockTo,
    expanded: b.expanded,
    hiddenCount: b.hiddenCount,
    decoFrom: b.decoFrom,
    decoTo: b.decoTo,
  }));
}

export function decoRanges(set: DecorationSet): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  const iter = set.iter();
  while (iter.value !== null) {
    out.push({ from: iter.from, to: iter.to });
    iter.next();
  }
  return out;
}

/** Every history-dependent part of the bounded fenced field against the full-recompute
 *  field mounted beside it (both see the same transactions, so the same expansion
 *  history): the rows (compare blocks, not only decorations — expanded point widgets hide
 *  `blockTo`), the decoration ranges, and the retained `expanded` key set, which keeps keys
 *  past the parse frontier that neither field has a row for. Returns the names of the parts
 *  that differ; empty when equivalent. */
export function fencedMismatches(state: EditorState): string[] {
  const bounded = state.field(fencedCodeCollapseField);
  const full = state.field(fencedCodeCollapseFieldFullRecompute);
  const out: string[] = [];
  if (JSON.stringify(fencedRows(state, false)) !== JSON.stringify(fencedRows(state, true))) {
    out.push("fencedRows");
  }
  if (
    JSON.stringify(decoRanges(bounded.decorations)) !== JSON.stringify(decoRanges(full.decorations))
  ) {
    out.push("fencedDecorations");
  }
  const keys = (s: ReadonlySet<number>) => JSON.stringify([...s].sort((a, b) => a - b));
  if (keys(bounded.expanded) !== keys(full.expanded)) {
    out.push("fencedExpandedKeys");
  }
  return out;
}
