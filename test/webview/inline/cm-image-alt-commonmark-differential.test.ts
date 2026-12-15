// Differential oracle: an image `![label](dest)` in a table cell must be
// recognised exactly when commonmark.js 0.31.2 recognises it, and when both
// recognise it the alt Quoll gives the `<img>` must equal commonmark.js's.
//
// Quoll's side is the table-cell parser (`parseCellInline`) for recognition and
// `commonMarkAltText` for the alt. Recognition here is the table cell's only:
// a standalone block image is found from Lezer's Image node (image-field.ts),
// which this test does not cover. Both callers share `commonMarkAltText`, but
// this test feeds it only labels the cell parser extracts; the block image
// extracts its own label (and strips continuation indent), so block-image alt
// parity is not established here. "Recognised" means the whole input
// is one image node on both sides; a string that is anything else (text with
// a literal `![`, a link around text, an image followed by text) is "not an
// image", and those cases are compared too.
//
// What is left out, and why (each is owned by another TODO entry or test):
// - `~~` / `==`: Quoll resolves them as strikethrough / highlight, which
//   commonmark.js does not have. An input holding either is skipped.
// - Character references inside raw HTML: commonmark.js keeps them literal,
//   Quoll decodes them. The alphabet can spell one (`<!a&amp;>` is a
//   declaration), so an input is skipped when commonmark.js parses raw HTML
//   holding a `&` anywhere in it (`holdsReferenceInHtml`).
// - Email autolinks, link titles and `<dest>`, and the URI-autolink groups
//   (scheme length, empty / control / NBSP bodies, reference-looking text, a
//   cell's `\|`): the alphabet below cannot spell any of them (it has no `@`,
//   `:`, `|` or `(` on its own), so no filter is needed. A new alphabet token
//   that can spell one must come with a filter here.
// - How a link label displays in the DOM is not judged here; only whether the
//   image is recognised and its alt string.
//
// The fixed-seed corpus is regenerated on every run (nothing reads the clock).
// Its alphabet is the PR #626 probe's. The witnesses below pin the three
// regressions a count of recognition mismatches alone could miss; each was
// seen to go red under its mis-implementation (PR description, Test Plan).

import { type Node, Parser } from "commonmark";
import { describe, expect, it } from "vitest";
import { commonMarkAltText, parseCellInline } from "../../../src/webview/cm/inline/inline-ir.js";

const DEST = "https://e.test/p.png";

type Verdict = { image: false } | { image: true; alt: string };

const cmark = new Parser();

// commonmark.js renders an image's alt as the literal text of its descendants:
// text, code-span content and raw HTML source (the HTML renderer's tags are
// off inside an alt, so raw HTML falls through as its literal).
function cmarkAlt(node: Node): string {
  let out = "";
  for (let child = node.firstChild; child !== null; child = child.next) {
    if (child.type === "text" || child.type === "code" || child.type === "html_inline") {
      out += child.literal ?? "";
    } else if (child.type === "softbreak" || child.type === "linebreak") {
      out += "\n";
    } else {
      out += cmarkAlt(child);
    }
  }
  return out;
}

function commonmarkVerdict(src: string): Verdict {
  const paragraph = cmark.parse(src).firstChild;
  const only = paragraph?.firstChild;
  if (
    paragraph === null ||
    paragraph === undefined ||
    paragraph.type !== "paragraph" ||
    paragraph.next !== null ||
    only === null ||
    only === undefined ||
    only.type !== "image" ||
    only.next !== null
  ) {
    return { image: false };
  }
  return { image: true, alt: cmarkAlt(only) };
}

function quollVerdict(src: string): Verdict {
  const ir = parseCellInline(src);
  const only = ir[0];
  if (
    ir.length !== 1 ||
    only.kind !== "leaf" ||
    only.leaf.kind !== "image" ||
    only.span.from !== 0 ||
    only.span.to !== src.length
  ) {
    return { image: false };
  }
  return { image: true, alt: commonMarkAltText(src.slice(only.leaf.alt.from, only.leaf.alt.to)) };
}

const image = (label: string): string => `![${label}](${DEST})`;

// ── Witnesses ────────────────────────────────────────────────────────────────
// Each row states commonmark.js's verdict, so the oracle itself is pinned too:
// if a row's expectation drifted, the commonmark.js assertion fails first.

interface Witness {
  src: string;
  expected: Verdict;
}

