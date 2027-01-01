import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  makeTempDir,
  showTextBesideQuoll,
  tick,
  VIEW_TYPE,
} from "./harness";

const PROTOCOL = PROTOCOL_VERSION;

describe("caret-handoff", function () {
  this.timeout(25000);
  let tempFile: string | null = null;

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
    if (tempFile) {
      await fs.unlink(tempFile).catch(() => undefined);
      tempFile = null;
    }
  });

  it("caret-report inbound mutates no document and posts no Document event (reducer bypass)", async () => {
    const dir = await makeTempDir("caret-bypass");
    tempFile = path.join(dir, "caret-bypass.md");
    await fs.writeFile(tempFile, "line0\nline1\nline2\n");
    const uri = vscode.Uri.file(tempFile);
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);

    const harness = await getHarness();
    await harness.waitForEvent(isDocumentEvent, 8000);

    const doc = await vscode.workspace.openTextDocument(uri);
    const textBefore = doc.getText();
    const versionBefore = doc.version;

    // Quiesce first: the eager seed AND the `ready` handshake each post a
    // Document, and a webview cold start has no upper bound, so wait for the
    // handshake itself. `view-state-restore` is posted only by the host's
    // `ready` arm, right after that arm's Document, so once it is recorded the
    // ready-response Document is too.
    const restore = await harness.waitForEvent(
      (e) => e.message.type === "view-state-restore" && e.uri === uri.toString(),
      8000
    );
    // Count only what was recorded BEFORE the restore: a total would also pass
    // if the host posted its ready-response Document after it.
    const beforeRestore = harness.events.slice(0, harness.events.indexOf(restore));
    assert.ok(
      beforeRestore.filter((e) => isDocumentEvent(e) && e.uri === uri.toString()).length >= 2,
      "the seed and ready-response Documents must both precede view-state-restore"
    );
    harness.clearEvents();

    // Explicit non-null guard (Codex #3): `activePanel?.` would make this a
    // vacuous pass if the panel were unset (no inbound sent → trivially "no
    // Document, doc unchanged"). Assert it is present so the test cannot
    // silently no-op.
    const panel = harness.activePanel;
    assert.ok(panel, "activePanel must be set before simulating caret-report");
    // Simulate the webview reporting its caret. This must NOT enter the reducer.
    panel.simulateInbound({
      protocol: PROTOCOL,
      type: "caret-report",
      line: 2,
      character: 1,
      selectedChars: 0,
    });
    await tick(200);

    // No Document echo (the side channel never reseeds), and the document is
    // byte-identical at the same version (no Edit / applyEdit happened).
    const docEvents = harness.events.filter((e) => isDocumentEvent(e));
    assert.strictEqual(docEvents.length, 0, "caret-report must not produce a Document event");
    assert.strictEqual(doc.getText(), textBefore, "caret-report must not mutate the document");
    assert.strictEqual(
      doc.version,
      versionBefore,
      "caret-report must not bump the document version"
    );
  });

  it("applies the tracked caret to the live text editor on Quoll→text-editor switch", async () => {
    const dir = await makeTempDir("caret-apply");
    tempFile = path.join(dir, "caret-apply.md");
    await fs.writeFile(tempFile, "line0\nline1\nline2\nline3\n");
    const uri = vscode.Uri.file(tempFile);
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);

    const harness = await getHarness();
    await harness.waitForEvent(isDocumentEvent, 8000);

    // The webview reports a caret while Quoll is active → host stores it.
    const panel = harness.activePanel;
    assert.ok(panel, "activePanel must be set before simulating caret-report");
    panel.simulateInbound({
      protocol: PROTOCOL,
      type: "caret-report",
      line: 2,
      character: 3,
      selectedChars: 0,
    });
    await tick(50);

    // Switch to the DEFAULT text editor for the same uri → host applies the
    // tracked caret to its selection (onDidChangeActiveTextEditor).
    const editor = await showTextBesideQuoll(uri, { preview: false });
    await tick(200);

    const active = editor.selection.active;
    assert.strictEqual(active.line, 2, "caret line carried to the text editor");
    assert.strictEqual(active.character, 3, "caret character carried to the text editor");
  });

  it("posts a caret-apply with the tracked caret on text-editor→Quoll switch (Codex #1)", async () => {
    const dir = await makeTempDir("caret-push");
    tempFile = path.join(dir, "caret-push.md");
    await fs.writeFile(tempFile, "line0\nline1\nline2\nline3\nline4\n");
    const uri = vscode.Uri.file(tempFile);
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);

    const harness = await getHarness();
    await harness.waitForEvent(isDocumentEvent, 8000);
    const panel = harness.activePanel;
    assert.ok(panel, "activePanel must be set");

    // Open + activate the default text editor → Quoll goes inactive (wasActive
    // resets to false). Then move the text editor's caret → host tracks it via
    // onDidChangeTextEditorSelection (activeTextEditor === this editor).
    const editor = await showTextBesideQuoll(uri, { preview: false });
    await tick(100);
    const target = new vscode.Position(3, 4);
    editor.selection = new vscode.Selection(target, target);
    await tick(100);

    // Switch back INTO Quoll (active edge) → host posts a one-shot caret-apply
    // carrying the tracked caret. Host-observable via the recorded events.
    // (`e.message` is the loose mirror `{ type: string } & Record<string,
    // unknown>`, so `.line` / `.character` read as `unknown` — fine for
    // assert.strictEqual.)
    harness.clearEvents();
    panel.webviewPanel.reveal();
    const evt = await harness.waitForEvent((e) => e.message.type === "caret-apply", 8000);
    assert.strictEqual(evt.message.line, 3, "caret-apply carries the tracked line");
    assert.strictEqual(evt.message.character, 4, "caret-apply carries the tracked character");
  });
});
