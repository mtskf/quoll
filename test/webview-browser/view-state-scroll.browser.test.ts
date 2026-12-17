// View-state scroll restore in real Chromium layout (cm/view-state/persist.ts).
// happy-dom has no layout, so the correction loop, the top inset, wrapped-line
// block heights and a block widget above the target are only real here. The
// unit pins (gate, latch, debounce, flush reads) live in
// test/webview/view-state-persist.test.ts.
//
// Each case saves from one view, destroys it, mounts a fresh view on the same
// document, runs `receive` + `documentApplied`, waits for the restore to settle
// and samples the viewport independently of the save payload. Every case
// reopens twice: the second reopen restores what the first one saved, so a pair
// that does not round-trip through its own completion read shows up.
//
// The viewport oracle is the content at the viewport top (`topOracle`), not
// absolute scrollTop: a fresh view estimates the heights of unmeasured content
// above the target (a table's estimate counts rows, not wrapped lines), so
// scrollTop legitimately differs across views. scrollTop is asserted only where
// nothing estimated lies above it: 0, the top inset, and a view's own native
// maximum.
import { codeFolding } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import "../../src/webview/styles.css";
import type { ViewStateWire } from "../../src/shared/protocol.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { tableBlockField } from "../../src/webview/cm/table/index.js";
import { quollTheme } from "../../src/webview/cm/theme.js";
import type { ScrollPair } from "../../src/webview/cm/view-state/codec.js";
import {
  createViewStatePersistence,
  type ViewStatePersistence,
} from "../../src/webview/cm/view-state/persist.js";
import { quollVisibleEdgeRecovery } from "../../src/webview/cm/visible-edge-recovery.js";
import { frames } from "./helpers/frames.js";

const PARAGRAPH = (i: number) => `Paragraph ${i} with a little text in it.`;
const WRAPPED = `${"wrapping words go on and on across the measure ".repeat(160)}end.`;
const TABLE = [
  "| Name | Value | Note |",
  "| --- | --- | --- |",
  ...Array.from({ length: 12 }, (_, i) => `| row ${i} | ${i * 7} | note ${i} |`),
].join("\n");

const DOC = [
  "# View state fixture",
  ...Array.from({ length: 30 }, (_, i) => PARAGRAPH(i)),
  TABLE,
  ...Array.from({ length: 10 }, (_, i) => PARAGRAPH(100 + i)),
  "## Target",
  WRAPPED,
  ...Array.from({ length: 60 }, (_, i) => PARAGRAPH(200 + i)),
].join("\n\n");

const WRAPPED_FROM = DOC.indexOf(WRAPPED);

// Same layout as DOC, but every Note cell wraps several lines at 900 px. The
// table widget estimates one line per row, so this table is still badly
// under-estimated until it is drawn — the late measurement the capture tests
// below need.
const WRAPPED_NOTE = "a note long enough to wrap across several lines of the cell ".repeat(4);
const WRAPPED_TABLE = [
  "| Name | Value | Note |",
  "| --- | --- | --- |",
  ...Array.from({ length: 12 }, (_, i) => `| row ${i} | ${i * 7} | ${WRAPPED_NOTE}${i} |`),
].join("\n");
const WRAPPED_TABLE_DOC = DOC.replace(TABLE, WRAPPED_TABLE);
const TABLE_FROM = DOC.indexOf("| Name");

type Mounted = {
  view: EditorView;
  p: ViewStatePersistence;
  posts: ViewStateWire[];
  root: HTMLElement;
};

const mounted: Mounted[] = [];

afterEach(() => {
  for (const m of mounted.splice(0)) {
    m.view.destroy();
    m.root.remove();
  }
  for (const off of blockers.splice(0)) {
    off();
  }
});

function mount(width: number, doc: string = DOC): Mounted {
  const root = document.createElement("div");
  root.id = "root";
  root.style.width = `${width}px`;
  root.style.height = "480px";
  const main = document.createElement("main");
  const host = document.createElement("div");
  host.className = "quoll-editor";
  main.appendChild(host);
  root.appendChild(main);
  document.body.appendChild(root);
  const posts: ViewStateWire[] = [];
  const p = createViewStatePersistence({
    post: (s) => {
      posts.push(s);
      return true;
    },
  });
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc,
      extensions: [
        quollTheme,
        quollMarkdownLanguage(),
        codeFolding(),
        tableBlockField,
        EditorView.lineWrapping,
        p.extension,
        quollVisibleEdgeRecovery({ onCapture: p.onCapture }),
      ],
    }),
  });
  const m = { view, p, posts, root };
  mounted.push(m);
  return m;
}

