import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  discardUntitledTabs,
  getHarness,
  isDocumentEvent,
  makeTempDir,
  pollUntil,
  tick,
  untitledTextTabs,
  VIEW_TYPE,
} from "./harness";

// Untitled-document verdict (LEARNING.md "Untitled documents"): an untitled doc
// reaches Quoll only through an explicit `vscode.openWith`, where it is a
// read-only mirror of the text model. Write-gate, roots and image-write arms
// are pinned in readonly-uri-no-write / panel-webview-options /
// image-write-readonly; this suite pins the rest of the lifecycle.
describe("untitled-document-lifecycle", function () {
  this.timeout(20000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
  });

  it("mirrors an edit made to the untitled text model, still read-only", async () => {
    const harness = await getHarness();
    const uri = vscode.Uri.parse("untitled:untitled-lifecycle-mirror.md");
    await vscode.workspace.openTextDocument(uri);
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    const seed = await harness.waitForEvent(isDocumentEvent, 8000);
    assert.strictEqual(seed.message.canWrite, false);

    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), "# typed in the text editor\n");
    assert.ok(await vscode.workspace.applyEdit(edit), "applyEdit on the untitled model failed");

    const mirrored = await harness.waitForEvent(
      (e) =>
        isDocumentEvent(e) &&
        e.uri === uri.toString() &&
        e.message.content === "# typed in the text editor\n",
      5000
    );
    assert.strictEqual(
      (mirrored.message as { canWrite?: boolean }).canWrite,
      false,
      "the mirrored Document must stay canWrite=false"
    );
  });

  it("saving an untitled doc with an associated path writes the text model's bytes", async () => {
    const harness = await getHarness();
    const dir = await makeTempDir("untitled-lifecycle-save");
    const file = path.join(dir, "saved.md");
    const uri = vscode.Uri.file(file).with({ scheme: "untitled" });
    await vscode.workspace.openTextDocument(uri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), "# saved body\n");
    assert.ok(await vscode.workspace.applyEdit(edit));
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    const seed = await harness.waitForEvent(isDocumentEvent, 8000);
    assert.strictEqual(seed.message.canWrite, false);

    let applyEditCalls = 0;
    harness.applyEditOverride = async () => {
      applyEditCalls += 1;
      return true;
    };
    // A pending webview edit is the one path that reaches the write seam: on a
    // read-only doc the host must answer it with a resync, never a write, so
    // the save below sees only the text model's bytes.
    const panel = harness.activePanel;
    assert.ok(panel);
    harness.clearEvents();
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "edit",
      editId: 1,
      content: "# webview bytes\n",
      baseDocVersion: seed.message.docVersion,
    });
    await harness.waitForEvent(isDocumentEvent, 3000);
    // Save the active Quoll tab only, never `workspace.save(uri)`: that saves every
    // tab on the document. VS Code opens a second, text tab on a dirty untitled doc
    // up to 800ms after it turned dirty, and empties the untitled model after the
    // first save, so with [text, Quoll] tabs the second save leaves an empty file.
    assert.ok(
      vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputCustom,
      "the Quoll tab must be the active one"
    );
    await vscode.commands.executeCommand("workbench.action.files.save");
    assert.strictEqual(await fs.readFile(file, "utf8"), "# saved body\n");
    assert.strictEqual(applyEditCalls, 0, "Quoll must not write to an untitled doc");
  });

  it("cleanup tolerates a stale untitled tab whose path now exists on disk", async () => {
    const dir = await makeTempDir("untitled-lifecycle-stale-tab");
    const file = path.join(dir, "saved.md");
    await fs.writeFile(file, "on disk\n");
    const staleUri = vscode.Uri.file(file).with({ scheme: "untitled" });
    // Pin the premise: VS Code itself refuses to reopen an untitled doc over an
    // existing file, so the stale tab below cannot make this test pass vacuously.
    await assert.rejects(async () => vscode.workspace.openTextDocument(staleUri));

    const live = await vscode.workspace.openTextDocument({ language: "markdown", content: "x" });
    await vscode.window.showTextDocument(live);
    assert.ok(untitledTextTabs().length > 0, "the unsaved untitled doc has no tab");

    const staleTab = {
      input: new vscode.TabInputText(staleUri),
      group: vscode.window.tabGroups.activeTabGroup,
    } as vscode.Tab;
    let calls = 0;
    await discardUntitledTabs(() => (calls++ === 0 ? [staleTab] : untitledTextTabs()));
    assert.strictEqual(untitledTextTabs().length, 0, "untitled tabs left after cleanup");

    // A tab that never goes away exhausts the attempts; the cause must be the
    // LAST open error, so the listing switches to a second stale tab after the first call.
    const otherFile = path.join(dir, "other.md");
    await fs.writeFile(otherFile, "on disk\n");
    const otherTab = {
      input: new vscode.TabInputText(vscode.Uri.file(otherFile).with({ scheme: "untitled" })),
      group: vscode.window.tabGroups.activeTabGroup,
    } as vscode.Tab;
    let listed = 0;
    await assert.rejects(
      async () => discardUntitledTabs(() => (listed++ === 0 ? [staleTab] : [otherTab])),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("still open after 10 attempts") &&
        error.cause instanceof Error &&
        error.cause.message.includes("other.md")
    );
  });

  it("a bare Untitled-N markdown doc never reaches Quoll, even with a *.md association", async () => {
    const harness = await getHarness();
    const cfg = vscode.workspace.getConfiguration("workbench");
    const previous = cfg.inspect("editorAssociations")?.globalValue;
    const filesCfg = vscode.workspace.getConfiguration("files");
    const previousLanguage = filesCfg.inspect("defaultLanguage")?.globalValue;
    try {
      await cfg.update(
        "editorAssociations",
        { "*.md": VIEW_TYPE },
        vscode.ConfigurationTarget.Global
      );
      // New File only yields a Markdown doc when markdown is the default language.
      await filesCfg.update("defaultLanguage", "markdown", vscode.ConfigurationTarget.Global);
      const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: "x" });
      assert.strictEqual(doc.uri.scheme, "untitled");
      await vscode.commands.executeCommand("vscode.open", doc.uri);
      await vscode.commands.executeCommand("workbench.action.files.newUntitledFile");
      const created = vscode.window.activeTextEditor?.document;
      assert.ok(created, "New File did not open a text editor");
      assert.strictEqual(created.uri.scheme, "untitled");
      assert.notStrictEqual(created.uri.toString(), doc.uri.toString());
      assert.strictEqual(created.languageId, "markdown");
      // Negative wait: give a would-be resolve time to post its seed.
      await tick(1500);
      assert.strictEqual(
        harness.events.filter(isDocumentEvent).length,
        0,
        "no Quoll panel may resolve for an Untitled-N doc"
      );
      const customTabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter((t) => t.input instanceof vscode.TabInputCustom);
      assert.strictEqual(customTabs.length, 0);
      // Positive control: the same association does route a real .md file.
      const real = path.join(await makeTempDir("untitled-lifecycle-assoc"), "real.md");
      await fs.writeFile(real, "real\n");
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(real));
      await pollUntil(
        () => harness.events.some(isDocumentEvent),
        "Quoll seed for the real .md file"
      );
    } finally {
      // Restore both even when one update (setup or restore) rejects: a leaked
      // association would reroute every later suite's .md opens.
      const restored = await Promise.allSettled([
        cfg.update("editorAssociations", previous, vscode.ConfigurationTarget.Global),
        filesCfg.update("defaultLanguage", previousLanguage, vscode.ConfigurationTarget.Global),
      ]);
      const failed = restored.filter((r) => r.status === "rejected");
      assert.strictEqual(failed.length, 0, `config restore failed: ${JSON.stringify(failed)}`);
    }
  });
});
