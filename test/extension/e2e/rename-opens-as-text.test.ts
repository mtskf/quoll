import * as assert from "node:assert";
import * as vscode from "vscode";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  openTempQuoll,
  pollUntil,
} from "./harness";

// What VS Code does with a living Quoll tab when its file is renamed: it opens the new
// name in the default editor, as text, and closes the Quoll tab. dead-tabs.ts counts on
// it: the page of a renamed dead tab has ended, and no Quoll page of that file follows.
describe("rename-opens-as-text", function () {
  this.timeout(20000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    await cleanupBetweenTests(await getHarness());
  });

  it("a file open in Quoll is a text tab after a rename", async () => {
    const harness = await getHarness();
    const { uri } = await openTempQuoll(harness, "# renamed\n", "rename-me", null);
    await harness.waitForEvent(isDocumentEvent, 8000);
    const renamed = vscode.Uri.joinPath(uri, "../renamed.md");
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(uri, renamed);
    assert.ok(await vscode.workspace.applyEdit(edit), "the rename was refused");

    const open = () =>
      vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .map(({ input }) => {
          const kind =
            input instanceof vscode.TabInputText
              ? "text"
              : input instanceof vscode.TabInputCustom
                ? input.viewType
                : "other";
          return `${kind} ${(input as { uri?: vscode.Uri }).uri?.toString()}`;
        });
    const wanted = [`text ${renamed.toString()}`];
    await pollUntil(() => open().join() === wanted.join(), "the text tab").catch(() => undefined);
    assert.deepStrictEqual(open(), wanted);
  });
});
