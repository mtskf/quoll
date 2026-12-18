import * as assert from "node:assert";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  closeAllEditors,
  getHarness,
  hideQuollByOpeningOtherDoc,
  openTempQuoll,
  pollUntil,
  tick,
  VIEW_TYPE,
} from "./harness";
import type { PanelControlsShape, RecordedEventShape, TestHarnessShape } from "./types";
import { fnv1aChunks } from "./view-state-hash";

/**
 * Active-edge caret handoff vs a plain reveal. The host posts `caret-apply`
 * only when the same-URI text editor supplied a caret since Quoll was last
 * active (a real text → Quoll handoff); a plain reveal posts none, so a live
 * range — and its `(N selected)` readout — survives. Every `caret-apply` the
 * webview does get collapses the range at the carried point.
 *
 * A range is put into the real webview through a restore: inject a save, close
 * the tab, reopen. The webview's saves are inbound with no panel identity, so
 * they are told apart by `docHash`.
 */

const TEXT_A = "# First\n\nalpha paragraph text\n\n# Second\n\nbravo body";
const TEXT_B = "# Bee\n\nbeta words here\n\nmore";

type Save = {
  docHash: string;
  anchor: number;
  head: number;
};

function savesFor(harness: TestHarnessShape, text: string, since = 0): Save[] {
  const hash = fnv1aChunks([text]);
  return harness.inboundEvents
    .filter((e) => e.timestamp >= since)
    .map((e) => e.raw as { type?: unknown; state?: Save })
    .filter((r) => r.type === "view-state-save" && r.state?.docHash === hash)
    .map((r) => r.state as Save);
}

/** Wait for the save of a range collapsed to `point`, then return the latest
 *  save since `since`. A `caret-apply` collapses the range but its save trails
 *  by the webview's save debounce (400 ms), and a fresh panel posts its restored
 *  range at once, before the collapse; so a fixed wait after `caret-apply` races
 *  the debounce under load and can read the restored range. Waiting on the
 *  collapsed save itself does not: if the range is never collapsed, this times
 *  out. */
async function latestSaveAfterCollapse(
  harness: TestHarnessShape,
  text: string,
  since: number,
  point: number
): Promise<Save | undefined> {
  await pollUntil(
    () => savesFor(harness, text, since).some((s) => s.anchor === point && s.head === point),
    `save of the range collapsed to ${point}`
  );
  return savesFor(harness, text, since).at(-1);
}

const caretAppliesFor = (harness: TestHarnessShape, uri: string, since: number) =>
  harness.events.filter(
    (e: RecordedEventShape) =>
      e.message.type === "caret-apply" && e.uri === uri && e.timestamp >= since
  );

const caretSlot = (panel: PanelControlsShape): string => panel.statusBarItems[0].text;

function lineCharOf(text: string, offset: number): { line: number; character: number } {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length - 1, character: before[before.length - 1].length };
}

/** Store `anchor..head` for a new temp document by injecting a save, then
 *  close every editor so the next open restores it. */
async function seedRange(
  harness: TestHarnessShape,
  text: string,
  slug: string,
  anchor: number,
  head: number
): Promise<vscode.Uri> {
  const opened = await openTempQuoll(harness, text, slug, null);
  const key = opened.uri.toString();
  await harness.waitForEvent((e) => e.message.type === "view-state-restore" && e.uri === key, 8000);
  opened.panel.simulateInbound({
    protocol: PROTOCOL_VERSION,
    type: "view-state-save",
    state: {
      docLength: text.length,
      docHash: fnv1aChunks([text]),
      anchor,
      head,
      scrollAnchor: 0,
      scrollOffset: 0,
      folds: [],
    },
  });
  await closeAllEditors();
  await tick(200);
  return opened.uri;
}

/** Open a seeded document in Quoll and wait until the real webview applied the
 *  restored range (its echo save) and reported its caret. */
async function openRestored(
  harness: TestHarnessShape,
  uri: vscode.Uri,
  text: string,
  anchor: number,
  head: number,
  previous: PanelControlsShape | null
): Promise<PanelControlsShape> {
  const key = uri.toString();
  const since = Date.now();
  await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
  let panel: PanelControlsShape | null = null;
  await pollUntil(() => {
    const p = harness.activePanel;
    if (p && p !== previous && p.document.uri.toString() === key) {
      panel = p;
      return true;
    }
    return false;
  }, "reopened panel");
  await pollUntil(
    () => savesFor(harness, text, since).some((s) => s.anchor === anchor && s.head === head),
    "restored range applied by the webview"
  );
  // The restored range's own caret-report (debounced) seeds the host caret.
  await pollUntil(
    () =>
      harness.inboundEvents.some(
        (e) => e.timestamp >= since && (e.raw as { type?: unknown }).type === "caret-report"
      ),
    "caret-report for the restored range"
  );
  await tick(50);
  return panel as unknown as PanelControlsShape;
}

async function openWithRange(
  harness: TestHarnessShape,
  text: string,
  slug: string,
  anchor: number,
  head: number
): Promise<{ uri: vscode.Uri; panel: PanelControlsShape }> {
  const uri = await seedRange(harness, text, slug, anchor, head);
  return { uri, panel: await openRestored(harness, uri, text, anchor, head, null) };
}

