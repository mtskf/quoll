// Counts a search query's matches over the whole document for the find widget,
// without holding up typing. A string search costs roughly 65 ms per MB, and a
// query with no match pays that in full however low the match cap is, so the
// scan is cut into windows and yields between slices.

import type { SearchQuery } from "@codemirror/search";
import type { EditorState } from "@codemirror/state";

/** Matches counted before the total reads "N+" (VS Code's own limit). */
const MATCH_CAP = 19_999;
/** Characters scanned between two looks at the clock (about 3 ms). A document
 *  that fits in one window is counted synchronously. */
const WINDOW_CHARS = 50_000;
/** Main-thread time one slice may take before it yields. */
const SLICE_MS = 8;

export type MatchResult = {
  total: number;
  /** There are more matches than `total`. */
  capped: boolean;
  /** 0-based index of the match that is exactly [from, to), or -1. */
  indexOf: (from: number, to: number) => number;
};

const NO_MATCHES: MatchResult = { total: 0, capped: false, indexOf: () => -1 };

export class MatchCounter {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly onDone: (result: MatchResult) => void) {}

  /** Count `query` in `state`, dropping any count still in progress. */
  start(state: EditorState, query: SearchQuery): void {
    this.cancel();
    if (!query.valid) {
      this.onDone(NO_MATCHES);
      return;
    }
    const scan = scanMatches(state, query);
    if (state.doc.length <= WINDOW_CHARS) {
      this.run(scan);
    } else {
      this.schedule(scan);
    }
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(scan: Generator<void, MatchResult>): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run(scan);
    }, 0);
  }

  private run(scan: Generator<void, MatchResult>): void {
    const deadline = performance.now() + SLICE_MS;
    do {
      const step = scan.next();
      if (step.done) {
        this.onDone(step.value);
        return;
      }
    } while (performance.now() < deadline);
    this.schedule(scan);
  }
}

/** Yields after each window. Finds the same non-overlapping matches as one
 *  uninterrupted cursor: a string match depends only on where the scan resumes,
 *  so the next window starts at the window edge, or past a match across it. */
function* scanMatches(state: EditorState, query: SearchQuery): Generator<void, MatchResult> {
  const { length } = state.doc;
  // A regexp can match across any distance, so it is not cut into windows. It
  // does not need to be: a scan runs at about 1 ms per MB for ordinary patterns.
  const windowSize = query.regexp ? length : WINDOW_CHARS;
  // Room for a match that starts at the end of a window. The cursor compares
  // NFKD-normalised text, in which one document character is at least half as
  // long as it was (an astral letter folding to ASCII).
  const overlap = 2 * query.search.normalize("NFKD").length;
  const froms: number[] = [];
  const tos: number[] = [];
  let pos = 0;
  // At least one pass: a zero-width regexp matches even an empty document.
  do {
    const end = Math.min(length, pos + windowSize);
    const cursor = query.getCursor(state, pos, Math.min(length, end + overlap));
    pos = end;
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const { from, to } = next.value;
      if (froms.length === MATCH_CAP) {
        return createResult(froms, tos, true);
      }
      froms.push(from);
      tos.push(to);
      pos = Math.max(end, to);
    }
    yield;
  } while (pos < length);
  return createResult(froms, tos, false);
}

function createResult(froms: number[], tos: number[], capped: boolean): MatchResult {
  return {
    total: froms.length,
    capped,
    indexOf(from, to) {
      let low = 0;
      let high = froms.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (froms[mid] < from) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      return froms[low] === from && tos[low] === to ? low : -1;
    },
  };
}
