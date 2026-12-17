import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import { cleanupBetweenTests, getHarness, openTempQuoll, tick, VIEW_TYPE } from "./harness";
import type { PanelControlsShape, TestHarnessShape } from "./types";

// Two Quoll panels on the SAME uri (Split Editor: VS Code 1.94 ignores
// `supportsMultipleEditorsPerDocument: false` for a CustomTextEditorProvider).
// Both panels' onDidChangeActiveTextEditor trackers match the same text editor;
// only the panel the user just left may apply its caret. Unarbitrated, the
// later-registered panel (B) runs last and its caret wins.

async function pollUntil(cond: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await tick(50);
  }
}

async function openSecondPanel(
  harness: TestHarnessShape,
  uri: vscode.Uri,
  previous: PanelControlsShape
): Promise<PanelControlsShape> {
  await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE, {
    viewColumn: vscode.ViewColumn.Beside,
  });
  await pollUntil(
    () => harness.activePanel !== null && harness.activePanel !== previous,
    "a second Quoll panel on the same uri"
  );
  return harness.activePanel as PanelControlsShape;
}

const report = (panel: PanelControlsShape, line: number, character: number): void => {
  panel.simulateInbound({
    protocol: PROTOCOL_VERSION,
    type: "caret-report",
    line,
    character,
    selectedChars: 0,
  });
};

describe("two-panel-same-uri-caret", function () {
  this.timeout(30000);
  const files: string[] = [];

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
    await Promise.all(files.splice(0).map((f) => fs.unlink(f).catch(() => undefined)));
  });

  it("leaving panel A for the text editor applies A's caret, not the sibling B's", async () => {
    const harness = await getHarness();
    const a = await openTempQuoll(harness, "l0\nl1\nl2\nl3\n", "split-caret", null);
    files.push(a.file);
    const b = await openSecondPanel(harness, a.uri, a.panel);
    assert.notStrictEqual(a.panel, b, "Split must yield a distinct second panel");
    assert.notStrictEqual(
      a.panel.webviewPanel.viewColumn,
      b.webviewPanel.viewColumn,
      "the two panels must sit in different groups"
    );

    // The user goes back into A (in its own group): A is the panel they will leave.
    const columnA = a.panel.webviewPanel.viewColumn;
    a.panel.webviewPanel.reveal(columnA);
    await pollUntil(() => a.panel.webviewPanel.active, "panel A active");
    report(a.panel, 1, 1);
    report(b, 3, 2);
    await tick(50);

    // A → its group's text editor for the same uri.
    const doc = await vscode.workspace.openTextDocument(a.uri);
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: columnA,
      preview: false,
    });
    await tick(200);
    assert.strictEqual(editor.selection.active.line, 1, "caret line is panel A's, not B's");
    assert.strictEqual(editor.selection.active.character, 1, "caret character is panel A's");
  });
});
