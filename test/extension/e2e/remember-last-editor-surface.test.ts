// Regression: within one session, a `.md` reopens in the surface it was last
// shown in (session-only, in-memory). Quoll's custom-editor priority is
// "option", so a FRESH open lands in the built-in text editor
// (vscode.openWith(uri, "default") is the default-surface proxy here). Restore
// is asymmetric (upgrade-to-Quoll only): a Quoll tab opening is always
// intentional and adopted; only a default text open is upgraded back to a
// remembered Quoll surface. Native Open-With-Quoll and deliberate toggles must
// NOT be bounced. Temp files so nothing is mutated and each case has a fresh
// uri key (surface memory is session-lived, never reset between e2e tests).

import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  makeTempDirSync,
  tick,
  VIEW_TYPE,
} from "./harness";

function tempMd(name: string): vscode.Uri {
  const dir = makeTempDirSync("surface");
  const p = path.join(dir, name);
  fs.writeFileSync(p, "# Title\n\nbody\n", "utf8");
  return vscode.Uri.file(p);
}
const customTab =
  (uri: vscode.Uri) =>
  (t: vscode.Tab): boolean =>
    t.input instanceof vscode.TabInputCustom &&
    t.input.viewType === VIEW_TYPE &&
    t.input.uri.toString() === uri.toString();
const textTab =
  (uri: vscode.Uri) =>
  (t: vscode.Tab): boolean =>
    t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString();
const allTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((g) => g.tabs);

async function openInQuoll(uri: vscode.Uri): Promise<void> {
  await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
  const harness = await getHarness();
  await harness.waitForEvent(isDocumentEvent, 8000);
  await tick(300);
}
async function openInText(uri: vscode.Uri): Promise<void> {
  await vscode.commands.executeCommand("vscode.openWith", uri, "default");
  await tick(300);
}
// ONE array close: every handle comes from a single tab-model snapshot before
// any close runs. Closing a snapshot tab-by-tab can hand a stale `Tab` to the
// second close once the first has fired a tab-model event (the hazard
// surface-swap.ts reresolveTab documents) — reachable as soon as both the
// Quoll and the text tab are open at close time.
async function closeDocTabs(uri: vscode.Uri): Promise<void> {
  const matches = (t: vscode.Tab): boolean => customTab(uri)(t) || textTab(uri)(t);
  const tabs = allTabs().filter(matches);
  if (tabs.length > 0) {
    assert.ok(await vscode.window.tabGroups.close(tabs, true));
  }
  await tick(300);
  assert.ok(!allTabs().some(matches), "all document tabs closed before fresh reopen");
}
async function waitFor(pred: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await tick(100);
  }
}