const witnesses: Record<string, Witness[]> = {
  // A label closes on the `]` that matches its `[`, not the first `]`: a `]`
  // in a code span or an escape is no closer, and a nested label's `]` closes
  // only the nested label.
  "the label's closing ] (not the first ])": [
    { src: image("`x]y`"), expected: { image: true, alt: "x]y" } },
    { src: image("a\\]b"), expected: { image: true, alt: "a]b" } },
    { src: image("[a](u)"), expected: { image: true, alt: "a" } },
    { src: image("a [b] c"), expected: { image: true, alt: "a [b] c" } },
    { src: image("![b](u) c"), expected: { image: true, alt: "b c" } },
    { src: `![a]b](${DEST})`, expected: { image: false } },
  ],
  // A label's edges are its `[` and `]` (punctuation), not whitespace, so an
  // edge `*` is both-flanking and the rule of three keeps it unpaired — in the
  // image's alt and in a nested label alike.
  "label edges flank as brackets (nested too)": [
    { src: image("*.a**"), expected: { image: true, alt: "*.a**" } },
    { src: image("**a.*"), expected: { image: true, alt: "**a.*" } },
    { src: image("[*.a**](u)"), expected: { image: true, alt: "*.a**" } },
    { src: image("x ![**a.*](u)"), expected: { image: true, alt: "x **a.*" } },
  ],
  // Inside raw HTML a bracket is literal source, so it neither closes the
  // label nor opens a nested one.
  "brackets inside raw HTML are literal": [
    { src: image('<b title="]">a'), expected: { image: true, alt: '<b title="]">a' } },
    { src: image('<b title="[">a'), expected: { image: true, alt: '<b title="[">a' } },
    { src: image('[<b title="]">](u)'), expected: { image: true, alt: '<b title="]">' } },
    { src: `![<b title="](${DEST})">a`, expected: { image: false } },
  ],
};

describe("image recognition and alt match commonmark.js 0.31.2", () => {
  for (const [group, rows] of Object.entries(witnesses)) {
    describe(group, () => {
      it.each(rows)("$src", ({ src, expected }) => {
        expect(commonmarkVerdict(src)).toEqual(expected);
        expect(quollVerdict(src)).toEqual(expected);
      });
    });
  }
});

// ── Fixed-seed differential corpus ───────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The PR #626 probe's alphabet (Basis of the TODO entry).
const ALPHABET = [
  "*",
  "**",
  "_",
  "a",
  ".",
  " ",
  "[",
  "]",
  "(u)",
  "`",
  "\\",
  "!",
  "<b>",
  "&amp;",
  "~~",
  "==",
  "<",
  ">",
  '"',
];

// Raw HTML holding a `&` anywhere in commonmark.js's tree for `src`.
function holdsReferenceInHtml(node: Node): boolean {
  for (let child = node.firstChild; child !== null; child = child.next) {
    if (child.type === "html_inline" && (child.literal ?? "").includes("&")) {
      return true;
    }
    if (holdsReferenceInHtml(child)) {
      return true;
    }
  }
  return false;
}

// The groups left out in the header.
const isExcluded = (src: string): boolean =>
  src.includes("~~") || src.includes("==") || holdsReferenceInHtml(cmark.parse(src));

describe("corpus exclusions", () => {
  it.each([image("<!a&amp;>"), image("x <!a &amp; a> y"), image("~~a~~"), image("a==b")])(
    "skips %s",
    (src) => {
      expect(isExcluded(src)).toBe(true);
    }
  );
  it.each([image("a&amp;b"), image("<b>&amp;"), image("<!a>"), image("*a*")])("keeps %s", (src) => {
    expect(isExcluded(src)).toBe(false);
  });
});

const SEED = 0x1a6e_0a17;
const SAMPLES = 100_000;
const MAX_TOKENS = 12;

describe("fixed-seed differential corpus", () => {
  it(`agrees with commonmark.js on ${SAMPLES} labels (seed ${SEED.toString(16)})`, () => {
    const rng = mulberry32(SEED);
    const mismatches: { src: string; commonmark: Verdict; quoll: Verdict }[] = [];
    let compared = 0;
    let recognised = 0;
    for (let n = 0; n < SAMPLES; n++) {
      const tokens = Math.floor(rng() * (MAX_TOKENS + 1));
      let label = "";
      for (let k = 0; k < tokens; k++) {
        label += ALPHABET[Math.floor(rng() * ALPHABET.length)];
      }
      const src = image(label);
      if (isExcluded(src)) {
        continue;
      }
      const commonmark = commonmarkVerdict(src);
      const quoll = quollVerdict(src);
      compared++;
      if (commonmark.image) {
        recognised++;
      }
      if (JSON.stringify(commonmark) !== JSON.stringify(quoll)) {
        mismatches.push({ src, commonmark, quoll });
      }
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
    expect(mismatches.length).toBe(0);
    // Non-vacuity: the corpus exercises both verdicts in volume.
    expect(compared).toBeGreaterThan(SAMPLES / 2);
    expect(recognised).toBeGreaterThan(compared / 4);
    expect(compared - recognised).toBeGreaterThan(compared / 20);
  });
});
