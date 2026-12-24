import { describe, expect, it } from "vitest";
import { commonAffixLengths } from "../../src/shared/minimal-span.js";

// Oracle: the plain one-code-unit-at-a-time definition of the two runs. The
// block compare in src is only a faster way to reach these exact numbers.
function linearAffixLengths(a: string, b: string): { prefix: number; suffix: number } {
  const cap = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < cap && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < cap - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix++;
  }
  return { prefix, suffix };
}

/** First input where the two disagree, or null (one assertion per sweep). */
function firstMismatch(pairs: Iterable<[string, string]>, blockSize?: number) {
  for (const [a, b] of pairs) {
    const actual = commonAffixLengths(a, b, blockSize);
    const expected = linearAffixLengths(a, b);
    if (actual.prefix !== expected.prefix || actual.suffix !== expected.suffix) {
      return { a, b, blockSize, actual, expected };
    }
  }
  return null;
}

function* allPairs(alphabet: string[], maxUnits: number): Generator<[string, string]> {
  const words = [""];
  for (let i = 0; i < words.length; i++) {
    if (words[i].length < maxUnits) {
      words.push(...alphabet.map((unit) => words[i] + unit));
    }
  }
  for (const a of words) {
    for (const b of words) {
      yield [a, b];
    }
  }
}

describe("commonAffixLengths — equals the one-unit-at-a-time scan", () => {
  // Small blocks put a block edge next to every kind of boundary: overlapping
  // runs, the suffix cap, and the insides of CRLF and surrogate pairs.
  for (const blockSize of [1, 2, 3, 4]) {
    it(`on every pair of short strings, block size ${blockSize}`, () => {
      expect(firstMismatch(allPairs(["a", "b"], 6), blockSize)).toBeNull();
      expect(
        firstMismatch(allPairs(["\r", "\n", "\ud83d", "\ude00", "\ude01"], 3), blockSize)
      ).toBeNull();
    });
  }

  it("at the default block size, with edits on and around block edges", () => {
    const base = Array.from({ length: 700 }, (_, i) => `${i} é😀\r\n`)
      .join("")
      .slice(0, 5000);
    const offsets = [0, 1, 1023, 1024, 1025, 2047, 2048, 2049, 3976, 3977, 4999, 5000];
    const pairs: Array<[string, string]> = [[base, base]];
    for (const at of offsets) {
      for (const removed of [0, 1, 1024]) {
        for (const insert of ["", "X", "X".repeat(1024)]) {
          const edited = base.slice(0, at) + insert + base.slice(at + removed);
          pairs.push([base, edited], [edited, base]);
        }
      }
    }
    expect(firstMismatch(pairs)).toBeNull();
  });

  it("caps the suffix when a repeated run spans several blocks", () => {
    const pairs: Array<[string, string]> = [];
    for (const a of [1023, 1024, 1025, 2048, 3000]) {
      for (const b of [1023, 1024, 1025, 2048, 3000]) {
        pairs.push(["a".repeat(a), "a".repeat(b)]);
      }
    }
    expect(firstMismatch(pairs)).toBeNull();
  });
});
