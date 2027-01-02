import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, workspace } from "vscode";

import {
  buildActiveGatedRevert,
  createDiskConflictWiring,
  shouldWatchDiskConflicts,
} from "../../../src/extension/conflict/disk-conflict-wiring.js";

describe("shouldWatchDiskConflicts", () => {
  it("watches file-scheme documents (a real backing disk to diverge from)", () => {
    expect(shouldWatchDiskConflicts("file")).toBe(true);
  });

  it("does not watch non-file schemes (no backing disk / createFileSystemWatcher needs a path)", () => {
    for (const scheme of ["untitled", "git", "vscode-userdata", "vscode-vfs", "http", "https"]) {
      expect(shouldWatchDiskConflicts(scheme)).toBe(false);
    }
  });
});

describe("createDiskConflictWiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns an inert no-op wiring for a non-file document without creating a watcher", () => {
    // A non-file doc must short-circuit BEFORE any workspace.createFileSystemWatcher
    // call. dispose() must also be a safe no-op.
    const watcherSpy = vi.spyOn(workspace, "createFileSystemWatcher");
    const wiring = createDiskConflictWiring({
      documentUri: { scheme: "untitled", toString: () => "untitled:Untitled-1" } as never,
      isDisposed: () => false,
      isDirty: () => false,
      readBufferText: () => "",
      promptOverride: () => null,
      isPanelActive: () => false,
      revealPanel: () => {},
      subscribePanelViewStateChange: () => () => {},
      showError: () => {},
    });
    expect(() => wiring.dispose()).not.toThrow();
    expect(watcherSpy).not.toHaveBeenCalled();
  });

  // Drives the real wiring over a file-scheme doc. Our own save records the
  // saved bytes as the baseline; the user then types (dirty); a save event for
  // `savedUri` arrives; finally our own save's late fs signal fires with disk
  // still holding the baseline. Returns whether that check prompted.
  async function promptsAfterSaveOf(savedUri: string): Promise<boolean> {
    vi.useFakeTimers();
    const docUri = "file:///dir/doc.md";
    let onFsChange: (uri: { toString(): string }) => void = () => undefined;
    let onSave: (doc: { uri: { toString(): string } }) => void = () => undefined;
    vi.spyOn(workspace, "createFileSystemWatcher").mockReturnValue({
      onDidChange: (listener: typeof onFsChange) => {
        onFsChange = listener;
        return { dispose: () => undefined };
      },
      onDidCreate: () => ({ dispose: () => undefined }),
      dispose: () => undefined,
    } as never);
    vi.spyOn(workspace, "onDidSaveTextDocument").mockImplementation((listener) => {
      onSave = listener as typeof onSave;
      return { dispose: () => undefined };
    });
    vi.spyOn(workspace.fs, "readFile").mockResolvedValue(new TextEncoder().encode("SAVED"));
    const prompt = vi.fn(async () => undefined);
    let dirty = false;
    let buffer = "SAVED";
    const wiring = createDiskConflictWiring({
      documentUri: { scheme: "file", path: "/dir/doc.md", toString: () => docUri } as never,
      isDisposed: () => false,
      isDirty: () => dirty,
      readBufferText: () => buffer,
      promptOverride: () => prompt,
      isPanelActive: () => true,
      revealPanel: () => {},
      subscribePanelViewStateChange: () => () => {},
      showError: () => {},
    });

    onSave({ uri: { toString: () => docUri } }); // our save: baseline = "SAVED"
    dirty = true;
    buffer = "SAVED + typing";
    onSave({ uri: { toString: () => savedUri } });
    onFsChange({ toString: () => docUri }); // our save's late fs signal
    await vi.advanceTimersByTimeAsync(1000);
    wiring.dispose();
    return prompt.mock.calls.length > 0;
  }

  it("ignores a save of ANOTHER file: the dirty doc keeps its save baseline (no false prompt)", async () => {
    expect(await promptsAfterSaveOf("file:///dir/other.md")).toBe(false);
  });

  it("control: a dirty save of THIS doc drops the baseline, so the same signal prompts", async () => {
    // Proves the harness can reach the prompt — the test above is not vacuous.
    expect(await promptsAfterSaveOf("file:///dir/doc.md")).toBe(true);
  });
});

