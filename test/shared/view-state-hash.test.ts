import { describe, expect, it } from "vitest";

import { fnv1aChunks } from "../../src/shared/view-state-hash.js";

describe("fnv1aChunks", () => {
  it("is 8 lowercase hex characters", () => {
    for (const s of ["", "a", "hello\nworld", "日本語 😀"]) {
      expect(fnv1aChunks([s])).toMatch(/^[0-9a-f]{8}$/);
    }
  });

  it("is invariant under chunking", () => {
    expect(fnv1aChunks(["ab", "c"])).toBe(fnv1aChunks(["abc"]));
    expect(fnv1aChunks(["", "a", "", "bc", ""])).toBe(fnv1aChunks(["abc"]));
    expect(fnv1aChunks([])).toBe(fnv1aChunks([""]));
  });

  it("differs on a one-character change", () => {
    expect(fnv1aChunks(["abc"])).not.toBe(fnv1aChunks(["abd"]));
    expect(fnv1aChunks(["# A\n\ntext"])).not.toBe(fnv1aChunks(["# A\n\ntexT"]));
  });

  it("matches the FNV-1a 32-bit offset basis for the empty input", () => {
    expect(fnv1aChunks([])).toBe("811c9dc5");
  });
});