describe("caret handoff vs plain reveal", function () {
  this.timeout(60000);
  let harness: TestHarnessShape;

  before(async () => {
    harness = await getHarness();
  });
  afterEach(async () => {
    await cleanupBetweenTests(harness);
  });

  it("a plain reveal keeps a backwards range, its saved endpoints and (N selected)", async () => {
    const a = await openWithRange(harness, TEXT_A, "reveal-back", 14, 9);
    assert.ok(caretSlot(a.panel).endsWith("(5 selected)"), caretSlot(a.panel));

    await hideQuollByOpeningOtherDoc();
    await tick(300);
    const since = Date.now();
    a.panel.webviewPanel.reveal();
    await pollUntil(() => a.panel.statusBarItems[0].visible, "status bar visible");
    await tick(800); // past the save debounce

    assert.strictEqual(caretAppliesFor(harness, a.uri.toString(), since).length, 0);
    assert.ok(caretSlot(a.panel).endsWith("(5 selected)"), caretSlot(a.panel));
    const latest = savesFor(harness, TEXT_A).at(-1);
    assert.deepStrictEqual({ anchor: latest?.anchor, head: latest?.head }, { anchor: 14, head: 9 });
  });

  it("visiting the text editor without moving, then a late Quoll report, still hands off", async () => {
    const a = await openWithRange(harness, TEXT_A, "visit-late", 9, 14);
    const doc = await vscode.workspace.openTextDocument(a.uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    await tick(300);
    // A late report from the (now hidden) Quoll webview must not turn the
    // handoff back into a plain reveal.
    a.panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "caret-report",
      ...lineCharOf(TEXT_A, 14),
      selectedChars: 5,
    });
    await tick(50);

    const since = Date.now();
    a.panel.webviewPanel.reveal();
    await harness.waitForEvent(
      (e) => e.message.type === "caret-apply" && e.uri === a.uri.toString() && e.timestamp >= since,
      8000
    );
    const latest = await latestSaveAfterCollapse(harness, TEXT_A, since, 14);
    assert.ok(!caretSlot(a.panel).includes("selected"), caretSlot(a.panel));
    assert.deepStrictEqual(
      { anchor: latest?.anchor, head: latest?.head },
      { anchor: 14, head: 14 }
    );
  });

  it("an equal-head text → Quoll switch into a fresh panel collapses the restored range", async () => {
    // Round trip with no caret move: Quoll (range 9..14) → text (gets the head)
    // → Quoll, which is a FRESH panel restoring 9..14 plus the switch caret 14.
    const a = await openWithRange(harness, TEXT_A, "switch-fresh", 9, 14);
    const point = lineCharOf(TEXT_A, 14);
    await vscode.commands.executeCommand("quoll.toggleEditor");
    await pollUntil(
      () => vscode.window.activeTextEditor?.document.uri.toString() === a.uri.toString(),
      "text editor active after the forward toggle"
    );
    await tick(300);
    const editor = vscode.window.activeTextEditor as vscode.TextEditor;
    assert.deepStrictEqual(
      { line: editor.selection.active.line, character: editor.selection.active.character },
      point
    );

    const since = Date.now();
    await vscode.commands.executeCommand("quoll.toggleEditor");
    const apply = await harness.waitForEvent(
      (e) => e.message.type === "caret-apply" && e.uri === a.uri.toString() && e.timestamp >= since,
      8000
    );
    assert.deepStrictEqual({ line: apply.message.line, character: apply.message.character }, point);
    assert.notStrictEqual(harness.activePanel, a.panel, "the reverse toggle opened a fresh panel");
    const latest = await latestSaveAfterCollapse(harness, TEXT_A, since, 14);
    assert.deepStrictEqual(
      { anchor: latest?.anchor, head: latest?.head },
      { anchor: 14, head: 14 }
    );
  });

  it("an equal-head text → Quoll switch onto an already-open panel collapses its range", async () => {
    const a = await openWithRange(harness, TEXT_A, "switch-open", 9, 14);
    const doc = await vscode.workspace.openTextDocument(a.uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    await tick(300);
    // The text editor got Quoll's caret (the range head) on activation.
    assert.deepStrictEqual(
      { line: editor.selection.active.line, character: editor.selection.active.character },
      lineCharOf(TEXT_A, 14)
    );

    const since = Date.now();
    await vscode.commands.executeCommand("quoll.toggleEditor");
    await harness.waitForEvent(
      (e) => e.message.type === "caret-apply" && e.uri === a.uri.toString() && e.timestamp >= since,
      8000
    );
    const latest = await latestSaveAfterCollapse(harness, TEXT_A, since, 14);
    assert.deepStrictEqual(
      { anchor: latest?.anchor, head: latest?.head },
      { anchor: 14, head: 14 }
    );
  });

  it("A → B → A between two Quoll documents keeps both ranges", async () => {
    const uriA = await seedRange(harness, TEXT_A, "aba-a", 9, 14);
    const uriB = await seedRange(harness, TEXT_B, "aba-b", 7, 11);
    const a = { uri: uriA, panel: await openRestored(harness, uriA, TEXT_A, 9, 14, null) };
    const b = { uri: uriB, panel: await openRestored(harness, uriB, TEXT_B, 7, 11, a.panel) };
    const since = Date.now();

    a.panel.webviewPanel.reveal();
    await pollUntil(() => a.panel.statusBarItems[0].visible, "A status bar visible");
    await tick(800);
    b.panel.webviewPanel.reveal();
    await pollUntil(() => b.panel.statusBarItems[0].visible, "B status bar visible");
    await tick(800);

    assert.strictEqual(caretAppliesFor(harness, a.uri.toString(), since).length, 0);
    assert.strictEqual(caretAppliesFor(harness, b.uri.toString(), since).length, 0);
    const lastA = savesFor(harness, TEXT_A).at(-1);
    const lastB = savesFor(harness, TEXT_B).at(-1);
    assert.deepStrictEqual({ anchor: lastA?.anchor, head: lastA?.head }, { anchor: 9, head: 14 });
    assert.deepStrictEqual({ anchor: lastB?.anchor, head: lastB?.head }, { anchor: 7, head: 11 });
    assert.ok(caretSlot(b.panel).endsWith("(4 selected)"), caretSlot(b.panel));
  });
});
