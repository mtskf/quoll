import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { PROTOCOL_VERSION } from "./constants";
import {
  cleanupBetweenTests,
  getHarness,
  makeTempDir,
  tick,
  VIEW_TYPE,
  writeUntilObserved,
} from "./harness";
import type { PanelControlsShape, StatusBarItemProbeShape, TestHarnessShape } from "./types";

// Pins the panel-side status-bar wiring PR #158 left untested: the item shows on
// the panel's ACTIVE edge, hides on the INACTIVE edge, is independent per panel,
// and disposes with the panel. window.createStatusBarItem is invisible to the
// E2E harness (the real item exposes nothing the test host can read back), so
// under the harness the panel builds recording FakeStatusBarItems and hands the
// set through PanelControls.statusBarItems (src/extension/test-harness.ts).
//
// Counting note: raw show/hide COUNTS are NOT asserted `=== 1` per transition.
// VS Code may fire several onDidChangeViewState events for one tab switch, and
// the panel re-shows + refreshes caret on every active event, so the show count
// for a single activation is `>= 1`, not exactly 1. The load-bearing,
// non-flaky signals are instead: (a) the deterministic `visible` end-state,
// (b) the WRONG edge NOT firing — the counter that must not move stays equal to
// its pre-transition snapshot, which is what proves "shows on active / hides on
// inactive" AND per-panel independence — and (c) dispose firing exactly once
// (teardown runs once, so `=== 1` there is deterministic).

// Poll a predicate until true or the deadline passes. Used to await the
// onDidChangeViewState-driven `visible` transitions (async, VS-Code-timed).
async function pollUntil(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await tick(50);
  }
}

// Open a temp .md in Quoll and return the NEWLY-registered panel controls. The
// harness tracks only the most-recently-resolved panel as `activePanel`, so
// poll until it becomes a panel distinct from `previous`. Mirrors the helper in
// two-panel-config-caret.test.ts.
async function openTempQuoll(
  harness: TestHarnessShape,
  content: string,
  slug: string,
  previous: PanelControlsShape | null,
  openOptions?: vscode.TextDocumentShowOptions
): Promise<{ uri: vscode.Uri; file: string; panel: PanelControlsShape }> {
  const dir = await makeTempDir(`sbar-${slug}`);
  const file = path.join(dir, `${slug}.md`);
  await fs.writeFile(file, content);
  const uri = vscode.Uri.file(file);

  await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE, openOptions);
  const deadline = Date.now() + 8000;
  for (;;) {
    const panel = harness.activePanel;
    if (panel && panel !== previous) {
      return { uri, file, panel };
    }
    if (Date.now() >= deadline) {
      throw new Error(`panel for ${slug} did not register a distinct activePanel`);
    }
    await tick(50);
  }
}

const allVisible = (items: readonly StatusBarItemProbeShape[]): boolean =>
  items.length === 4 && items.every((i) => i.visible);
const allHidden = (items: readonly StatusBarItemProbeShape[]): boolean =>
  items.length === 4 && items.every((i) => !i.visible);

// Snapshot the show/hide counts so a later assertion can prove a counter did
// (or did NOT) move across a transition.
type Counts = { show: number; hide: number };
const snapshot = (items: readonly StatusBarItemProbeShape[]): Counts[] =>
  items.map((i) => ({ show: i.showCount, hide: i.hideCount }));

