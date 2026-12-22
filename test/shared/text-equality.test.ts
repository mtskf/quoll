import { describe, expect, it, vi } from "vitest";
import { sameTextIgnoringEol } from "../../src/shared/text-equality.js";
import { EOL_PAIRS } from "./eol-pair-table.js";

// BEHAVIOUR ONLY. Nothing below is a type assertion.
describe("sameTextIgnoringEol", () => {
  for (const { label, a, b, expected } of EOL_PAIRS) {
    it(`${label}: ${expected ? "equal" : "different"}`, () => {
      expect(sameTextIgnoringEol(a, b)).toBe(expected);
      // Symmetric: both sides of the wire ask the question in whichever order
      // their own state shape gives them, so an asymmetric implementation would
      // make the two sides disagree on the same pair.
      expect(sameTextIgnoringEol(b, a)).toBe(expected);
    });
  }

  it("normalises every EOL in a multi-line document, not just the first", () => {
    // The replace is global; a non-global regex would pass every row above
    // (each has one line break) and still mis-compare real documents.
    expect(sameTextIgnoringEol("a\r\nb\r\nc", "a\nb\nc")).toBe(true);
    expect(sameTextIgnoringEol("a\r\nb\r\nc", "a\nb\nd")).toBe(false);
  });

  it("does not equate a line break with its absence", () => {
    expect(sameTextIgnoringEol("ab", "a\nb")).toBe(false);
  });
});

// PERF-03: the helper skips the EOL fold when neither operand holds a `\r` —
// with only LF line breaks the fold is the identity, so the fold-and-compare can
// only repeat the `a === b` that already failed. Two pins: the OUTPUT must equal
// the pre-fast-path implementation on every input (this predicate is the update
// loop guard's own compare on both sides of the wire, so a wrong verdict is a
// lost-keystroke or a missed foreign-bytes race, not a perf regression), and the
// fold must not RUN for LF-only operands (the point of the change).
describe("sameTextIgnoringEol — LF fast path", () => {
  /** The implementation before the fast path, verbatim: the oracle. */
  const oracle = (a: string, b: string): boolean =>
    a === b || a.replace(/\r\n|\r|\n/g, "\n") === b.replace(/\r\n|\r|\n/g, "\n");

  // mulberry32: deterministic seeded PRNG (no Math.random; reproducible CI).
  const rng = (seed: number) => () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const EOLS = ["\n", "\r\n", "\r"];
  const TOKENS = ["a", "b", " ", ...EOLS];
  const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;

  it("matches the pre-fast-path implementation on LF / CRLF / lone CR / mixed pairs", () => {
    const r = rng(0x5eed);
    let equalPairs = 0;
    for (let i = 0; i < 5000; i++) {
      const tokens = Array.from({ length: Math.floor(r() * 12) }, () => pick(r, TOKENS));
      const a = tokens.join("");
      // b re-spells a's line breaks (so EOL-equal pairs are common, not luck) and
      // sometimes also changes one token (so unequal pairs are common too).
      const bTokens = tokens.map((t) => (EOLS.includes(t) && r() < 0.5 ? pick(r, EOLS) : t));
      if (bTokens.length > 0 && r() < 0.3) {
        bTokens[Math.floor(r() * bTokens.length)] = pick(r, TOKENS);
      }
      const b = bTokens.join("");
      const expected = oracle(a, b);
      if (expected) {
        equalPairs++;
      }
      expect(sameTextIgnoringEol(a, b), JSON.stringify([a, b])).toBe(expected);
      expect(sameTextIgnoringEol(b, a), JSON.stringify([b, a])).toBe(expected);
    }
    // The generator must exercise BOTH verdicts, or the oracle compare is half-vacuous.
    expect(equalPairs).toBeGreaterThan(1000);
    expect(equalPairs).toBeLessThan(4500);
  });

  it("does not run the EOL fold when neither operand holds a CR", () => {
    const replace = vi.spyOn(String.prototype, "replace");
    try {
      expect(sameTextIgnoringEol("a\nb\nc", "a\nb\nd")).toBe(false);
      expect(sameTextIgnoringEol("", "a\n")).toBe(false);
      expect(replace).not.toHaveBeenCalled();
      // Control: a CR on either side still folds — the spy can see the fold.
      expect(sameTextIgnoringEol("a\r\nb", "a\nb")).toBe(true);
      expect(replace).toHaveBeenCalled();
    } finally {
      replace.mockRestore();
    }
  });
});