type Prompt = (message: string, ...actions: string[]) => Promise<string | undefined>;

/** Another program changes the file of a dirty document, and the prompt is answered.
 *  The modules are arguments because the Japanese test needs its own instances. */
async function changeOnDisk(
  { workspace: ws, commands: cmds }: Pick<typeof import("vscode"), "workspace" | "commands">,
  createWiring: typeof createDiskConflictWiring,
  { prompt, revert }: { prompt: Prompt; revert: () => Promise<unknown> }
) {
  vi.useFakeTimers();
  let onFsChange: (uri: { toString(): string }) => void = () => undefined;
  vi.spyOn(ws, "createFileSystemWatcher").mockReturnValue({
    onDidChange: (listener: typeof onFsChange) => {
      onFsChange = listener;
      return { dispose: () => undefined };
    },
    onDidCreate: () => ({ dispose: () => undefined }),
    dispose: () => undefined,
  } as never);
  vi.spyOn(ws.fs, "readFile").mockResolvedValue(new TextEncoder().encode("disk"));
  const executeCommand = vi.spyOn(cmds, "executeCommand").mockImplementation(revert);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const showError = vi.fn();
  const uri = { scheme: "file", path: "/dir/doc.md", toString: () => "file:///dir/doc.md" };
  const wiring = createWiring({
    documentUri: uri as never,
    isDisposed: () => false,
    isDirty: () => true,
    readBufferText: () => "typed",
    promptOverride: () => prompt,
    isPanelActive: () => true,
    revealPanel: () => {},
    subscribePanelViewStateChange: () => () => {},
    showError,
  });
  onFsChange(uri);
  await vi.advanceTimersByTimeAsync(1000);
  wiring.dispose();
  return { executeCommand, showError };
}

describe("a reload that the user asked for and that did not happen", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [
      "leaves the document dirty",
      () => Promise.resolve(),
      "Quoll: could not reload the file from disk — use File: Revert File to reload it manually.",
    ],
    [
      "fails",
      () => Promise.reject(new Error("revert boom")),
      "Quoll: could not reload the file from disk: revert boom",
    ],
  ])("is reported when the revert %s", async (_label, revert, message) => {
    const { showError } = await changeOnDisk({ workspace, commands }, createDiskConflictWiring, {
      prompt: async (_message, reload) => reload,
      revert,
    });
    expect(showError).toHaveBeenCalledExactlyOnceWith(message);
  });
});

// The button decides whether typed text is thrown away, so a label on the wrong
// button is data loss. Uses the shipped bundle.
describe("the buttons with a Japanese display language", () => {
  const RELOAD = "ディスクから再読み込み";
  const KEEP = "自分の編集を保持";

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([
    [RELOAD, [["workbench.action.files.revert"]]],
    [KEEP, []],
  ])("%s runs %j", async (pressed, commandsRun) => {
    // The labels are translated when the module loads, so the bundle goes in first.
    vi.resetModules();
    const { l10n } = await import("../vscode-stub.js");
    l10n.bundle = JSON.parse(
      readFileSync(new URL("../../../l10n/bundle.l10n.ja.json", import.meta.url), "utf8")
    );
    const wiring = await import("../../../src/extension/conflict/disk-conflict-wiring.js");
    const prompt = vi.fn<Prompt>(async () => pressed);
    const { executeCommand } = await changeOnDisk(
      await import("vscode"),
      wiring.createDiskConflictWiring,
      { prompt, revert: () => Promise.resolve() }
    );
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.any(String), RELOAD, KEEP);
    expect(executeCommand.mock.calls).toEqual(commandsRun);
  });
});

