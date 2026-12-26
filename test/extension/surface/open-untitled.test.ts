import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, window, workspace } from "vscode";
import { openUntitled } from "../../../src/extension/surface/open-untitled.js";
import { fireTabChange, resetStubTabListeners, TabInputText } from "../vscode-stub.js";

const uri = { toString: () => "untitled:Untitled-1" };
const groups = window.tabGroups as unknown as { all: unknown[] };
const showTab = () => {
  groups.all = [{ tabs: [{ input: new TabInputText(uri as never) }] }];
};

describe("openUntitled", () => {
  let command: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(workspace, { openTextDocument: vi.fn(async () => ({ uri })) });
    command = vi.spyOn(commands, "executeCommand").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    groups.all = [];
    resetStubTabListeners();
  });

  it("opens the text behind whatever is in front and ends when its tab is there", async () => {
    let done = false;
    const opened = openUntitled("a\n").then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(workspace.openTextDocument).toHaveBeenCalledWith({
      language: "markdown",
      content: "a\n",
    });
    expect(command).toHaveBeenCalledWith("vscode.open", uri, {
      background: true,
      preserveFocus: true,
      preview: false,
    });
    expect(done).toBe(false);
    showTab();
    fireTabChange({});
    await opened;
    expect(done).toBe(true);
  });

  it("does not wait when the tab came before the command ended", async () => {
    showTab();
    await openUntitled("a");
  });

  it("fails when no tab shows within two seconds", async () => {
    const failed = expect(openUntitled("a")).rejects.toThrow("no tab");
    await vi.advanceTimersByTimeAsync(2000);
    await failed;
  });

  it("fails when VS Code refuses the command", async () => {
    command.mockRejectedValue(new Error("refused"));
    await expect(openUntitled("a")).rejects.toThrow("refused");
  });
});
