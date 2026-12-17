/**
 * FNV-1a 32-bit hash over a sequence of string chunks, as 8 lowercase hex
 * characters. Used as the view-state integrity check (`ViewStateWire.docHash`):
 * a restore whose saved hash no longer matches the live document drops its
 * folds and selection rather than misapplying stale offsets.
 *
 * Hashes UTF-16 code units (the unit CodeMirror offsets count), so the result
 * depends only on the concatenated text, never on how it is chunked — the
 * webview feeds `Text.iter()` chunks, the E2E feeds one LF string.
 *
 * Zero imports: both sides of the bridge (and the E2E) consume it.
 */
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function fnv1aChunks(chunks: Iterable<string>): string {
  let hash = FNV_OFFSET_BASIS;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      hash ^= chunk.charCodeAt(i);
      hash = Math.imul(hash, FNV_PRIME);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