function close(m: Mounted): void {
  m.view.destroy();
  m.root.remove();
  mounted.splice(mounted.indexOf(m), 1);
}

/** Scroll (a real scroll event reaches the recovery) and let CM settle. */
async function scrollTo(m: Mounted, top: number): Promise<void> {
  m.view.scrollDOM.scrollTop = top;
  await frames(6);
}

/** The capture formula, read independently of the persistence module. */
function pairNow(view: EditorView): ScrollPair {
  const h = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const block = view.lineBlockAtHeight(Math.max(0, h));
  return { anchor: block.from, offset: h - block.top };
}

/** Open a fresh view with no stored state, then flush once settled. */
async function openFresh(width: number): Promise<Mounted> {
  const m = mount(width);
  m.p.receive(m.view, null);
  m.p.documentApplied(m.view);
  await frames(4);
  return m;
}

/** The state a close would persist right now: flush, then the last post. */
function saveOnClose(m: Mounted): ViewStateWire {
  m.p.flush();
  const last = m.posts.at(-1);
  if (!last) {
    throw new Error("nothing was saved");
  }
  return last;
}

/** Reopen at `width` with `saved`; resolves once the restore settled. */
async function reopen(width: number, saved: ViewStateWire, doc: string = DOC): Promise<Mounted> {
  const m = mount(width, doc);
  m.p.receive(m.view, saved);
  m.p.documentApplied(m.view);
  await m.p.restoreSettled();
  await frames(2);
  return m;
}

type TopOracle = { pos: number; dy: number };

/** The document position rendered at the viewport top and its distance from
 *  the scroller's top edge. When the viewport top falls inside a block widget
 *  (the table), posAtCoords resolves to the widget's edge; `dy` is then that
 *  edge's distance, which pins the widget's placement just as well. */
function topOracle(view: EditorView): TopOracle {
  const r = view.scrollDOM.getBoundingClientRect();
  const c = view.contentDOM.getBoundingClientRect();
  const x = c.left + Math.min(120, c.width / 2);
  const pos = view.posAtCoords({ x, y: r.top + 1 });
  if (pos === null) {
    throw new Error("posAtCoords returned null at the viewport top");
  }
  return { pos, dy: dyOf(view, pos) };
}

function dyOf(view: EditorView, pos: number): number {
  const coords = view.coordsAtPos(pos);
  if (coords === null) {
    throw new Error(`coordsAtPos returned null for ${pos}`);
  }
  return coords.top - view.scrollDOM.getBoundingClientRect().top;
}

function expectOracle(view: EditorView, oracle: TopOracle): void {
  expect(Math.abs(dyOf(view, oracle.pos) - oracle.dy)).toBeLessThanOrEqual(1);
}

const nativeMax = (view: EditorView) => view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;

// Scroll events can be kept from every listener on the scroller (the recovery's
// included) by a capture-phase listener on the document, which runs first.
const blockers: (() => void)[] = [];
function blockScrollEvents(): () => void {
  const stop = (e: Event) => e.stopImmediatePropagation();
  document.addEventListener("scroll", stop, true);
  const off = () => document.removeEventListener("scroll", stop, true);
  blockers.push(off);
  return off;
}