describe("buildActiveGatedRevert", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Build the gated-revert closure over stub deps. `confirmTimeoutMs: 10` keeps
  // fake-timer advances small; individual tests override the deps they exercise.
  function make(overrides: Partial<Parameters<typeof buildActiveGatedRevert>[0]> = {}) {
    let active = false;
    let viewStateCb: () => void = () => undefined;
    const unsubscribe = vi.fn();
    const deps = {
      isDisposed: () => false,
      isActive: () => active,
      reveal: vi.fn(),
      subscribeViewStateChange: (cb: () => void) => {
        viewStateCb = cb;
        return unsubscribe;
      },
      revert: vi.fn(async () => undefined),
      confirmTimeoutMs: 10,
      ...overrides,
    };
    return {
      run: buildActiveGatedRevert(deps),
      deps,
      unsubscribe,
      setActive: (v: boolean) => {
        active = v;
      },
      fireViewState: () => viewStateCb(),
    };
  }

  it("reverts immediately when already active (sync fast-path, no reveal)", async () => {
    const w = make({ isActive: () => true });
    await w.run();
    expect(w.deps.revert).toHaveBeenCalledTimes(1);
    expect(w.deps.reveal).not.toHaveBeenCalled();
  });

  it("reveals, then reverts once the panel becomes active", async () => {
    const w = make();
    const p = w.run();
    expect(w.deps.reveal).toHaveBeenCalledTimes(1);
    w.setActive(true);
    w.fireViewState();
    await p;
    expect(w.deps.revert).toHaveBeenCalledTimes(1);
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does NOT revert when the panel never becomes active (timeout → skip: no unrelated-editor revert)", async () => {
    // The core contract: an argument-less workbench.action.files.revert hits the
    // ACTIVE editor. If our panel is not active, firing it could discard an
    // unrelated dirty file — so a timeout without active must skip the revert.
    const w = make();
    const p = w.run();
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(w.deps.revert).not.toHaveBeenCalled();
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does NOT revert or reveal when already disposed", async () => {
    const w = make({ isDisposed: () => true });
    await w.run();
    expect(w.deps.revert).not.toHaveBeenCalled();
    expect(w.deps.reveal).not.toHaveBeenCalled();
  });

  it("resolves without throwing when disposed WHILE awaiting confirmation (dispose-race guard)", async () => {
    // The panel adapter's isActive() touches webviewPanel, which THROWS after
    // dispose. A view-state event arriving post-dispose must re-check isDisposed
    // and finish(false) WITHOUT reading isActive — else the read throws inside the
    // callback, the confirm Promise never settles, and the whole reload hangs.
    let disposed = false;
    const isActive = vi.fn(() => {
      if (disposed) {
        throw new Error("panel disposed");
      }
      return false;
    });
    const w = make({ isDisposed: () => disposed, isActive });
    const p = w.run();
    disposed = true;
    expect(() => w.fireViewState()).not.toThrow();
    await p;
    expect(w.deps.revert).not.toHaveBeenCalled();
  });

  it("resolves without throwing when disposed while waiting for the TIMEOUT (timer-path dispose-race guard)", async () => {
    // Pins the timer-callback dispose guard specifically: without a view-state
    // event, only the setTimeout path fires. If its `isDisposed() ? false :
    // isActive()` ternary were simplified to `isActive()`, the disposed stub's
    // throw would fire INSIDE the timer callback → the Promise never settles →
    // hang. This test drives the timer path (no fireViewState) so that guard is
    // falsifiable independently of the view-state path above.
    let disposed = false;
    const isActive = vi.fn(() => {
      if (disposed) {
        throw new Error("panel disposed");
      }
      return false;
    });
    const w = make({ isDisposed: () => disposed, isActive });
    const p = w.run();
    disposed = true;
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBeUndefined();
    expect(w.deps.revert).not.toHaveBeenCalled();
  });

  it("propagates a revert rejection so the watcher surfaces its error toast", async () => {
    const w = make({
      isActive: () => true,
      revert: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await expect(w.run()).rejects.toThrow("boom");
  });

  it("tears down the subscription even if the view-state fires synchronously on subscribe", async () => {
    // Correct-by-construction guard: a subscribe that resolves the confirm
    // synchronously must still unsubscribe (else the real subscription leaks
    // until panel dispose). Not active on entry (so we pass the sync fast-path
    // and reach subscribe), then the reveal flips active and subscribe fires
    // onChange inline.
    let active = false;
    const unsubscribe = vi.fn();
    const revert = vi.fn(async () => undefined);
    const run = buildActiveGatedRevert({
      isDisposed: () => false,
      isActive: () => active,
      reveal: () => {
        active = true;
      },
      subscribeViewStateChange: (cb) => {
        cb(); // synchronous fire, mid-subscribe
        return unsubscribe;
      },
      revert,
      confirmTimeoutMs: 10,
    });
    await run();
    expect(revert).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