describe("status-bar-active-edge", function () {
  this.timeout(40000);

  const files: string[] = [];

  before(async () => {
    await getHarness();
  });

  afterEach(async () => {
    const harness = await getHarness();
    await cleanupBetweenTests(harness);
    await Promise.all(files.splice(0).map((f) => fs.unlink(f).catch(() => undefined)));
  });

  it("shows on the active edge, hides on the inactive edge, per panel, and disposes on close", async () => {
    const harness = await getHarness();

    // --- Panel A opens active → its status-bar items show -------------------
    const a = await openTempQuoll(harness, "a0\na1\na2\n", "doca", null);
    files.push(a.file);
    assert.strictEqual(
      a.panel.statusBarItems.length,
      4,
      "panel A must expose four status-bar items"
    );
    await pollUntil(() => allVisible(a.panel.statusBarItems), "panel A status bar visible");
    for (const item of a.panel.statusBarItems) {
      assert.ok(item.showCount >= 1, "A item shown on the active edge");
      assert.strictEqual(item.hideCount, 0, "A item not hidden while it is the only/active panel");
    }
    // Native right-aligned, descending priority (caret leftmost = highest);
    // the word/char count slot is appended rightmost (99).
    assert.deepStrictEqual(
      a.panel.statusBarItems.map((i) => i.priority),
      [102, 101, 100, 99],
      "status-bar items keep native caret→eol→language order with count appended"
    );

    // --- Panel B opens → A goes inactive (hide), B shows -------------------
    const aAfterOpen = snapshot(a.panel.statusBarItems);
    const b = await openTempQuoll(harness, "b0\nb1\nb2\nb3\n", "docb", a.panel);
    files.push(b.file);
    assert.notStrictEqual(a.panel, b.panel, "the two panels must be distinct controls");
    assert.notStrictEqual(
      a.panel.statusBarItems,
      b.panel.statusBarItems,
      "each panel owns a distinct status-bar item array"
    );

    await pollUntil(
      () => allHidden(a.panel.statusBarItems) && allVisible(b.panel.statusBarItems),
      "A hidden + B visible after B opens"
    );
    a.panel.statusBarItems.forEach((item, idx) => {
      assert.ok(item.hideCount >= 1, "A item hidden on its inactive edge");
      assert.strictEqual(
        item.showCount,
        aAfterOpen[idx].show,
        "activating B must NOT re-show A's item (per-panel independence)"
      );
    });
    for (const item of b.panel.statusBarItems) {
      assert.ok(item.showCount >= 1, "B item shown on its active edge");
      assert.strictEqual(item.hideCount, 0, "B item not hidden while it is active");
    }

    // --- Reveal A → A shows again, B hides (per-panel independent) ---------
    const aBeforeReveal = snapshot(a.panel.statusBarItems);
    const bBeforeReveal = snapshot(b.panel.statusBarItems);
    a.panel.webviewPanel.reveal();
    await pollUntil(
      () => allVisible(a.panel.statusBarItems) && allHidden(b.panel.statusBarItems),
      "A visible + B hidden after revealing A"
    );
    a.panel.statusBarItems.forEach((item, idx) => {
      assert.ok(item.showCount > aBeforeReveal[idx].show, "A item re-shown on the active edge");
      assert.strictEqual(
        item.hideCount,
        aBeforeReveal[idx].hide,
        "re-activating A must NOT hide A's own item"
      );
    });
    b.panel.statusBarItems.forEach((item, idx) => {
      assert.ok(item.hideCount > bBeforeReveal[idx].hide, "B item hidden when A is revealed");
      assert.strictEqual(
        item.showCount,
        bBeforeReveal[idx].show,
        "revealing A must NOT re-show B's item (per-panel independence)"
      );
    });

    // --- Close both panels → every item disposes exactly once -------------
    const aItems = a.panel.statusBarItems;
    const bItems = b.panel.statusBarItems;
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await pollUntil(
      () => [...aItems, ...bItems].every((i) => i.disposeCount === 1),
      "every status-bar item disposed exactly once on close"
    );
  });

  // The seed's `if (webviewPanel.active) statusBar.show()` FALSE-arm: a panel
  // constructed while it is NOT the active editor must leave its status-bar
  // items hidden — no seed `show()` — until it later becomes active. The
  // active TRUE-arm above never exercises this because every prior open takes
  // focus. Here panel A opens first and KEEPS focus; panel B opens `Beside`
  // with `preserveFocus: true`, so B resolves with `webviewPanel.active ===
  // false` and its seed must not show. `showCount === 0` is the load-bearing
  // proof of construction-time inactivity (a panel that constructed active, or
  // took a transient active edge, would carry a non-zero count even if it
  // ended hidden).
  it("a panel constructed while inactive keeps its status bar hidden until an active edge", async () => {
    const harness = await getHarness();

    // Panel A opens active and holds keyboard focus.
    const a = await openTempQuoll(harness, "a0\na1\n", "seeda", null);
    files.push(a.file);
    await pollUntil(() => allVisible(a.panel.statusBarItems), "panel A visible");

    // Panel B opens beside without stealing focus → constructs inactive.
    const b = await openTempQuoll(harness, "b0\nb1\n", "seedb", a.panel, {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: true,
    });
    files.push(b.file);
    assert.strictEqual(
      b.panel.statusBarItems.length,
      4,
      "panel B must expose four status-bar items"
    );
    assert.notStrictEqual(a.panel, b.panel, "the two panels must be distinct controls");
    assert.strictEqual(
      b.panel.webviewPanel.active,
      false,
      "panel B must resolve inactive (preserveFocus beside) — the seam under test"
    );
    // The false-arm invariant: seed never called show(), so items stay hidden.
    for (const item of b.panel.statusBarItems) {
      assert.strictEqual(item.showCount, 0, "inactive-at-open item is never seed-shown");
      assert.strictEqual(item.visible, false, "inactive-at-open item stays hidden");
    }
    // A kept focus, so its items are still visible and untouched by B's open.
    assert.ok(allVisible(a.panel.statusBarItems), "panel A stays visible while B opens inactive");

    // Activating B fires its first active edge → the items show.
    b.panel.webviewPanel.reveal();
    await pollUntil(
      () => allVisible(b.panel.statusBarItems),
      "panel B status bar visible after activation"
    );
    for (const item of b.panel.statusBarItems) {
      assert.ok(item.showCount >= 1, "B item shown on its first active edge");
    }
  });

  // Selection-count readout: a caret-report carrying a non-empty `selectedChars`
  // appends ` (N selected)` to the caret slot (statusBarItems[0], priority 102),
  // and it drops back to a bare `Ln X, Col Y` when the selection collapses.
  const PROTOCOL = PROTOCOL_VERSION;
  const caretSlotText = (panel: PanelControlsShape): string => panel.statusBarItems[0].text;

  it("appends `(N selected)` on a non-empty caret-report and drops it on a 0 report", async () => {
    const harness = await getHarness();
    const a = await openTempQuoll(harness, "hello world\nsecond line\n", "sel-live", null);
    files.push(a.file);
    await pollUntil(() => allVisible(a.panel.statusBarItems), "panel A status bar visible");

    // Non-empty selection → suffix present (active-edge non-zero path).
    a.panel.simulateInbound({
      protocol: PROTOCOL,
      type: "caret-report",
      line: 0,
      character: 5,
      selectedChars: 5,
    });
    await tick(20);
    assert.strictEqual(caretSlotText(a.panel), "Ln 1, Col 6 (5 selected)");

    // Collapse → a later 0 report drops the suffix.
    a.panel.simulateInbound({
      protocol: PROTOCOL,
      type: "caret-report",
      line: 0,
      character: 3,
      selectedChars: 0,
    });
    await tick(20);
    assert.strictEqual(caretSlotText(a.panel), "Ln 1, Col 4");
  });

  // A plain reveal (no text-editor caret since Quoll was last active) posts no
  // caret-apply, so the webview keeps its selection — and the readout keeps its
  // `(N selected)` to match. Only a real text → Quoll handoff collapses it and
  // zeroes the count.
  it("keeps the selection count when the panel is re-activated by a plain reveal", async () => {
    const harness = await getHarness();
    const a = await openTempQuoll(harness, "hello world\n", "sel-reactivate-a", null);
    files.push(a.file);
    await pollUntil(() => allVisible(a.panel.statusBarItems), "panel A status bar visible");

    a.panel.simulateInbound({
      protocol: PROTOCOL,
      type: "caret-report",
      line: 0,
      character: 5,
      selectedChars: 7,
    });
    await tick(20);
    assert.strictEqual(caretSlotText(a.panel), "Ln 1, Col 6 (7 selected)");

    // Open B beside → A goes inactive (status bar hides, count untouched).
    const b = await openTempQuoll(harness, "other doc\n", "sel-reactivate-b", a.panel);
    files.push(b.file);
    await pollUntil(() => allHidden(a.panel.statusBarItems), "panel A hidden while B active");

    // Re-activate A with no text-editor caret in between → no caret-apply, the
    // selection survives, and so does `(7 selected)`.
    const since = Date.now();
    a.panel.webviewPanel.reveal();
    await pollUntil(() => allVisible(a.panel.statusBarItems), "panel A re-visible");
    await tick(200);
    assert.strictEqual(
      caretSlotText(a.panel),
      "Ln 1, Col 6 (7 selected)",
      "a plain reveal keeps the live selection count"
    );
    assert.strictEqual(
      harness.events.filter(
        (e) =>
          e.message.type === "caret-apply" && e.uri === a.uri.toString() && e.timestamp >= since
      ).length,
      0,
      "a plain reveal posts no caret-apply"
    );
  });

  // Edit-driven count refresh: an out-of-process fs.writeFile to a clean backing
  // file drives VS Code's watcher → auto-revert → onDidChangeTextDocument → the
  // panel's `dispatchDocumentChanged`, which fires `caretWiring.refreshCount()`.
  // Pins the count slot (statusBarItems[3], priority 99) re-rendering from the
  // new content — the feature's core promise ("the count tracks edits").
  //
  // ISOLATION (why B is HIDDEN and the edit is EXTERNAL): the active-edge refresh
  // reads document.getText() LIVE on an onDidChangeViewState where the panel is
  // active and the document has a version not counted yet, so it is a redundant
  // competing writer of the count slot. Three
  // masking paths were verified to keep the revert-check GREEN with
  // refreshCount() removed: an fs.writeFile to the ACTIVE panel, a webview `edit`
  // (applyEdit reveals + activates the panel), and an fs.writeFile to a
  // beside-VISIBLE inactive panel (it still took an active viewState edge). The
  // robust isolation is a HIDDEN B — a background tab covered by A in the same
  // group. B gets NO active viewState event, yet its clean backing model still
  // auto-reverts on the external write and fires B's documentChanged. So
  // refreshCount() is the SOLE writer that can update B's slot; removing it turns
  // the revert-check red.
  const countSlotText = (panel: PanelControlsShape): string => panel.statusBarItems[3].text;

  it("refreshes the count slot text when the document changes", async () => {
    const harness = await getHarness();
    // Panel B opens first (active) so we can read its seed, then A opens over it.
    const b = await openTempQuoll(harness, "one two three\n", "count-edit-b", null);
    files.push(b.file);
    await pollUntil(() => allVisible(b.panel.statusBarItems), "panel B visible");
    // B's seed value: "one two three\n" = 3 words, 14 chars (newline counted).
    assert.strictEqual(countSlotText(b.panel), "3 words · 14 chars · 1 min read");

    // Panel A opens in the SAME column → A becomes the visible tab and B is
    // pushed to a HIDDEN background tab. B now gets no active viewState edge.
    const a = await openTempQuoll(harness, "a body\n", "count-edit-a", b.panel);
    files.push(a.file);
    await pollUntil(
      () => allHidden(b.panel.statusBarItems) && allVisible(a.panel.statusBarItems),
      "B hidden behind A"
    );
    // Premise guard: auto-revert only applies to a non-dirty model (mirrors
    // external-fs-write-propagates.test.ts). Also confirm the inactive edge did
    // not re-scan B's count off some other content.
    assert.strictEqual(
      b.panel.document.isDirty,
      false,
      "B must stay clean (a dirty model blocks auto-revert → no documentChanged)"
    );
    assert.strictEqual(countSlotText(b.panel), "3 words · 14 chars · 1 min read");

    // Out-of-process write to hidden B's file → watcher → auto-revert →
    // documentChanged → refreshCount (no active edge can fire on hidden B).
    // "one two three four five\n" = 5 words, 24 chars, 1 min.
    // Under load a single write can be lost before the watch is live, and then no
    // poll budget is long enough — writeUntilObserved repeats it.
    await writeUntilObserved(
      b.file,
      "one two three four five\n",
      pollUntil(
        () => countSlotText(b.panel) === "5 words · 24 chars · 1 min read",
        "hidden panel B's count slot re-rendered after an external edit"
      )
    );
  });
});