describe("view-state scroll restore — same width", () => {
  it("scrollTop 0 reached without any scroll event", async () => {
    const a = mount(900);
    a.p.receive(a.view, null);
    a.p.documentApplied(a.view);
    a.view.dispatch({ selection: { anchor: 5 } });
    const saved = saveOnClose(a); // same task, no awaited frame
    expect(a.view.scrollDOM.scrollTop).toBe(0);
    close(a);

    const b = await reopen(900, saved);
    expect(Math.abs(b.view.scrollDOM.scrollTop - 0)).toBeLessThanOrEqual(1);
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(900, saved2);
    expect(Math.abs(c.view.scrollDOM.scrollTop - 0)).toBeLessThanOrEqual(1);
  });

  it("halfway through the top inset (negative offset)", async () => {
    const a = await openFresh(900);
    const inset = a.view.documentTop - a.view.contentDOM.getBoundingClientRect().top;
    expect(inset).toBeGreaterThan(10);
    await scrollTo(a, Math.round(inset / 2));
    const orig = a.view.scrollDOM.scrollTop;
    const saved = saveOnClose(a);
    expect(saved.scrollAnchor).toBe(0);
    expect(saved.scrollOffset).toBeLessThan(0);
    close(a);

    const b = await reopen(900, saved);
    expect(Math.abs(b.view.scrollDOM.scrollTop - orig)).toBeLessThanOrEqual(1);
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(900, saved2);
    expect(Math.abs(c.view.scrollDOM.scrollTop - orig)).toBeLessThanOrEqual(1);
  });

  it("deep inside the wrapped paragraph, offset > clientHeight", async () => {
    const a = await openFresh(900);
    await scrollTo(a, a.view.lineBlockAt(WRAPPED_FROM).top); // measure it for real
    const measured = a.view.lineBlockAt(WRAPPED_FROM);
    expect(measured.height).toBeGreaterThan(a.view.scrollDOM.clientHeight * 2);
    const blockTopScroll =
      a.view.scrollDOM.scrollTop +
      (a.view.documentTop + measured.top - a.view.scrollDOM.getBoundingClientRect().top);
    await scrollTo(a, Math.round(blockTopScroll + a.view.scrollDOM.clientHeight + 137));
    const oracle = topOracle(a.view);
    const saved = saveOnClose(a);
    expect(saved.scrollAnchor).toBe(WRAPPED_FROM);
    expect(saved.scrollOffset).toBeGreaterThan(a.view.scrollDOM.clientHeight);
    close(a);

    const b = await reopen(900, saved);
    expectOracle(b.view, oracle);
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(900, saved2);
    expectOracle(c.view, oracle);
  });
});

describe("view-state scroll restore — changed width", () => {
  it("an anchor block that shrank below the saved offset lands inside that block", async () => {
    const a = await openFresh(420);
    await scrollTo(a, a.view.lineBlockAt(WRAPPED_FROM).top);
    const narrow = a.view.lineBlockAt(WRAPPED_FROM);
    const blockTopScroll =
      a.view.scrollDOM.scrollTop +
      (a.view.documentTop + narrow.top - a.view.scrollDOM.getBoundingClientRect().top);
    await scrollTo(a, Math.round(blockTopScroll + narrow.height - 60));
    const saved = saveOnClose(a);
    expect(saved.scrollAnchor).toBe(WRAPPED_FROM);
    close(a);

    const b = await reopen(1200, saved);
    const wide = b.view.lineBlockAt(WRAPPED_FROM);
    expect(wide.height).toBeLessThan(saved.scrollOffset); // the block shrank below it
    const viewportTop = b.view.scrollDOM.getBoundingClientRect().top;
    const blockTop = b.view.documentTop + wide.top;
    expect(blockTop).toBeLessThanOrEqual(viewportTop + 1);
    expect(blockTop + wide.height).toBeGreaterThan(viewportTop);
    const observed = b.view.scrollDOM.scrollTop;
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(1200, saved2);
    expect(Math.abs(c.view.scrollDOM.scrollTop - observed)).toBeLessThanOrEqual(1);
  });

  it("a position near the document end lands on the native maximum", async () => {
    const a = await openFresh(420);
    for (let i = 0; i < 4; i++) {
      await scrollTo(a, nativeMax(a.view)); // heights settle as the end renders
    }
    const saved = saveOnClose(a);
    close(a);

    const b = await reopen(1200, saved);
    expect(Math.abs(b.view.scrollDOM.scrollTop - nativeMax(b.view))).toBeLessThanOrEqual(1);
    const observed = b.view.scrollDOM.scrollTop;
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(1200, saved2);
    expect(Math.abs(c.view.scrollDOM.scrollTop - observed)).toBeLessThanOrEqual(1);
  });
});

