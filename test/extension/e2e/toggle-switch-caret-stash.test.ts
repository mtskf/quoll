// Regression (REV-20261203-05): a text → Quoll toggle on a document that
// ALREADY has a Quoll tab must not leave the switch caret stashed. With
// `supportsMultipleEditorsPerDocument: false`, `vscode.openWith` just reveals
// the existing panel — `resolveCustomTextEditor` never runs, so the panel-side
// `takeSwitchCaret` never consumes the stash. A later ordinary open would then
// jump to the stale toggle caret.

import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  makeTempDirSync,
  showTextBesideQuoll,
  tick,
  VIEW_TYPE,
} from "./harness";

const allTabs = (): vscode.Tab[] => vscode.window.tabGroups.all.flatMap((g) => g.tabs);
const isReady = (event: { raw: unknown }): boolean =>
  (event.raw as { type?: string } | null)?.type === "ready";

describe("toggle onto an existing Quoll tab leaves no switch caret behind", function () {
  this.timeout(30000);

  before(async () => {
    await getHarness();
  });
  afterEach(async () => {
    await cleanupBetweenTests(await getHarness());
  });

  it("a toggle into a FRESH Quoll panel still applies the text editor's caret", async () => {
    // Positive half: the stash is cleared once openWith settles, so the fresh
    // panel must have taken it inside resolveCustomTextEditor before that.
    const harness = await getHarness();
    const dir = makeTempDirSync("switch-caret-fresh");
    const uri = vscode.Uri.file(path.join(dir, "fresh.md"));
    fs.writeFileSync(uri.fsPath, "# Title\n\nbody line\n\nmore\n", "utf8");
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const caret = new vscode.Position(2, 4);
    editor.selection = new vscode.Selection(caret, caret);
    harness.clearEvents();

    await vscode.commands.executeCommand("quoll.toggleEditor");
    const evt = await harness.waitForEvent((e) => e.message.type === "caret-apply", 8000);
    assert.deepStrictEqual(
      { line: evt.message.line, character: evt.message.character },
      { line: 2, character: 4 }
    );
  });

  it("a later normal open of the document does not apply the toggle caret", async () => {
    const harness = await getHarness();
    const dir = makeTempDirSync("switch-caret-stash");
    const uri = vscode.Uri.file(path.join(dir, "stash.md"));
    fs.writeFileSync(uri.fsPath, "# Title\n\nbody line\n\nmore\n", "utf8");

    // 1. Quoll tab, then a text tab for the same doc in the same group.
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    await harness.waitForInbound(isReady, 8000);
    await showTextBesideQuoll(uri, { preview: false });
    await tick(300);
    const editor = vscode.window.activeTextEditor;
    assert.ok(
      editor && editor.document.uri.toString() === uri.toString(),
      "precondition: the markdown text editor is active"
    );
    const stale = new vscode.Position(2, 4);
    editor.selection = new vscode.Selection(stale, stale);

    // 2. Toggle text → Quoll: openWith reveals the existing Quoll panel.
    await vscode.commands.executeCommand("quoll.toggleEditor");
    await tick(500);

    // 3. Close every editor for the doc, then open it again normally.
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await tick(300);
    assert.strictEqual(allTabs().length, 0, "precondition: all tabs closed");
    harness.clearEvents();
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    // Wait on the reopened panel's seed Document: clearEvents() drains only the
    // outbound stream, so waitForInbound(isReady) would match step 1's stale
    // `ready`. The seed is posted while handling `ready`, just before any
    // switch-caret apply, so the tick below covers the window it would land in.
    await harness.waitForEvent(isDocumentEvent, 8000);
    await tick(500);

    const caretApplies = harness.events.filter((e) => e.message.type === "caret-apply");
    assert.deepStrictEqual(
      caretApplies.map((e) => e.message),
      [],
      "a normal open must not apply the stale toggle caret"
    );
  });
});
