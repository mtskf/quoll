// @vitest-environment happy-dom
//
// The reparsed-span oracle at the level the bounded consumers key their records on. For every
// single-character edit in the corpus, every WATCHED block — nested ones included — whose
// identity changed must lie inside the plan's reparsed span (which already contains the
// changed lines). A block outside it would be a record the field keeps mapped while the tree
// says it changed: a stranded or missing chevron.
//
// Before PERF-01 this file proved the line-regex guard (`touchesStructuralReparse`) sound
// over the edits all its arms stayed silent on. That guard is gone; the tree now says which
// top-level blocks re-parsed (reparsed-span.ts), and this asks whether that is enough for
// every block kind the consumers watch.
//
// Identity is a block's kind plus its first and last LINE. The old block is carried into the
// new document by mapping its start (assoc +1) and its last character (assoc -1) through the
// edit, so an inserted or deleted newline shifts line numbers without counting as a change.
// The new side is a fresh settled parse of the edited doc on the PRODUCTION parser
// (`quollMarkdownLanguage()`), so a green here is a claim about the parser Quoll ships.
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Text, type Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { boundedRebuildPlan } from "../../src/webview/cm/structural-guard.js";
import { FROZEN, withParseClock } from "./helpers/parse-clock.js";
import { settledState } from "./helpers/settled-state.js";
import { forEachSingleCharEdit, SHAPE_CORPUS } from "./helpers/table-shape-corpus.js";

// The block node kinds the six bounded consumers key their reused records on.
const WATCHED = new Set([
  "Table",
  "Blockquote",
  "BulletList",
  "OrderedList",
  "ListItem",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "FencedCode",
  "HTMLBlock",
  "Paragraph",
]);

interface Watched {
  readonly name: string;
  readonly from: number;
  /** Position of the block's last character (its `to - 1`, or `from` when empty). */
  readonly last: number;
}

function watchedBlocks(state: EditorState): Watched[] {
  const out: Watched[] = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      if (WATCHED.has(n.name)) {
        out.push({ name: n.name, from: n.from, last: Math.max(n.from, n.to - 1) });
      }
    },
  });
  return out;
}

function key(doc: Text, name: string, from: number, last: number): string {
  return `${name}@L${doc.lineAt(from).number}-L${doc.lineAt(last).number}`;
}

/** The WATCHED blocks, as new-doc line ranges, that are not on both sides of the edit. */
function changedWatched(
  tr: Transaction,
  before: readonly Watched[]
): Array<[string, number, number]> {
  const doc = tr.state.doc;
  const after = watchedBlocks(
    settledState(EditorState.create({ doc, extensions: [quollMarkdownLanguage()] }))
  );
  const mapped = before.map((b) => {
    const from = tr.changes.mapPos(b.from, 1);
    const last = Math.max(from, tr.changes.mapPos(b.last, -1));
    return { name: b.name, from, last };
  });
  const oldKeys = new Set(mapped.map((b) => key(doc, b.name, b.from, b.last)));
  const newKeys = new Set(after.map((b) => key(doc, b.name, b.from, b.last)));
  const out: Array<[string, number, number]> = [];
  for (const b of after) {
    if (!oldKeys.has(key(doc, b.name, b.from, b.last))) {
      out.push([b.name, b.from, b.last]);
    }
  }
  for (const b of mapped) {
    if (!newKeys.has(key(doc, b.name, b.from, b.last))) {
      out.push([b.name, b.from, b.last]);
    }
  }
  return out;
}

describe("boundedRebuildPlan — bounded-exhaustive reparsed-span oracle", () => {
  it("every WATCHED block whose identity changed lies inside the reparsed span", () => {
    let checked = 0;
    let changedEdits = 0;
    const residual: string[] = [];
    withParseClock(FROZEN, () => {
      for (const doc of SHAPE_CORPUS) {
        const base = settledState(
          EditorState.create({ doc, extensions: [quollMarkdownLanguage()] })
        );
        const before = watchedBlocks(base);
        forEachSingleCharEdit(doc, (e) => {
          const tr = base.update({
            changes: { from: e.pos, to: e.pos + e.deleted.length, insert: e.inserted },
          });
          checked++;
          const plan = boundedRebuildPlan(tr);
          if (plan === "full") {
            residual.push(
              `unexpected full on a complete tree: ${JSON.stringify(doc)} ${JSON.stringify(e)}`
            );
            return;
          }
          const changed = changedWatched(tr, before);
          if (changed.length === 0) {
            return;
          }
          changedEdits++;
          const newDoc = tr.state.doc;
          const span = plan.reparsed;
          for (const [name, from, last] of changed) {
            if (newDoc.lineAt(from).from < span.from || newDoc.lineAt(last).to > span.to) {
              residual.push(
                `doc=${JSON.stringify(doc)} edit=${JSON.stringify(e.deleted)}->` +
                  `${JSON.stringify(e.inserted)}@${e.pos} ${name}@${from}-${last} ` +
                  `outside span ${span.from}-${span.to}`
              );
            }
          }
        });
      }
    });
    expect(residual.slice(0, 5)).toEqual([]);
    // Non-vacuity: a span oracle that never saw a changed block would pass on any span.
    expect(changedEdits).toBeGreaterThan(checked / 10);
  }, 600_000);
});
