import * as assert from "node:assert";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  openFixtureWithQuoll,
  pollUntil,
} from "./harness";

// Pins the two webview→host side channels that the unit suites only cover
// through injected deps: the panel must bind `update-config` to a GLOBAL
// write, and `list-directory` to a real `directory-listing` post. Folder
// overrides are out of reach here — the E2E host opens no workspace.
describe("update-config + list-directory wiring", function () {
  this.timeout(20000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    await cleanupBetweenTests(await getHarness());
  });

  it("update-config writes the value at Global scope", async () => {
    const key = "quoll.editor.lineHeight";
    // Restore the EXACT prior global value (undefined clears the entry).
    const original = vscode.workspace.getConfiguration().inspect(key)?.globalValue;
    try {
      await vscode.workspace
        .getConfiguration()
        .update(key, undefined, vscode.ConfigurationTarget.Global);

      await openFixtureWithQuoll("sample.md");
      const harness = await getHarness();
      await harness.waitForEvent(isDocumentEvent, 8000);
      const panel = harness.activePanel;
      assert.ok(panel, "no active panel after openFixtureWithQuoll");

      panel.simulateInbound({
        protocol: PROTOCOL_VERSION,
        type: "update-config",
        key,
        value: "roomy",
      });

      await pollUntil(
        () => vscode.workspace.getConfiguration().inspect(key)?.globalValue === "roomy",
        `${key} globalValue to become "roomy"`,
        5000
      );
    } finally {
      await vscode.workspace
        .getConfiguration()
        .update(key, original, vscode.ConfigurationTarget.Global);
    }
  });

  it("list-directory posts a directory-listing of the document's folder", async () => {
    await openFixtureWithQuoll("link-source.md");
    const harness = await getHarness();
    await harness.waitForEvent(isDocumentEvent, 8000);
    const panel = harness.activePanel;
    assert.ok(panel, "no active panel after openFixtureWithQuoll");

    const requestId = "e2e-list-directory";
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "list-directory",
      requestId,
      dir: "",
    });

    const listing = await harness.waitForEvent(
      (e) => e.message.type === "directory-listing" && e.message.requestId === requestId,
      5000
    );
    const entries = listing.message.entries as { name: string; kind: string }[] | null;
    assert.ok(Array.isArray(entries), "expected a successful (non-null) listing");
    assert.ok(
      entries.some((e) => e.name === "link-target.md" && e.kind === "file"),
      `expected the sibling fixture link-target.md, got ${JSON.stringify(entries)}`
    );
  });
});