describe("view-state scroll restore — uncaptured and interrupted", () => {
  it("uncaptured caret reveal", async () => {
    const a = mount(900);
    const unblock = blockScrollEvents();
    // The body of EditorHandle.applyRemoteCaret: latch + selection-only reveal.
    a.p.markInteracted();
    a.view.dispatch({ selection: { anchor: WRAPPED_FROM + 3000 }, scrollIntoView: true });
    for (let i = 0; i < 60 && a.view.scrollDOM.scrollTop === 0; i++) {
      await frames(1);
    }
    expect(a.view.scrollDOM.scrollTop).toBeGreaterThan(0);
    expect(a.p.lastScroll().anchor).toBe(0); // no scroll event reached the capture
    // Same task: gate opens, flush reads the uncaptured position.
    a.p.receive(a.view, null);
    a.p.documentApplied(a.view);
    const oracle = topOracle(a.view);
    const want = pairNow(a.view);
    const saved = saveOnClose(a);
    unblock();
    expect({ anchor: saved.scrollAnchor, offset: saved.scrollOffset }).toEqual(want);
    close(a);

    const b = await reopen(900, saved);
    expectOracle(b.view, oracle);
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(900, saved2);
    expectOracle(c.view, oracle);
  });

  async function savedDeep(): Promise<ViewStateWire> {
    const a = await openFresh(900);
    await scrollTo(a, a.view.lineBlockAt(WRAPPED_FROM).top);
    await scrollTo(a, a.view.scrollDOM.scrollTop + 900);
    const saved = saveOnClose(a);
    expect(saved.scrollAnchor).toBeGreaterThan(0);
    close(a);
    return saved;
  }

  /** The wheel position survives later frames, is what gets saved, and is what
   *  a reopen shows. */
  async function expectWheelSurvives(
    b: Mounted,
    saved: ViewStateWire,
    exactSave: boolean
  ): Promise<void> {
    await frames(3);
    const settledTop = b.view.scrollDOM.scrollTop;
    await frames(12);
    // No later write reverted the wheel.
    expect(Math.abs(b.view.scrollDOM.scrollTop - settledTop)).toBeLessThanOrEqual(1);
    const now = pairNow(b.view);
    // Not the restore target: the wheel position won.
    expect(
      now.anchor !== saved.scrollAnchor || Math.abs(now.offset - saved.scrollOffset) > 100
    ).toBe(true);
    const oracle = topOracle(b.view);
    const saved2 = saveOnClose(b);
    if (exactSave) {
      expect(saved2.scrollAnchor).toBe(now.anchor);
      expect(Math.abs(saved2.scrollOffset - now.offset)).toBeLessThanOrEqual(0.5);
    }
    close(b);
    const c = await reopen(900, saved2);
    expectOracle(c.view, oracle);
  }

  it("wheel during correction: right after the restore dispatch", async () => {
    const saved = await savedDeep();
    const b = mount(900);
    b.p.receive(b.view, saved);
    b.p.documentApplied(b.view);
    // Before the first correction step.
    b.view.dom.dispatchEvent(new WheelEvent("wheel", { deltaY: 300, bubbles: true }));
    b.view.scrollDOM.scrollTop = 300;
    await expectWheelSurvives(b, saved, true);
  });

  it("wheel during correction: between correction steps", async () => {
    const saved = await savedDeep();
    const b = mount(900);
    let settled = false;
    void b.p.restoreSettled().then(() => {
      settled = true;
    });
    const wheeled = new Promise<void>((resolve) => {
      // The first correction write's scroll event: the loop has written once
      // and its completion read has not run yet.
      b.view.scrollDOM.addEventListener(
        "scroll",
        () => {
          expect(settled).toBe(false);
          b.view.dom.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
          b.view.scrollDOM.scrollTop = Math.max(0, b.view.scrollDOM.scrollTop - 400);
          resolve();
        },
        { once: true }
      );
    });
    b.p.receive(b.view, saved);
    b.p.documentApplied(b.view);
    await wheeled;
    await expectWheelSurvives(b, saved, true);
  });
});

