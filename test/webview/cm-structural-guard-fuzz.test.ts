// @vitest-environment happy-dom
//
// Chained differential fuzz over every field that imports `boundedRebuildPlan`.
// Chains, not one-shot edits: the bug class is a STALE REUSED record, and a record can only
// go stale by surviving an edit. The evolving state is deliberately NEVER re-settled —
// `settledState` republishes the language snapshot and sends every field down its
// `!docChanged` tree-identity self-heal branch, full-rebuilding the very reuse under test.
//
// This is the CONSUMER-level check. It is NOT the soundness proof: reaching a geometry-
// specific bug by uniform random mutation has probability ≈ 0, which is why
// cm-structural-guard-exhaustive.test.ts enumerates instead of sampling.
import { syntaxTreeAvailable } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { calloutMarkerConcealField } from "../../src/webview/cm/decorations/callout-marker-conceal.js";
import { quollFolding } from "../../src/webview/cm/fold/index.js";
import { imageBlockField } from "../../src/webview/cm/image/image-field.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { tableBlockField } from "../../src/webview/cm/table/table-field.js";
import { boundedFieldSnapshot } from "./helpers/bounded-field-snapshot.js";
import { settledState } from "./helpers/settled-state.js";
import { SHAPE_CORPUS } from "./helpers/table-shape-corpus.js";

const extensions = (): Extension[] => [
  quollMarkdownLanguage(),
  quollFolding(), // already contains the three fold gutter fields — do not mount them twice
  imageBlockField,
  tableBlockField,
  calloutMarkerConcealField,
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  "|",
  "-",
  ":",
  "=",
  "#",
  ">",
  "`",
  "_",
  "*",
  "+",
  ".",
  "!",
  "[",
  "]",
  "(",
  ")",
  "\\",
  " ",
  "\t",
  "x",
  "0",
  "\n",
];
const CHAINS = 160;
// Census at seed 0x5eed_1234 (2026-12-18): widerSpan 643, descended 186 of 792 compared.
// The floors sit near a third of that, so a run that loses most edits to starvation stays
// green, while a collapsed or never-descending span (0) goes red.
const WIDER_FLOOR = 200;
const DESCENDED_FLOOR = 60;
const EDITS_PER_CHAIN = 5;

describe("reparsed span — differential fuzz over the real consumers", () => {
  it("keeps every bounded consumer equal to a fresh full build across 800 chained mutations", () => {
    const rng = mulberry32(0x5eed_1234);
    let compared = 0;
    let boundedPath = 0;
    let starved = 0;
    let widerSpan = 0;
    let descended = 0;
    const failures: string[] = [];

    for (let chain = 0; chain < CHAINS && failures.length === 0; chain++) {
      const doc = SHAPE_CORPUS[chain % SHAPE_CORPUS.length] as string;
      let state = settledState(EditorState.create({ doc, extensions: extensions() }));

      for (let edit = 0; edit < EDITS_PER_CHAIN && failures.length === 0; edit++) {
        const len = state.doc.length;
        const pos = Math.floor(rng() * (len + 1));
        const roll = rng();
        const ch = ALPHABET[Math.floor(rng() * ALPHABET.length)] as string;
        const changes =
          roll < 0.55
            ? { from: pos, to: pos, insert: ch }
            : roll < 0.85
              ? { from: pos, to: Math.min(len, pos + 1), insert: "" }
              : { from: pos, to: Math.min(len, pos + 1), insert: ch };
        if (changes.from === changes.to && changes.insert === "") {
          continue;
        }

        const tr = state.update({ changes });
        const next = tr.state;
        const plan = boundedRebuildPlan(tr);
        const bounded = plan !== "full";

        if (!syntaxTreeAvailable(next, next.doc.length)) {
          starved++;
          state = next;
          continue;
        }
        compared++;
        if (plan !== "full") {
          boundedPath++;
          // The span is more than the changed lines: the walk took in the rest of an own
          // block or a block the reparse re-shaped. A span collapsed to the changed lines
          // would leave this at 0.
          const changedFrom = next.doc.lineAt(Math.min(changes.from, next.doc.length)).from;
          const changedTo = next.doc.lineAt(
            Math.min(changes.from + changes.insert.length, next.doc.length)
          ).to;
          if (plan.reparsed.from < changedFrom || plan.reparsed.to > changedTo) {
            widerSpan++;
          }
          if (plan.descended) {
            descended++;
          }
        }

        const oracle = settledState(
          EditorState.create({
            doc: next.doc.toString(),
            selection: next.selection,
            extensions: extensions(),
          })
        );
        const got = boundedFieldSnapshot(next);
        const want = boundedFieldSnapshot(oracle);
        for (const key of Object.keys(want)) {
          if (got[key] !== want[key]) {
            failures.push(
              `chain ${chain} edit ${edit} field ${key} bounded=${bounded}\n` +
                `doc: ${JSON.stringify(next.doc.toString())}\ngot:  ${got[key]}\nwant: ${want[key]}`
            );
          }
        }
        state = next;
      }
    }

    console.log(
      `fuzz census: compared=${compared} bounded=${boundedPath} widerSpan=${widerSpan} descended=${descended} starved=${starved}`
    );
    expect(failures).toEqual([]);
    expect(compared).toBeGreaterThan(400);
    expect(boundedPath).toBeGreaterThan(50);
    // TARGETED non-vacuity. On a complete snapshot `boundedRebuildPlan` keeps every edit
    // bounded, so `bounded > 50` holds for any span, a too-narrow one included. These two
    // floors pin that the run exercises what the span adds: spans wider than the changed
    // lines (0 if the span collapsed to them) and spans narrowed inside an unchanged
    // container (0 if `narrowedReparsedSpan` never descends). Floors sit well below the
    // seed's reading (logged in the census line above).
    expect(widerSpan).toBeGreaterThan(WIDER_FLOOR);
    expect(descended).toBeGreaterThan(DESCENDED_FLOOR);
    expect(starved).toBeLessThan(compared / 4);
  }, 300_000);
});
