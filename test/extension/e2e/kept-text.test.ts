import * as assert from "node:assert";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  deferred,
  discardUntitledTabs,
  getHarness,
  isDocumentEvent,
  openTempQuoll,
  pollUntil,
  tick,
  untitledTextTabs,
} from "./harness";
import type { RecordedEventShape, TestHarnessShape, WebviewToHostShape } from "./types";

// The host side of kept text: what a page sends reaches untitled documents, and
// the page is answered. The page side runs in test/webview-browser; pages of a
// host that died, in the restart rig.

const keptText = (id: string, texts: string[]): WebviewToHostShape => ({
  protocol: PROTOCOL_VERSION,
  type: "kept-text",
  id,
  name: "notes/a.md",
  texts,
  complete: true,
});

const answerTo = (harness: TestHarnessShape, id: string): Promise<RecordedEventShape> =>
  harness.waitForEvent(
    (e): e is RecordedEventShape => e.message.type === "kept-text-done" && e.message.id === id,
    8000
  );

describe("kept-text", function () {
  this.timeout(30000);

  afterEach(async () => {
    await cleanupBetweenTests(await getHarness());
  });

  it("opens every text behind the Quoll tab, then answers", async () => {
    const harness = await getHarness();
    const { panel } = await openTempQuoll(harness, "# a\n", "kept-text-open", null);
    await harness.waitForEvent(isDocumentEvent, 8000);
    const front = vscode.window.tabGroups.activeTabGroup.activeTab?.label;
    harness.openUntitledOverride = null; // the real path
    try {
      panel.simulateInbound(keptText("one", ["# first\n", "# second\n"]));
      const answer = await answerTo(harness, "one");
      assert.strictEqual(answer.message.ok, true);
      const uris = untitledTextTabs().map((t) => (t.input as vscode.TabInputText).uri.toString());
      const opened = vscode.workspace.textDocuments
        .filter((d) => uris.includes(d.uri.toString()))
        .map((d) => d.getText());
      assert.deepStrictEqual(opened.sort(), ["# first\n", "# second\n"]);
      assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, front);
      assert.ok(panel.webviewPanel.active, "the Quoll tab must stay in front");
    } finally {
      await discardUntitledTabs();
    }
  });

  it("answers false and says so when a text gets no tab", async () => {
    const harness = await getHarness();
    const { panel } = await openTempQuoll(harness, "# a\n", "kept-text-fail", null);
    harness.openUntitledOverride = () => Promise.reject(new Error("no tab"));
    panel.simulateInbound(keptText("two", ["# first\n"]));
    assert.strictEqual((await answerTo(harness, "two")).message.ok, false);
    assert.strictEqual(
      harness.lastError,
      "Quoll could not reopen the unsaved draft for notes/a.md."
    );
  });

  it("is taken and answered while an Edit holds the write lock, and touches no document", async () => {
    const harness = await getHarness();
    const { panel } = await openTempQuoll(harness, "# a\n", "kept-text-lock", null);
    const seed = await harness.waitForEvent(isDocumentEvent, 8000);
    const gate = deferred<boolean>();
    harness.applyEditOverride = () => gate.promise;
    const opened: string[] = [];
    harness.openUntitledOverride = (content) => {
      opened.push(content);
      return Promise.resolve();
    };
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "edit",
      editId: 1,
      content: "# held\n",
      baseDocVersion: seed.message.docVersion,
    });
    const documents = () => harness.events.filter(isDocumentEvent).length;
    const before = documents();
    // Neither does the page's word on whether it can store release the lock.
    panel.simulateInbound({ protocol: PROTOCOL_VERSION, type: "can-store", value: false });
    panel.simulateInbound(keptText("three", ["# kept\n"]));
    assert.strictEqual((await answerTo(harness, "three")).message.ok, true);
    assert.deepStrictEqual(opened, ["# kept\n"]);
    assert.strictEqual(documents(), before, "no Document while the lock is held");
    assert.strictEqual(panel.document.getText(), "# a\n");
    gate.resolve(false);
    await harness.waitForEvent((e) => isDocumentEvent(e) && e.message.settledEditId === 1, 8000);
  });

  // The page itself edits here: only then does it keep the text that the host's own
  // rescue opens too. Format Document is an edit that needs no focus.
  for (const first of ["rescue", "page"] as const) {
    it(`a write refused after the close gives one tab, the ${first} first`, async () => {
      const harness = await getHarness();
      const other = await openTempQuoll(harness, "# b\n", "kept-text-other", null);
      const { panel, uri } = await openTempQuoll(
        harness,
        "* a\n* b\n",
        "kept-text-twice",
        other.panel
      );
      // The host posts this only in answer to the page's `ready`. The seed Document
      // goes out before the page listens, and a message sent then is lost.
      await harness.waitForEvent(
        (e) => e.message.type === "view-state-restore" && e.uri === uri.toString(),
        8000
      );
      const gate = deferred<boolean>();
      let applies = 0;
      harness.applyEditOverride = () => {
        applies++;
        return gate.promise;
      };
      harness.openUntitledOverride = null; // the real path
      const handedOver = () =>
        harness.events.some((e) => e.message.type === "kept-text-done" && e.message.ok === true);
      try {
        await panel.webviewPanel.webview.postMessage({
          protocol: PROTOCOL_VERSION,
          type: "format-document",
        });
        await pollUntil(() => applies === 1, "the page's Edit");
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        assert.ok(tab);
        harness.clearEvents(); // from here on only this page's copy can be taken
        await vscode.window.tabGroups.close(tab);
        if (first === "rescue") {
          gate.resolve(false);
          await pollUntil(() => untitledTextTabs().length === 1, "the rescued draft");
          await pollUntil(handedOver, "the page's copy to be taken");
        } else {
          await pollUntil(handedOver, "the page's copy to be taken");
          assert.strictEqual(untitledTextTabs().length, 1, "the page's copy has a tab");
          gate.resolve(false);
        }
        await tick(1000);
        const uris = untitledTextTabs().map((t) => (t.input as vscode.TabInputText).uri.toString());
        assert.strictEqual(uris.length, 1);
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uris[0]);
        assert.strictEqual(doc?.getText(), "- a\n- b\n");
      } finally {
        await discardUntitledTabs();
      }
    });
  }

  it("tells every page that the host is there, a hidden one too", async () => {
    const harness = await getHarness();
    const hidden = await openTempQuoll(harness, "# a\n", "kept-text-hidden", null);
    const shown = await openTempQuoll(harness, "# b\n", "kept-text-shown", hidden.panel);
    assert.strictEqual(hidden.panel.webviewPanel.visible, false);
    for (const { uri } of [hidden, shown]) {
      await harness.waitForEvent(
        (e): e is RecordedEventShape => e.message.type === "alive" && e.uri === uri.toString(),
        8000
      );
    }
  });
});
