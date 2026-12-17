import * as assert from "node:assert";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  closeAllEditors,
  getHarness,
  hideQuollByOpeningOtherDoc,
  openTempQuoll,
  tick,
  VIEW_TYPE,
} from "./harness";
import type {
  PanelControlsShape,
  RecordedEventShape,
  TestHarnessShape,
  ViewStateRestoreMessageShape,
  ViewStateWireShape,
} from "./types";
import { fnv1aChunks } from "./view-state-hash";

/**
 * Per-document view-state persistence end to end: the host's workspace store,
 * the `ready → view-state-restore` post, and the real webview applying the
 * restore (observed through the save it posts right after applying it, which
 * carries the applied selection, folds and the planned scroll pair).
 *
 * The steps share one document and the store, so they run in order inside one
 * suite; inbound saves carry no panel identity, so A is the only Quoll panel
 * open whenever inbound saves are read.
 */

// No trailing newline: the last section's fold then ends at the document end.
const TEXT_A = "# First\n\nalpha paragraph text\n\n# Second\n\nbravo body\n\nmore bravo";
const FOLD_FROM = TEXT_A.indexOf("# Second") + "# Second".length;
const FOLD: [number, number] = [FOLD_FROM, TEXT_A.length];
const SEL_ANCHOR = TEXT_A.indexOf("alpha");
const SEL_HEAD = SEL_ANCHOR + "alpha".length;

const injected: ViewStateWireShape = {
  docLength: TEXT_A.length,
  docHash: fnv1aChunks([TEXT_A]),
  anchor: SEL_ANCHOR,
  head: SEL_HEAD,
  scrollAnchor: 0,
  scrollOffset: -28.5,
  folds: [FOLD],
};

type RestoreEvent = RecordedEventShape & { message: ViewStateRestoreMessageShape };

const isRestoreFor =
  (uri: string, since: number) =>
  (e: RecordedEventShape): e is RestoreEvent =>
    e.message.type === "view-state-restore" && e.uri === uri && e.timestamp >= since;

type InboundSave = { state: ViewStateWireShape; timestamp: number };

function inboundSaves(harness: TestHarnessShape, since: number): InboundSave[] {
  return harness.inboundEvents
    .filter((e) => e.timestamp >= since)
    .map((e) => ({ raw: e.raw as { type?: unknown; state?: unknown }, timestamp: e.timestamp }))
    .filter((e) => e.raw.type === "view-state-save" && typeof e.raw.state === "object")
    .map((e) => ({ state: e.raw.state as ViewStateWireShape, timestamp: e.timestamp }));
}

async function firstInboundSave(harness: TestHarnessShape, since: number): Promise<InboundSave> {
  const e = await harness.waitForInbound(
    (i) => i.timestamp >= since && (i.raw as { type?: unknown }).type === "view-state-save",
    8000
  );
  return { state: (e.raw as { state: ViewStateWireShape }).state, timestamp: e.timestamp };
}

const appliedFields = (s: ViewStateWireShape) => ({
  anchor: s.anchor,
  head: s.head,
  folds: s.folds,
  docHash: s.docHash,
});

async function reopen(
  harness: TestHarnessShape,
  uri: vscode.Uri,
  previous: PanelControlsShape | null
): Promise<PanelControlsShape> {
  await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
  const deadline = Date.now() + 8000;
  for (;;) {
    const panel = harness.activePanel;
    if (panel && panel !== previous && panel.document.uri.toString() === uri.toString()) {
      return panel;
    }
    if (Date.now() >= deadline) {
      throw new Error("reopened panel did not register");
    }
    await tick(50);
  }
}

