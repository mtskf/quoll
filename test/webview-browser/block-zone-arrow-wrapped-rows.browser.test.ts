// Real-browser pin for the block-zone ArrowUp / ArrowDown intercept on a line that wraps
// (cm/decorations/block-zone-arrow-keymap.ts), through the REAL production bundle.
// A wrapped document line has several visual rows; the intercept must only fire from the
// row that borders the zone (the last row for ArrowDown, the first for ArrowUp). From any
// other row the keymap passes and CodeMirror moves to the next / previous row of the SAME
// line. happy-dom has no layout, so visual rows exist only here.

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

const top = (f: Fixture, pos: number) => {
  const c = f.view.coordsAtPos(pos);
  if (!c) {
    throw new Error(`no coords at ${pos}`);
  }
  return c.top;
};
/** Precondition: the line really wraps, else every case below is vacuous. */
const expectWraps = (f: Fixture, from: number, to: number) =>
  expect(top(f, from)).toBeLessThan(top(f, to));

const ZONES = [
  { name: "table", block: TABLE },
  { name: "image", block: IMAGE },
] as const;

describe("block-zone arrow keymap — wrapped lines (real Chromium, production bundle)", () => {
  for (const z of ZONES) {
    describe(`zone below (${z.name})`, () => {
      const doc = `# ${LONG}\n${z.block}\n\nafter\n`;
      const lineTo = doc.indexOf("\n");
      const zoneFrom = lineTo + 1;

      it("ArrowDown from the first visual row stays on the same line, next row", async () => {
        fixture = await productionPasteFixture(doc);
        const f = fixture;
        await f.select(2);
        expectWraps(f, 2, lineTo);
        const before = top(f, 2);
        await userEvent.keyboard("{ArrowDown}");
        const head = f.view.state.selection.main.head;
        expect(head).toBeLessThanOrEqual(lineTo);
        expect(top(f, head)).toBeGreaterThan(before);
      });

      it("ArrowDown from the last visual row enters the zone's first line", async () => {
        fixture = await productionPasteFixture(doc);
        const f = fixture;
        await f.select(lineTo);
        await userEvent.keyboard("{ArrowDown}");
        await expect.poll(() => f.view.state.selection.main.head).toBe(zoneFrom);
      });
    });

    describe(`zone above (${z.name})`, () => {
      // A heading, so the long line is neither a pipeless table row nor part of the
      // image's paragraph.
      const doc = `before\n\n${z.block}\n# ${LONG}\n`;
      const lineFrom = doc.indexOf(LONG);
      const lineTo = lineFrom + LONG.length;
      const zoneTo = lineFrom - 3;

      it("ArrowUp from the last visual row stays on the same line, previous row", async () => {
        fixture = await productionPasteFixture(doc);
        const f = fixture;
        await f.select(lineTo);
        expectWraps(f, lineFrom, lineTo);
        const before = top(f, lineTo);
        await userEvent.keyboard("{ArrowUp}");
        const head = f.view.state.selection.main.head;
        expect(head).toBeGreaterThanOrEqual(lineFrom - 2); // the line starts at `# `
        expect(top(f, head)).toBeLessThan(before);
      });

      it("ArrowUp from the first visual row enters the zone's last line", async () => {
        fixture = await productionPasteFixture(doc);
        const f = fixture;
        await f.select(lineFrom);
        expectWraps(f, lineFrom, lineTo);
        await userEvent.keyboard("{ArrowUp}");
        await expect.poll(() => f.view.state.selection.main.head).toBe(zoneTo);
      });
    });
  }
});
