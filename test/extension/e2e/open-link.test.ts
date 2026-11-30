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

describe("open-link", function () {
  this.timeout(15000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    harness.openLinkOverride = null;
    await cleanupBetweenTests(harness);
  });

  it("resolves and opens a relative .md link target with the Quoll editor", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const opened: string[] = [];
    harness.openLinkOverride = (uri): Promise<unknown> => {
      opened.push(uri.path);
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel, "no active panel after openFixtureWithQuoll");
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./link-target.md",
    });

    await pollUntil(() => opened.length === 1, "the open-link target to open", 5000);

    assert.strictEqual(opened.length, 1, "expected the open-link target to be opened once");
    assert.ok(
      opened[0].endsWith("/link-target.md"),
      `expected the resolved target to end with /link-target.md, got ${opened[0]}`
    );
  });

  it("opens a non-.md link target in VS Code's default editor", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const panel = harness.activePanel;
    assert.ok(panel, "no active panel after openFixtureWithQuoll");
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./code-ref-target.ts",
    });

    await pollUntil(
      () => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return (
          input instanceof vscode.TabInputText && input.uri.path.endsWith("/code-ref-target.ts")
        );
      },
      "code-ref-target.ts to open as the active text tab",
      5000
    );
  });

  it("does NOT open a target that escapes the workspace/document dir", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const opened: string[] = [];
    harness.openLinkOverride = (uri): Promise<unknown> => {
      opened.push(uri.path);
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "../../../../../../etc/passwd.md",
    });

    // Dropped, but NOT silently: the webview already promised this click
    // (containment is the one gate it cannot run), so the refusal owes the user
    // a toast. The unit suite pins the message on the pure function; this pins
    // that the panel actually wires `showError` into that arm — the toast
    // reaches the real host surface the harness records.
    const refusal = await harness.waitForError((msg) => msg.includes("points outside"), 5000);
    assert.deepStrictEqual(
      opened,
      [],
      "expected the host containment gate to drop an out-of-scope open-link"
    );
    assert.ok(
      !refusal.includes("passwd"),
      `the refusal toast must not echo the untrusted destination, got ${refusal}`
    );
  });

  it("decodes %20 in a relative link and resolves the space-named target", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const opened: string[] = [];
    harness.openLinkOverride = (uri): Promise<unknown> => {
      opened.push(uri.path);
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./my%20notes.md",
    });
    await pollUntil(() => opened.length === 1, "the decoded open-link target to open", 5000);

    assert.strictEqual(opened.length, 1);
    assert.ok(
      opened[0].endsWith("/my notes.md"),
      `expected the decoded space-named target, got ${opened[0]}`
    );
  });

  it("rejects a percent-encoded traversal after decoding (real Uri.joinPath)", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const opened: string[] = [];
    harness.openLinkOverride = (uri): Promise<unknown> => {
      opened.push(uri.path);
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd.md",
    });
    await harness.waitForError((msg) => msg.includes("points outside"), 5000);

    assert.deepStrictEqual(opened, [], "decoded ../ traversal must be dropped by containment");
  });

  it("refuses a symlink whose real target is outside the document directory", async () => {
    const harness = await getHarness();
    await openFixtureWithQuoll("link-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);

    const opened: string[] = [];
    harness.openLinkOverride = (uri): Promise<unknown> => {
      opened.push(uri.path);
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./escape-link.md",
    });
    await harness.waitForError((msg) => msg.includes("points outside"), 5000);

    assert.deepStrictEqual(opened, [], "the realpath guard must refuse the symlink target");
  });
});
