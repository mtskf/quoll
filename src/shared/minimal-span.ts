// The string prefix/suffix scan behind the host write path's `minimalEditSpan`
// (src/extension/document-write/minimal-edit.ts, fuzz-verified by its property
// test): it reduces a whole-document replace to the smallest single contiguous
// span by trimming the longest common prefix, then the longest common suffix
// that does not reach back past that prefix.
//
// The webview reseed's `computeReseedChange` (src/webview/cm/seed.ts) applies the
// SAME algorithm but cannot call this core: it holds two CodeMirror `Text` trees,
// and this scan needs O(1) random access (`slice` / `charCodeAt`) that `Text` does not
// offer. Flattening both docs to reuse this would defeat the reseed's whole point
// (avoid materialising two full-document strings on a large uncapped reseed), so
// it walks the trees chunk-by-chunk instead — a hand-rolled mirror of this logic,
// kept in lockstep by the parity test in test/webview/cm-seed-reseed-change.test.ts.
//
// Returns the two run LENGTHS, not a {from,to} span, because the host layers its
// own transform on top: it snaps boundaries out of CRLF and surrogate pairs
// (mutating BOTH counts) before deriving from/to, then slices its `insert`
// (`string.slice`) from [prefix, len - suffix).
//
// Offsets are UTF-16 code units (`charCodeAt`) — the unit the host measures in
// (VS Code positionAt). Pure + dependency-free so it can live in src/shared/
// (no vscode, no DOM).

// Compare whole blocks first: `slice` + `===` runs natively, about 13-50x faster
// than a per-unit loop at 1 MB (PERF-log.md, PERF-04). The per-unit loops then
// settle the remainder, so the block size affects speed only, never the result.
const BLOCK_SIZE = 1024;

/** Longest common prefix + suffix lengths of `oldText`/`newText`, in UTF-16
 *  code units. `suffix` never reaches back past `prefix` on either side, so
 *  `from = prefix` and `to = oldLen - suffix` always form a non-negative span
 *  even when the two shared runs overlap (e.g. "aaa" -> "aa").
 *  `blockSize` must be a positive integer (a code-unit count, not checked). It is
 *  a parameter only so tests can pin small blocks; production callers omit it. */
export function commonAffixLengths(
  oldText: string,
  newText: string,
  blockSize = BLOCK_SIZE
): { prefix: number; suffix: number } {
  const oldLen = oldText.length;
  const newLen = newText.length;
  const maxPrefix = Math.min(oldLen, newLen);
  let prefix = 0;
  while (
    prefix + blockSize <= maxPrefix &&
    oldText.slice(prefix, prefix + blockSize) === newText.slice(prefix, prefix + blockSize)
  ) {
    prefix += blockSize;
  }
  while (prefix < maxPrefix && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }
  // Cap the suffix at the chars the prefix has not already claimed (prevents a
  // negative-length span when the two shared runs overlap, e.g. "aaa" -> "aa").
  const maxSuffix = maxPrefix - prefix;
  let suffix = 0;
  while (
    suffix + blockSize <= maxSuffix &&
    oldText.slice(oldLen - suffix - blockSize, oldLen - suffix) ===
      newText.slice(newLen - suffix - blockSize, newLen - suffix)
  ) {
    suffix += blockSize;
  }
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffix) === newText.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix++;
  }
  return { prefix, suffix };
}
