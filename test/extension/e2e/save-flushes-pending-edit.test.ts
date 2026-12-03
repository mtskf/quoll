import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import { cleanupBetweenTests, getHarness, isDocumentEvent, openTempQuoll, tick } from "./harness";

// A Cmd+S inside the 300 ms edit debounce must save the user's last keystrokes.
// The host holds the will-save until the webview flushes (save-flush →
// edit → Document ack → save-flush-done). Saves go through
// `workspace.save(uri)` on purpose: `document.save()` skips save participants
// on a clean document, so it would not exercise the hold at all.
describe("save-flushes-pending-edit", function () {
  this.timeout(30000);
  afterEach(async () => cleanupBetweenTests(await getHarness()));

  it("save waits for the webview's pending edit and writes its bytes", async () => {
    const harness = await getHarness();
    const { panel, file, uri } = await openTempQuoll(harness, "seed\n", "save-flush-pending", null);
    // Make the host treat the webview as ready, then play the webview ourselves.
    panel.simulateInbound({ protocol: PROTOCOL_VERSION, type: "ready" });
    const seed = await harness.waitForEvent(isDocumentEvent, 8000);
    const typed = "seed\nlast keystrokes\n";
    let flushRequestId: string | null = null;

    // The fake webview holds an un-posted Edit (as inside the debounce window):
    // only on `save-flush` does it post the Edit, wait for the ack, then answer.
    harness.webviewPostMessageOverride = (m) => {
      if (m.type === "save-flush") {
        flushRequestId = m.requestId as string;
        void (async () => {
          // A beat of latency: without the hold the save has already snapshotted
          // the document by then, so only a real wait can see the Edit.
          await tick(200);
          panel.simulateInbound({
            protocol: PROTOCOL_VERSION,
            type: "edit",
            editId: 1,
            baseDocVersion: seed.message.docVersion,
            content: typed,
          });
          await harness.waitForEvent((e) => isDocumentEvent(e) && e.message.settledEditId === 1);
          panel.simulateInbound({
            protocol: PROTOCOL_VERSION,
            type: "save-flush-done",
            requestId: flushRequestId as string,
          });
        })();
      }
      return Promise.resolve(true);
    };

    assert.strictEqual(await fs.readFile(file, "utf8"), "seed\n");
    await vscode.workspace.save(uri);
    assert.notStrictEqual(flushRequestId, null, "the will-save listener never requested a flush");
    assert.strictEqual(await fs.readFile(file, "utf8"), typed);
  });

  it("save with no pending input is answered by the real webview, not the timeout", async () => {
    const harness = await getHarness();
    const { panel, file, uri } = await openTempQuoll(harness, "seed\n", "save-flush-idle", null);
    await harness.waitForEvent(isDocumentEvent, 8000);
    // The real webview must be up: it is the one answering below.
    await harness.waitForInbound((e) => (e.raw as { type?: string }).type === "ready");

    const started = Date.now();
    await vscode.workspace.save(uri);
    const elapsed = Date.now() - started;

    // simulateInbound skips the inbound recorder, so this ack came off the wire.
    const done = await harness.waitForInbound(
      (e) => (e.raw as { type?: string }).type === "save-flush-done",
      1000
    );
    assert.ok(done.timestamp >= started, "ack predates the save");
    // Below the host's 1000 ms save-flush timeout: a save released by the
    // timeout instead of the ack (a dead `save-flush-done` arm) goes red here.
    assert.ok(elapsed < 1000, `save took ${elapsed} ms — released by the timeout, not the ack`);
    assert.strictEqual(await fs.readFile(file, "utf8"), "seed\n");
    assert.ok(panel.document);
  });
});
