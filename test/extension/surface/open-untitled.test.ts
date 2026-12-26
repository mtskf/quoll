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
    Object.assign(workspace, {
      openTextDocument: vi.fn(async () => ({ uri })),
      textDocuments: [],
    });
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

  describe("a text that an unsaved untitled document already holds", () => {
    const known = (over: object = {}) => ({
      uri,
      isUntitled: true,
      isDirty: true,
      getText: () => "a\r\nb",
      ...over,
    });
    const open = (...documents: object[]) => Object.assign(workspace, { textDocuments: documents });

    it("opens nothing when that document has a tab", async () => {
      open(known());
      showTab();
      await openUntitled("a\nb");
      expect(workspace.openTextDocument).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    });

    it("shows that document when it has no tab", async () => {
      open(known());
      command.mockImplementation(async () => showTab());
      await openUntitled("a\nb");
      expect(workspace.openTextDocument).not.toHaveBeenCalled();
      expect(command).toHaveBeenCalledWith("vscode.open", uri, expect.anything());
    });

    it.each([
      ["another text", { getText: () => "a\nb " }],
      ["a file", { isUntitled: false }],
      ["a document that was just discarded", { isDirty: false }],
    ])("does not count %s", async (_what, over) => {
      open(known(over));
      showTab();
      await openUntitled("a\nb");
      expect(workspace.openTextDocument).toHaveBeenCalledTimes(1);
    });
  });

  describe("while a text is being opened", () => {
    // Each creation waits until the test ends it.
    type Creation = { content: string; created: () => void; refused: () => void };
    let creations: Creation[];
    beforeEach(() => {
      creations = [];
      const create = ({ content }: { content: string }) =>
        new Promise<object>((resolve, reject) => {
          creations.push({
            content,
            created: () => {
              showTab();
              resolve({ uri });
            },
            refused: () => reject(new Error("refused")),
          });
        });
      Object.assign(workspace, { openTextDocument: create });
    });
    const contents = () => creations.map(({ content }) => content);

    it("opens another text, even when the first never ends", async () => {
      const stuck = openUntitled("a");
      const other = openUntitled("b");
      await vi.advanceTimersByTimeAsync(0);
      expect(contents()).toEqual(["a", "b"]);
      creations[1]?.created();
      await other;
      creations[0]?.created();
      await stuck;
    });

    it("makes one document for the same text, whatever its line endings", async () => {
      const both = Promise.all([openUntitled("a\r\nb"), openUntitled("a\nb")]);
      await vi.advanceTimersByTimeAsync(0);
      expect(contents()).toEqual(["a\r\nb"]);
      creations[0]?.created();
      await both;
      expect(contents()).toHaveLength(1);
    });

    it("fails for every caller of the same text, and can be tried again", async () => {
      const failed = Promise.all(
        [openUntitled("a"), openUntitled("a")].map((opened) =>
          expect(opened).rejects.toThrow("refused")
        )
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(contents()).toEqual(["a"]);
      creations[0]?.refused();
      await failed;
      const again = openUntitled("a");
      await vi.advanceTimersByTimeAsync(0);
      expect(contents()).toEqual(["a", "a"]);
      creations[1]?.created();
      await again;
    });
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
