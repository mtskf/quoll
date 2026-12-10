import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  cleanupBetweenTests,
  EXTENSION_ID,
  fixtureUri,
  getHarness,
  isDocumentEvent,
  openFixtureWithQuoll,
  VIEW_TYPE,
} from "./harness";

// Pins the options the REAL panel hands VS Code (quoll-editor-panel.ts), not
// the pure builder: dropping `localResourceRoots:`, widening it, or turning on
// command URIs leaves the builder's unit test green but reds here. Expected
// roots are rebuilt independently (no buildLocalResourceRoots import).
describe("panel-webview-options", function () {
  this.timeout(15000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
  });

  const bundleRoot = (): string => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `extension ${EXTENSION_ID} not found`);
    return vscode.Uri.joinPath(ext.extensionUri, "dist", "webview").toString();
  };

  async function optionsFor(docUri: vscode.Uri): Promise<vscode.WebviewOptions> {
    const harness = await getHarness();
    await harness.waitForEvent(isDocumentEvent, 8000);
    const panel = harness.activePanel;
    assert.ok(panel, "no active panel");
    assert.strictEqual(panel.document.uri.toString(), docUri.toString());
    return panel.webviewPanel.webview.options;
  }

  it("file doc: roots are exactly [bundle, doc folder]; command URIs off", async () => {
    const uri = await openFixtureWithQuoll("sample.md");
    const options = await optionsFor(uri);

    assert.deepStrictEqual(
      options.localResourceRoots?.map((u) => u.toString()),
      [bundleRoot(), vscode.Uri.file(path.dirname(fixtureUri("sample.md").fsPath)).toString()]
    );
    assert.ok(!options.enableCommandUris, "enableCommandUris must be falsy");
  });

  it("untitled doc: roots are exactly [bundle]; command URIs off", async () => {
    const uri = vscode.Uri.parse("untitled:panel-webview-options.md");
    await vscode.workspace.openTextDocument(uri);
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    const options = await optionsFor(uri);

    assert.deepStrictEqual(
      options.localResourceRoots?.map((u) => u.toString()),
      [bundleRoot()]
    );
    assert.ok(!options.enableCommandUris, "enableCommandUris must be falsy");
  });
});
