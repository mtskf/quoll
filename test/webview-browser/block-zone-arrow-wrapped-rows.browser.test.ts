// Real-browser pin for the block-zone ArrowUp / ArrowDown intercept on a line that wraps
// (cm/decorations/block-zone-arrow-keymap.ts), through the REAL production bundle.
// A wrapped document line has several visual rows; the intercept must only fire from the
// row that borders the zone (the last row for ArrowDown, the first for ArrowUp). From any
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
const TABLE = "| H1 | H2 |\n| -- | -- |\n| a1 | a2 |";
const IMAGE = "![alt](missing.png)";

const topAt = (f: Fixture, pos: number, side: -1 | 1) => {
  const c = f.view.coordsAtPos(pos, side);
  if (!c) {
    throw new Error(`no coords at ${pos}`);
  }
  // Document-relative, so a scroll that follows the caret does not shift the rows.
  return c.top - f.view.documentTop;
};
/** Distinct visual-row tops of [from, to], measured with the caret already on the line
 *  (so the heading's revealed syntax is laid out). At least three rows, so a jump that
 *  skips an interior row is observable. */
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
/** The visual row the caret sits on, read with its own association at a wrap boundary. */
const caretRow = (f: Fixture, tops: readonly number[]) => {
  const { head, assoc } = f.view.state.selection.main;
  const t = topAt(f, head, assoc < 0 ? -1 : 1);
  return tops.findIndex((x) => Math.abs(x - t) < 2);
};

const ZONES = [
  { name: "table", block: TABLE },
  { name: "image", block: IMAGE },
] as const;

describe("block-zone arrow keymap — wrapped lines (real Chromium, production bundle)", () => {
  for (const z of ZONES) {
    it(`${z.name} below: ArrowDown walks every row of the line, then enters the zone's first line`, async () => {
      const doc = `# ${LONG}\n${z.block}\n\nafter\n`;
      const lineTo = doc.indexOf("\n");
      fixture = await productionPasteFixture(doc);
      const f = fixture;
      await f.select(0);
      const tops = rowTops(f, 0, lineTo);
      for (let row = 1; row < tops.length; row++) {
        await userEvent.keyboard("{ArrowDown}");
        expect(f.view.state.selection.main.head).toBeLessThanOrEqual(lineTo);
        expect(caretRow(f, tops)).toBe(row);
      }
      await userEvent.keyboard("{ArrowDown}");
      await expect.poll(() => f.view.state.selection.main.head).toBe(lineTo + 1);
    });

    // A heading, so the long line is neither a pipeless table row nor part of the
    // image's paragraph.
    it(`${z.name} above: ArrowUp walks every row of the line, then enters the zone's last line`, async () => {
      const doc = `before\n\n${z.block}\n# ${LONG}\n`;
      const lineFrom = doc.indexOf(`# ${LONG}`);
      const lineTo = lineFrom + 2 + LONG.length;
      fixture = await productionPasteFixture(doc);
      const f = fixture;
      await f.select(lineTo);
      const tops = rowTops(f, lineFrom, lineTo);
      for (let row = tops.length - 2; row >= 0; row--) {
        await userEvent.keyboard("{ArrowUp}");
        expect(f.view.state.selection.main.head).toBeGreaterThanOrEqual(lineFrom);
        expect(caretRow(f, tops)).toBe(row);
      }
      await userEvent.keyboard("{ArrowUp}");
      await expect.poll(() => f.view.state.selection.main.head).toBe(lineFrom - 1);
    });
  }
});