describe("view-state-restore", function () {
  this.timeout(40000);

  let harness: TestHarnessShape;
  let uriA: vscode.Uri;
  let keyA: string;
  let panelA: PanelControlsShape;

  before(async () => {
    harness = await getHarness();
    await cleanupBetweenTests(harness);
  });

  after(async () => {
    await cleanupBetweenTests(harness);
  });

  it("(a) first open posts a restore with state null", async () => {
    const since = Date.now();
    const opened = await openTempQuoll(harness, TEXT_A, "view-state-a", null);
    uriA = opened.uri;
    keyA = uriA.toString();
    panelA = opened.panel;
    const restore = await harness.waitForEvent(isRestoreFor(keyA, since), 8000);
    assert.strictEqual(restore.message.state, null);
  });

  it("(b) an injected save is restored on reopen and applied by the real webview", async () => {
    // The head lies outside the fold interior, so the webview keeps both.
    assert.ok(!(FOLD[0] < SEL_HEAD && SEL_HEAD < FOLD[1]));
    panelA.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "view-state-save",
      state: injected,
    });
    await closeAllEditors();
    await tick(200);

    const since = Date.now();
    panelA = await reopen(harness, uriA, panelA);
    const restore = await harness.waitForEvent(isRestoreFor(keyA, since), 8000);
    assert.deepStrictEqual(restore.message.state, injected);

    // The first save after the restore is the "restore applied" signal: the
    // real webview applied the fold and the selection, and carries the planned
    // scroll pair (a completion save may follow with the observed pair).
    const echo = await firstInboundSave(harness, restore.timestamp);
    assert.deepStrictEqual(
      {
        ...appliedFields(echo.state),
        scrollAnchor: echo.state.scrollAnchor,
        scrollOffset: echo.state.scrollOffset,
      },
      {
        ...appliedFields(injected),
        scrollAnchor: injected.scrollAnchor,
        scrollOffset: injected.scrollOffset,
      }
    );
  });

  it("(d) hide then reveal posts no new restore and keeps the range selection", async () => {
    await hideQuollByOpeningOtherDoc();
    await tick(300);
    const since = Date.now();
    panelA.webviewPanel.reveal();
    await tick(1000); // past the save debounce, so a selection change would be posted
    assert.strictEqual(harness.events.filter(isRestoreFor(keyA, since)).length, 0);
    // A plain reveal posts no caret-apply (no text-editor caret since A was
    // last active): the range survives, so the latest save still holds the
    // restored (non-empty) selection.
    const latest = inboundSaves(harness, 0).at(-1)?.state;
    assert.ok(latest, "no view-state save recorded for A");
    assert.deepStrictEqual(
      { anchor: latest.anchor, head: latest.head },
      { anchor: injected.anchor, head: injected.head }
    );
  });

  it("(e) a webview reload restores the last save in the same panel", async () => {
    const since = Date.now();
    // Every save accepted for A so far (A is the only Quoll panel).
    const before = inboundSaves(harness, 0);
    await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
    const restore = await harness.waitForEvent(isRestoreFor(keyA, since), 10000);
    const recorded = inboundSaves(harness, 0).filter((s) => s.timestamp < restore.timestamp);
    assert.ok(recorded.length >= before.length);
    const last = recorded.at(-1)?.state ?? injected;
    assert.deepStrictEqual(restore.message.state, last);
    // The reloaded webview applies what was restored (`last`, the latest save).
    const echo = await firstInboundSave(harness, restore.timestamp);
    assert.deepStrictEqual(appliedFields(echo.state), appliedFields(last));
    assert.deepStrictEqual(echo.state.folds, injected.folds);
  });

  it("(c) a second document restores null and never carries A's state", async () => {
    const textB = "# Bee\n\nother text";
    const since = Date.now();
    const b = await openTempQuoll(harness, textB, "view-state-b", panelA);
    const keyB = b.uri.toString();
    const restore = await harness.waitForEvent(isRestoreFor(keyB, since), 8000);
    assert.strictEqual(restore.message.state, null);
    // Inbound saves carry no panel identity (A's hide flush lands here too), so
    // check B's stored entry instead: reopen B alone and read its restore.
    await tick(800);
    await closeAllEditors();
    await tick(200);
    const sinceB = Date.now();
    await reopen(harness, b.uri, b.panel);
    const again = await harness.waitForEvent(isRestoreFor(keyB, sinceB), 8000);
    const stored = again.message.state;
    assert.ok(
      stored === null ||
        (stored.docHash === fnv1aChunks([textB]) && stored.docLength === textB.length),
      `B's restore carries another document's state: ${JSON.stringify(stored)}`
    );
    await closeAllEditors();
    await tick(200);
  });

  it("(f) a malformed save leaves the stored state unchanged", async () => {
    panelA = await reopen(harness, uriA, null);
    await tick(800); // let the reopened webview's own saves land
    const valid: ViewStateWireShape = { ...injected, scrollOffset: -11.25 };
    const sinceValid = Date.now();
    panelA.simulateInbound({ protocol: PROTOCOL_VERSION, type: "view-state-save", state: valid });
    panelA.rawSimulate({
      protocol: PROTOCOL_VERSION,
      type: "view-state-save",
      state: { ...injected, scrollOffset: 7.75, folds: [[5, 5]] },
    });
    await closeAllEditors();
    await tick(200);
    // Real saves after the injected one (a teardown flush) may legitimately
    // supersede it; the malformed one never can.
    const later = inboundSaves(harness, sinceValid).filter((s) => s.state.scrollOffset !== 7.75);
    const expected = later.at(-1)?.state ?? valid;

    const since = Date.now();
    panelA = await reopen(harness, uriA, panelA);
    const restore = await harness.waitForEvent(isRestoreFor(keyA, since), 8000);
    assert.deepStrictEqual(restore.message.state, expected);
    assert.notStrictEqual(restore.message.state?.scrollOffset, 7.75);
  });
});
