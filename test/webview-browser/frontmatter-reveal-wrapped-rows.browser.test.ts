// Real-browser pin for the frontmatter ArrowUp reveal on a line that wraps
// (cm/frontmatter/frontmatter-reveal-keymap.ts), through the REAL production bundle.
// The line below a collapsed frontmatter block may wrap into several visual rows; only
// its first row borders the block, so only ArrowUp from that row may reveal it. From any
// other row the keymap passes and CodeMirror moves exactly one row within the SAME line.
// happy-dom has no layout, so visual rows exist only here.

import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

type Fixture = Awaited<ReturnType<typeof productionPasteFixture>>;
let fixture: Fixture | undefined;
afterEach(() => {
  fixture?.frame.remove();
  fixture = undefined;
});

const LONG = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");

const topAt = (f: Fixture, pos: number, side: -1 | 1) => {
  const c = f.view.coordsAtPos(pos, side);
  if (!c) {
    throw new Error(`no coords at ${pos}`);
  }
  // Document-relative, so a scroll that follows the caret does not shift the rows.
  return c.top - f.view.documentTop;
};
/** Distinct visual-row tops of [from, to], measured with the caret already on the line.
 *  At least three rows, so a jump that skips an interior row is observable. */
const rowTops = (f: Fixture, from: number, to: number) => {
  const tops: number[] = [];
  for (let pos = from; pos <= to; pos++) {
    const t = topAt(f, pos, 1);
    if (!tops.some((x) => Math.abs(x - t) < 2)) {
      tops.push(t);
    }
  }
  tops.sort((a, b) => a - b);
  expect(tops.length).toBeGreaterThanOrEqual(3);
  return tops;
};
/** The collapsed frontmatter widget is on screen (absent once revealed). */
const collapsed = (f: Fixture) => f.view.dom.querySelector(".quoll-frontmatter-block") !== null;
/** The visual row the caret sits on, read with its own association at a wrap boundary. */
const caretRow = (f: Fixture, tops: readonly number[]) => {
  const { head, assoc } = f.view.state.selection.main;
  const t = topAt(f, head, assoc < 0 ? -1 : 1);
  return tops.findIndex((x) => Math.abs(x - t) < 2);
};

describe("frontmatter reveal keymap — wrapped line below (real Chromium, production bundle)", () => {
  // A heading, so the long line is its own block directly under the closer.
  it("ArrowUp walks every row of the line, then reveals the block onto the closer line", async () => {
    const doc = `---\ntitle: x\n---\n# ${LONG}\n`;
    const lineFrom = doc.indexOf(`# ${LONG}`);
    const lineTo = lineFrom + 2 + LONG.length;
    fixture = await productionPasteFixture(doc);
    const f = fixture;
    await f.select(lineTo);
    const tops = rowTops(f, lineFrom, lineTo);
    expect(collapsed(f)).toBe(true);
    for (let row = tops.length - 2; row >= 0; row--) {
      await userEvent.keyboard("{ArrowUp}");
      expect(f.view.state.selection.main.head).toBeGreaterThanOrEqual(lineFrom);
      expect(caretRow(f, tops)).toBe(row);
      expect(collapsed(f)).toBe(true);
    }
    await userEvent.keyboard("{ArrowUp}");
    await expect.poll(() => f.view.state.selection.main.head).toBe(lineFrom - 1);
    await expect.poll(() => collapsed(f)).toBe(false);
  });
});
