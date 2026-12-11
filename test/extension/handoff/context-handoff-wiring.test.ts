import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import { createContextHandoffWiring } from "../../../src/extension/handoff/context-handoff-wiring.js";
import type { EditSettledBarrier } from "../../../src/extension/session/edit-settled-barrier.js";
// Relative import (NOT the "vscode" alias) so the symbols type-check; vite
// resolves both to the same stub module instance the wiring imports.
import { commands, TabInputCustom, TabInputText, window } from "../vscode-stub.js";

// A fake barrier that CAPTURES the (run, onDrop) pair without running it — the
// wiring's single-flight / disposed routing is observable without triggering the
// real vscode reveal choreography inside the thunk.
function makeCaptureBarrier(): {
  barrier: EditSettledBarrier;
  calls: { run: () => void; onDrop?: () => void }[];
} {
  const calls: { run: () => void; onDrop?: () => void }[] = [];
  const barrier: EditSettledBarrier = {
    run: (run, onDrop) => {
      calls.push({ run, onDrop });
    },
    settle: () => {},
  };
  return { barrier, calls };
}

// Minimal document — never read on these paths (the captured thunks are not run).
const fakeDocument = {
  uri: { scheme: "file", toString: () => "file:///doc.md" },
  isDirty: false,
} as never;

function makeWiring(barrier: EditSettledBarrier, isDisposed: () => boolean) {
  return createContextHandoffWiring({
    document: fakeDocument,
    viewType: "quoll.editMarkdown",
    editSettledBarrier: barrier,
    isDisposed,
    armRevealCaretSuppression: () => {},
  });
}

describe("createContextHandoffWiring", () => {
  it("defers a context-handoff through the barrier", () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => false);
    wiring.handleContextHandoff({ hasSelection: false, startLine: 1, endLine: 1 });
    expect(calls).toHaveLength(1);
  });

  it("defers a codex-context-handoff through the barrier with an onDrop release", () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => false);
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(1);
    // The Codex arm MUST supply an onDrop so a dropped deferred thunk releases
    // the single-flight guard (the Claude arm has none — no receipt guard).
    expect(calls[0].onDrop).toBeTypeOf("function");
  });

  it("drops both arms when disposed (no barrier.run)", () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => true);
    wiring.handleContextHandoff({ hasSelection: false, startLine: 1, endLine: 1 });
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(0);
  });

  it("single-flights Codex: a second call while the first is in flight is dropped", () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => false);
    wiring.handleCodexContextHandoff();
    wiring.handleCodexContextHandoff(); // in flight → dropped
    expect(calls).toHaveLength(1);
  });

  it("releases the Codex single-flight guard when the deferred thunk is DROPPED (onDrop)", () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => false);
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(1);
    // Simulate a failed-apply drop: the barrier fires the captured onDrop.
    calls[0].onDrop?.();
    // Guard released → a later handoff is accepted again.
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(2);
  });

  it("releases the Codex single-flight guard after the handler completes (thunk RAN)", async () => {
    const { barrier, calls } = makeCaptureBarrier();
    const wiring = makeWiring(barrier, () => false);
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(1);
    // Run the deferred thunk: the handler resolves; its
    // .finally must release the guard.
    calls[0].run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Guard released → the next ⌘J is accepted, not silently swallowed.
    wiring.handleCodexContextHandoff();
    expect(calls).toHaveLength(2);
  });
});

// The tier-0 reveal cleanup (revealForMention's returned closure) must only
// count and close tabs of THIS document: a custom tab of another viewType or a
// text tab of another uri is neither closed (phase a) nor an enforcement target
// (phase b). Driven through the real handler with an immediate barrier; the stub
// window.activeTextEditor is undefined, so delegation falls back — the cleanup
// still runs (finally), which is the path under test.
describe("createContextHandoffWiring: reveal cleanup tab identity", () => {
  const VIEW_TYPE = "quoll.editMarkdown";
  const DOC = "file:///doc.md";
  const OTHER = "file:///other.md";
  const uri = (value: string) => ({ path: value, toString: () => value });

  const immediateBarrier: EditSettledBarrier = { run: (run) => run(), settle: () => {} };
  const revealDocument = {
    uri: uri(DOC),
    isDirty: false,
    lineCount: 1,
    lineAt: () => ({ text: "" }),
  } as never;

  let closeSpy: MockInstance<typeof window.tabGroups.close>;
  let commandSpy: MockInstance<typeof commands.executeCommand>;
  const savedGroups = window.tabGroups.all;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    closeSpy = vi.spyOn(window.tabGroups, "close");
    commandSpy = vi.spyOn(commands, "executeCommand");
  });

  afterEach(() => {
    window.tabGroups.all = savedGroups;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const openWithCalls = () => commandSpy.mock.calls.filter(([id]) => id === "vscode.openWith");

  function handOff(): void {
    createContextHandoffWiring({
      document: revealDocument,
      viewType: VIEW_TYPE,
      editSettledBarrier: immediateBarrier,
      isDisposed: () => false,
      armRevealCaretSuppression: () => {},
    }).handleContextHandoff({ hasSelection: false, startLine: 1, endLine: 1 });
  }

  // Decoys that differ from this document's tabs in exactly one field.
  const otherViewTypeTab = {
    input: new TabInputCustom(uri(DOC), "other.viewType"),
    isActive: false,
  };
  const otherUriCustomTab = { input: new TabInputCustom(uri(OTHER), VIEW_TYPE), isActive: false };
  const otherUriTextTab = { input: new TabInputText(uri(OTHER)), isActive: true };
  const decoyGroup = {
    viewColumn: 1,
    isActive: true,
    tabs: [otherViewTypeTab, otherUriCustomTab, otherUriTextTab],
  };

  // The decoy group appears DURING the reveal, i.e. after the pre-reveal
  // snapshot, so a miscounted text tab would land in the close delta.
  function revealAdds(group: unknown, before: unknown[] = []): void {
    window.tabGroups.all = before;
    vi.spyOn(window, "showTextDocument").mockImplementation(async () => {
      window.tabGroups.all = [group, ...before];
      return undefined;
    });
  }

  it("neither closes nor reopens anything when only other-viewType / other-uri tabs exist", async () => {
    revealAdds(decoyGroup);
    handOff();
    await vi.runAllTimersAsync();

    expect(closeSpy).not.toHaveBeenCalled();
    expect(openWithCalls()).toHaveLength(0);
  });

  it("reopens the matching custom tab exactly once, only after the poll budget", async () => {
    // The decoy group is listed first: a counted decoy would become the
    // enforce target instead of column 2.
    revealAdds(decoyGroup, [
      {
        viewColumn: 2,
        isActive: false,
        tabs: [{ input: new TabInputCustom(uri(DOC), VIEW_TYPE), isActive: false }],
      },
    ]);
    handOff();

    await vi.advanceTimersByTimeAsync(199);
    expect(openWithCalls()).toHaveLength(0);

    await vi.runAllTimersAsync();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(openWithCalls()).toHaveLength(1);
    const [, openedUri, openedViewType, column] = openWithCalls()[0];
    expect(String(openedUri)).toBe(DOC);
    expect(openedViewType).toBe(VIEW_TYPE);
    expect(column).toBe(2);
  });
});
