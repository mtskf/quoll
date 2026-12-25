import * as assert from "node:assert";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  getHarness,
  isDocumentEvent,
  openFixtureWithQuoll,
  pollUntil,
  tick,
} from "./harness";

describe("open-code-reference", function () {
  this.timeout(15000);

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    harness.openCodeReferenceOverride = null;
    harness.codeReferenceExistsOverride = null;
    await cleanupBetweenTests(harness);
  });

  async function seed() {
    const harness = await getHarness();
    await openFixtureWithQuoll("code-ref-source.md");
    await harness.waitForEvent(isDocumentEvent, 8000);
    return harness;
  }

  it("opens an existing workspace file at the parsed line/col", async () => {
    const harness = await seed();
    const opened: Array<{ path: string; line?: number; col?: number }> = [];
    harness.codeReferenceExistsOverride = () => Promise.resolve(true);
    harness.openCodeReferenceOverride = (uri, line, col) => {
      opened.push({ path: uri.path, line, col });
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel, "no active panel after openFixtureWithQuoll");
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-code-reference",
      path: "code-ref-target.ts",
      line: 2,
    });

    await tick(50);

    assert.strictEqual(opened.length, 1, "expected the code reference to be opened once");
    assert.ok(
      opened[0].path.endsWith("/code-ref-target.ts"),
      `expected the resolved target to end with /code-ref-target.ts, got ${opened[0].path}`
    );
    assert.strictEqual(opened[0].line, 2);
  });

  it("never opens a workspace-escape path", async () => {
    const harness = await seed();
    let opened = 0;
    harness.codeReferenceExistsOverride = () => Promise.resolve(true);
    harness.openCodeReferenceOverride = () => {
      opened += 1;
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-code-reference",
      path: "../../../../etc/passwd",
    });

    await tick(50);

    assert.strictEqual(opened, 0, "expected the host containment gate to drop an escape path");
  });

  it("never opens a missing file", async () => {
    const harness = await seed();
    let opened = 0;
    harness.codeReferenceExistsOverride = () => Promise.resolve(false);
    harness.openCodeReferenceOverride = () => {
      opened += 1;
      return Promise.resolve(undefined);
    };

    const panel = harness.activePanel;
    assert.ok(panel);
    panel.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-code-reference",
      path: "code-ref-target.ts",
      line: 2,
    });

    await tick(50);

    assert.strictEqual(opened, 0, "expected a missing target to never be opened");
  });

  // Any other open of a file that has a Quoll tab goes back to that tab. This one
  // is Quoll's own and asks for the text editor, so it must stay.
  it("keeps the text tab when the target also has a Quoll tab", async () => {
    const target = await openFixtureWithQuoll("sample.md");
    const harness = await seed();
    await pollUntil(
      () => harness.activePanel?.document.uri.path.endsWith("/code-ref-source.md") === true,
      "the source panel is active"
    );
    harness.activePanel?.simulateInbound({
      protocol: PROTOCOL_VERSION,
      type: "open-code-reference",
      path: "sample.md",
      line: 1,
    });
    await tick(1500); // give any (erroneous) return time to fire

    const { tabs } = vscode.window.tabGroups.activeTabGroup;
    const isTarget = (t: vscode.Tab): boolean =>
      (t.input as { uri?: vscode.Uri } | undefined)?.uri?.toString() === target.toString();
    assert.deepStrictEqual(
      tabs.filter(isTarget).map((t) => [t.input instanceof vscode.TabInputText, t.isActive]),
      [
        [false, false],
        [true, true],
      ]
    );
  });
});