describe("view-state scroll restore — capture after late measurement", () => {
  // The wrapped-cell table: with an estimate per row, the plain fixture's table
  // is estimated within a few px of its real height, so nothing would move late.
  const LATE_DOC = WRAPPED_TABLE_DOC;
  const LATE_TABLE_FROM = LATE_DOC.indexOf("| Name");

  /** A scrollTop that puts the (still unmeasured) table inside CodeMirror's
   *  render margin above the viewport top. */
  function belowTable(view: EditorView, extra: number): number {
    const table = view.lineBlockAt(LATE_TABLE_FROM);
    const docTopInScroller =
      view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
    return Math.round(docTopInScroller + table.bottom + extra);
  }

  /** Fresh view; a programmatic scroll written in a measure (as CodeMirror's
   *  own scroll writes and the restore loop do) lands 400 px below `target`
   *  while the table is still estimated. Then each of `steps` (px above
   *  `target`) is set from inside the previous scroll's event, so the scroll
   *  events arrive in consecutive frames and the last one lands on `target`,
   *  with the table now in the render margin above the viewport. In this
   *  sequence the synchronous capture reads the height map before CodeMirror's
   *  own scroll measure renders the table (the table grows from its per-row
   *  estimate to its wrapped height with no further scroll event). */
  async function scrollUpOntoTable(steps: number[]): Promise<{ m: Mounted; estimated: number }> {
    const m = mount(900, LATE_DOC);
    m.p.receive(m.view, null);
    m.p.documentApplied(m.view);
    await frames(2);
    const estimated = m.view.lineBlockAt(LATE_TABLE_FROM).height;
    const target = belowTable(m.view, 300);
    const deep = target + 400;
    const pending = [...steps];
    await new Promise<void>((resolve) => {
      const onScroll = (): void => {
        const step = pending.shift();
        if (step === undefined) {
          m.view.scrollDOM.removeEventListener("scroll", onScroll);
          resolve();
          return;
        }
        m.view.scrollDOM.scrollTop = target + step;
      };
      m.view.scrollDOM.addEventListener("scroll", onScroll);
      m.view.requestMeasure({
        read() {},
        write(_measure, v) {
          v.scrollDOM.scrollTop = deep;
        },
      });
    });
    return { m, estimated };
  }

  function expectSettledCapture(m: Mounted): void {
    const now = pairNow(m.view);
    expect(m.p.lastScroll().anchor).toBe(now.anchor);
    expect(Math.abs(m.p.lastScroll().offset - now.offset)).toBeLessThanOrEqual(0.5);
  }

  async function expectSettlesAndReopens(m: Mounted, estimated: number): Promise<void> {
    // Two frames after the last scroll event, with no further scroll event.
    await frames(2);
    expect(m.view.lineBlockAt(LATE_TABLE_FROM).height).toBeGreaterThan(estimated + 100);
    expectSettledCapture(m);
    const oracle = topOracle(m.view);
    const saved = saveOnClose(m);
    close(m);

    const b = await reopen(900, saved, LATE_DOC);
    expectOracle(b.view, oracle);
    const saved2 = saveOnClose(b);
    close(b);
    const c = await reopen(900, saved2, LATE_DOC);
    expectOracle(c.view, oracle);
  }

  it("capture settles after late measurement", async () => {
    const { m, estimated } = await scrollUpOntoTable([0]);
    await expectSettlesAndReopens(m, estimated);
  });

  it("scroll events in consecutive frames still settle after the last capture", async () => {
    const { m, estimated } = await scrollUpOntoTable([350, 300, 0]);
    await expectSettlesAndReopens(m, estimated);
  });
});

describe("table height estimate", () => {
  it("an unrendered table's estimated line block is within 2x of its rendered height", async () => {
    const m = await openFresh(900);
    const view = m.view;
    // The read below is an ESTIMATE only while the widget has not been drawn.
    expect(view.dom.querySelector(".quoll-table-block")).toBeNull();
    const estimated = view.lineBlockAt(TABLE_FROM).height;

    const table = view.lineBlockAt(TABLE_FROM);
    const docTopInScroller =
      view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
    await scrollTo(m, Math.round(docTopInScroller + table.top));
    await frames(4);

    // The DOM box, NOT the height map: after the scroll the height map may
    // still hold the estimate, and comparing it with itself would always pass.
    const dom = view.dom.querySelector(".quoll-table-block");
    expect(dom).not.toBeNull();
    const rendered = (dom as HTMLElement).getBoundingClientRect().height;
    expect(rendered).toBeGreaterThan(0);
    expect(estimated * 2).toBeGreaterThanOrEqual(rendered);
    expect(rendered * 2).toBeGreaterThanOrEqual(estimated);
  });
});
