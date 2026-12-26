import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  makeTempDir,
  openFixtureWithQuoll,
  tick,
  VIEW_TYPE,
} from "./harness";

// Pins the panel-side catch in resolveCustomTextEditor: when the webview
// HTML build throws, the panel logs, shows a toast, and returns early
// (no listeners wired, activePanel never set). webview-html.test.ts pins
// that buildWebviewHtml throws; this pins the panel's recovery from it.
describe("webview-html-build-failure", function () {
  this.timeout(15000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    // Clear the override BEFORE cleanup re-opens / closes editors so a
    // teardown-time resolve does not re-trigger the throw. reset() also
    // nulls it, but that fires after closeAllEditors.
    harness.buildWebviewHtmlOverride = null;
    await cleanupBetweenTests(harness);
  });

  it("surfaces a toast and returns early when the webview HTML build throws", async () => {
    const harness = await getHarness();
    harness.buildWebviewHtmlOverride = () => {
      throw new Error("synthetic-webview-html-build-failure");
    };

    await openFixtureWithQuoll("sample.md");

    const errorMsg = await harness.waitForError(
      (msg) => /failed to initialise the editor/i.test(msg),
      5000
    );
    assert.ok(errorMsg, "expected the panel-side catch to call showError");

    // Early-return contract: the catch returns before setActivePanel, so no
    // panel is installed.
    assert.strictEqual(
      harness.activePanel,
      null,
      "panel must NOT be installed after an HTML-build failure (early return)"
    );
  });

  it("leaves the file open as text beside the blank tab, and in Quoll once that works", async () => {
    const harness = await getHarness();
    const file = path.join(await makeTempDir("html-build-failure"), "a.md");
    await fs.writeFile(file, "# a\n");
    const uri = vscode.Uri.file(file);
    const active = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    let tries = 0;
    harness.buildWebviewHtmlOverride = () => {
      tries++;
      throw new Error("synthetic-webview-html-build-failure");
    };
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    // The replacement of a dead tab relies on this when `openWith` returns.
    assert.strictEqual(tries, 1);

    await vscode.commands.executeCommand("vscode.open", uri);
    // Long enough for a return to the blank tab.
    await tick(1500);
    assert.ok(active() instanceof vscode.TabInputText, "the text tab stays in front");
    assert.strictEqual(tries, 1);

    harness.buildWebviewHtmlOverride = null;
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    await harness.waitForEvent(isDocumentEvent, 8000);
    assert.ok(active() instanceof vscode.TabInputCustom);
  });
});