describe("remember last editor surface (session-only)", function () {
  this.timeout(30000);

  before(async () => {
    await getHarness();
  });
  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
  });

  it("Quoll remembered: reopening a file lands it back in Quoll (not text)", async () => {
    const uri = tempMd("remember-quoll.md");
    // Show it in Quoll first — the watcher records "quoll".
    await openInQuoll(uri);
    assert.ok(allTabs().some(customTab(uri)), "precondition: open in Quoll");
    // Close, then FRESH-open (lands in text by "option" priority).
    await closeDocTabs(uri);
    await openInText(uri);
    // The watcher must reopen it in Quoll and close the text tab.
    await waitFor(() => allTabs().some(customTab(uri)) && !allTabs().some(textTab(uri)));
    const tabs = allTabs();
    assert.ok(tabs.some(customTab(uri)), "reopened in Quoll");
    assert.ok(
      !tabs.some(textTab(uri)),
      `text tab consolidated — ${JSON.stringify(tabs.map((t) => t.label))}`
    );
  });

  it("text remembered: reopening a file stays in text (no bounce to Quoll)", async () => {
    const uri = tempMd("remember-text.md");
    // Show in Quoll, then toggle to text — the toggle records "text".
    await openInQuoll(uri);
    const panel = (await getHarness()).activePanel;
    assert.ok(panel, "no active panel");
    panel.simulateInbound({ protocol: PROTOCOL_VERSION, type: "switch-to-text" });
    await waitFor(() => allTabs().some(textTab(uri)) && !allTabs().some(customTab(uri)));
    // Close, then FRESH-open (text).
    await closeDocTabs(uri);
    await openInText(uri);
    await tick(600); // give any (erroneous) restore time to fire
    const tabs = allTabs();
    assert.ok(tabs.some(textTab(uri)), "stays in text");
    assert.ok(!tabs.some(customTab(uri)), "not bounced to Quoll");
  });

  // The native in-place switch (View: Reopen Editor With Text Editor) goes
  // through replaceEditors and never touches Quoll's own swap code. On 1.94 it
  // fires "text opened (Quoll sibling still open)" and "Quoll closed" as
  // separate tab events: the open records nothing, and the watcher's closed
  // loop records "text". If a host ever reorders those events, the text open
  // has no sibling and the reopen below bounces back to Quoll.
  it("Reopen Editor With → Text Editor remembers text", async () => {
    const uri = tempMd("reopen-with-text.md");
    await openInQuoll(uri);
    assert.ok(allTabs().some(customTab(uri)), "precondition: open in Quoll");
    await vscode.commands.executeCommand("workbench.action.reopenTextEditor");
    await waitFor(() => allTabs().some(textTab(uri)) && !allTabs().some(customTab(uri)));
    assert.ok(allTabs().some(textTab(uri)), "replaced by a text tab");
    assert.ok(!allTabs().some(customTab(uri)), "Quoll tab replaced, not kept beside");
    await closeDocTabs(uri);
    await openInText(uri);
    await tick(600); // give any (erroneous) restore time to fire
    const tabs = allTabs();
    assert.ok(tabs.some(textTab(uri)), "stays in text");
    assert.ok(!tabs.some(customTab(uri)), "not bounced to Quoll");
  });

  it("native Open With → Quoll is never bounced, even when text is remembered", async () => {
    const uri = tempMd("open-with.md");
    // Remember text (fresh text open records "text") — the DEFAULT memory state.
    await openInText(uri);
    await tick(300);
    // Now open Quoll (native Open-With analogue). Under the asymmetric rule a
    // Quoll open is always intentional (priority "option" never defaults to
    // Quoll), so it must be adopted, NOT bounced back to text.
    await openInQuoll(uri);
    await tick(600); // give any (erroneous) bounce time to fire
    assert.ok(allTabs().some(customTab(uri)), "Quoll surface adopted (not bounced away)");
  });

  for (const command of [false, true]) {
    it(`unsafe Markdown switches to text and remembers text (${command})`, async () => {
      const uri = tempMd(`unsafe-swap-${command}.md`);
      const harness = await getHarness();
      await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
      const seed = await harness.waitForEvent(isDocumentEvent, 8000);
      const panel = harness.activePanel;
      assert.ok(panel);
      const content = "[x](javascript:1)\n";
      panel.simulateInbound({
        protocol: PROTOCOL_VERSION,
        type: "edit",
        editId: 21,
        baseDocVersion: seed.message.docVersion,
        content,
      });
      await harness.waitForEvent((e) => isDocumentEvent(e) && e.message.settledEditId === 21, 8000);
      if (command) {
        await vscode.commands.executeCommand("quoll.reopenInTextEditor");
      } else {
        panel.simulateInbound({ protocol: PROTOCOL_VERSION, type: "switch-to-text" });
      }
      await waitFor(() => allTabs().some(textTab(uri)) && !allTabs().some(customTab(uri)));
      assert.strictEqual((await vscode.workspace.openTextDocument(uri)).getText(), content);
      assert.strictEqual((await vscode.workspace.openTextDocument(uri)).isDirty, false);
      await closeDocTabs(uri);
      await openInText(uri);
      await tick(600);
      assert.ok(allTabs().some(textTab(uri)));
      assert.ok(!allTabs().some(customTab(uri)));
    });
  }

  it("no memory: a first fresh open is left in text (default), not disturbed", async () => {
    const uri = tempMd("first-open.md");
    await openInText(uri);
    await tick(600);
    const tabs = allTabs();
    assert.ok(tabs.some(textTab(uri)), "left in text");
    assert.ok(!tabs.some(customTab(uri)), "no spurious Quoll reopen");
  });

  // Opening a file again while its Quoll tab is still open (an Explorer click).
  const tabKinds = (uri: vscode.Uri): string[] =>
    allTabs()
      .filter((t) => customTab(uri)(t) || textTab(uri)(t))
      .map((t) => `${customTab(uri)(t) ? "quoll" : "text"}@${t.group.viewColumn}`);

  it("reopening a file with an open Quoll tab goes back to that tab", async () => {
    const uri = tempMd("reopen-open-tab.md");
    await openInQuoll(uri);
    const panel = (await getHarness()).activePanel;
    await openInText(uri);
    await waitFor(() => !allTabs().some(textTab(uri)));
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1"]);
    assert.ok(allTabs().find(customTab(uri))?.isActive, "the Quoll tab shows");
    assert.strictEqual((await getHarness()).activePanel, panel, "the same panel, not a new one");
  });

  it("a line requested while the Quoll tab is open is carried to Quoll", async () => {
    const uri = tempMd("reopen-at-line.md");
    await openInQuoll(uri);
    const harness = await getHarness();
    harness.clearEvents();
    const at = new vscode.Position(2, 3);
    await vscode.window.showTextDocument(uri, { selection: new vscode.Range(at, at) });
    const evt = await harness.waitForEvent((e) => e.message.type === "caret-apply", 8000);
    assert.deepStrictEqual(
      { line: evt.message.line, character: evt.message.character },
      { line: 2, character: 3 }
    );
    await waitFor(() => !allTabs().some(textTab(uri)));
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1"]);
  });

  it("a text tab opened in another group stays beside the Quoll tab", async () => {
    const uri = tempMd("reopen-to-side.md");
    await openInQuoll(uri);
    await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Two });
    await tick(600); // give any (erroneous) return time to fire
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1", "text@2"]);
  });

  it("a file with unsaved changes keeps both tabs and its changes", async () => {
    const uri = tempMd("reopen-dirty.md");
    await openInQuoll(uri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), "EDIT ");
    assert.ok(await vscode.workspace.applyEdit(edit));
    await tick(200);
    await openInText(uri);
    await tick(600); // give any (erroneous) return time to fire
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1", "text@1"]);
    const doc = await vscode.workspace.openTextDocument(uri);
    assert.ok(doc.isDirty && doc.getText().startsWith("EDIT "), "unsaved edit untouched");
    await doc.save(); // so the cleanup's close raises no save prompt
  });

  // Several files dropped or opened together: all but one open like this.
  const openInBackground = (uri: vscode.Uri): Thenable<unknown> =>
    vscode.commands.executeCommand("vscode.open", uri, { background: true, preview: false });

  it("a text tab opened in the background closes and the Quoll tab stays in front", async () => {
    const uri = tempMd("reopen-background.md");
    await openInQuoll(uri);
    let opened = false;
    const sub = vscode.window.tabGroups.onDidChangeTabs((e) => {
      opened ||= e.opened.some((t) => textTab(uri)(t) && !t.isActive);
    });
    try {
      await openInBackground(uri);
      await waitFor(() => opened && !allTabs().some(textTab(uri)));
    } finally {
      sub.dispose();
    }
    assert.ok(opened, "precondition: the text tab opened in the background");
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1"]);
    assert.ok(allTabs().find(customTab(uri))?.isActive, "the Quoll tab shows");
  });

  it("switching to text while a background text tab is being closed still ends in text", async () => {
    const uri = tempMd("reopen-background-switch.md");
    await openInQuoll(uri);
    const panel = (await getHarness()).activePanel;
    assert.ok(panel);
    const sub = vscode.window.tabGroups.onDidChangeTabs((e) => {
      if (e.opened.some(textTab(uri))) {
        sub.dispose();
        panel.simulateInbound({ protocol: PROTOCOL_VERSION, type: "switch-to-text" });
      }
    });
    await openInBackground(uri);
    await waitFor(() => !allTabs().some(customTab(uri)));
    await tick(600); // give any (erroneous) return time to fire
    assert.deepStrictEqual(tabKinds(uri), ["text@1"]);
  });

  // `preserveFocus` gives the state of a user who has moved on, without a race: the
  // text tab is in front of its group while another group is the active one.
  it("closes the text tab without activating its group when the user is in another one", async () => {
    const uri = tempMd("reopen-other-group.md");
    const other = tempMd("other-group.md");
    await openInQuoll(uri);
    await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.Two });
    await vscode.window.showTextDocument(uri, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: true,
      preview: false,
    });
    await waitFor(() => !allTabs().some(textTab(uri)));
    await tick(300);
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1"]);
    assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, vscode.ViewColumn.Two);
  });

  it("leaves the text tab in an inactive group when another file was in front of Quoll", async () => {
    const uri = tempMd("reopen-behind-other-group.md");
    const inFront = tempMd("in-front.md");
    const other = tempMd("other-group-2.md");
    await openInQuoll(uri);
    await vscode.window.showTextDocument(inFront, { preview: false });
    await vscode.window.showTextDocument(other, { viewColumn: vscode.ViewColumn.Two });
    await vscode.window.showTextDocument(uri, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: true,
      preview: false,
    });
    await tick(600); // give any (erroneous) return time to fire
    assert.deepStrictEqual(tabKinds(uri), ["quoll@1", "text@1"]);
    assert.ok(allTabs().find(textTab(uri))?.isActive, "the requested file shows");
    assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, vscode.ViewColumn.Two);
  });
});
