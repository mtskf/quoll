// Test-side mirror of src/shared/view-state-hash.ts `fnv1aChunks`.
//
// Why duplicate: the E2E suite compiles to CommonJS with rootDir `.` and cannot
// import from src/ (see ./constants.ts). The vitest guard
// test/shared/view-state-hash-mirror.test.ts asserts this copy and the
// production function agree, so the E2E fixture hash cannot drift.

export function fnv1aChunks(chunks: Iterable<string>): string {
  let hash = 0x811c9dc5;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      hash ^= chunk.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
