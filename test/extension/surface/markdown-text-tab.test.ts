import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, TabInputCustom, TabInputText, TabInputTextDiff, window } from "vscode";
import {
  isMarkdownTextInput,
  registerMarkdownTextTabContext,
} from "../../../src/extension/surface/markdown-text-tab.js";
// Relative import for the STUB-ONLY helpers — see surface-restore-watcher.test.ts.
import { fireTabChange, fireTabGroupChange, resetStubTabListeners } from "../vscode-stub.js";

const uri = (path: string) => ({ toString: () => `file://${path}`, path, scheme: "file" }) as never;
const mdText = new TabInputText(uri("/a.md"));

const inputs: [label: string, input: unknown, expected: boolean][] = [
  ["a .md text tab", mdText, true],
  ["an upper-case .MD text tab", new TabInputText(uri("/A.MD")), true],
  ["a non-markdown text tab", new TabInputText(uri("/a.txt")), false],
  ["a markdown diff tab", new TabInputTextDiff(uri("/a.md"), uri("/a.md")), false],
  ["a Quoll tab", new TabInputCustom(uri("/a.md"), "quoll.editMarkdown"), false],
  ["no tab", undefined, false],
];

describe("isMarkdownTextInput", () => {
  it.each(inputs)("classifies %s", (_label, input, expected) => {
    expect(isMarkdownTextInput(input)).toBe(expected);
  });
});

describe("registerMarkdownTextTabContext", () => {
  const activeTabGroup = window.tabGroups.activeTabGroup as { activeTab: unknown };
  let savedActiveTab: unknown;

  const showTab = (input: unknown) => {
    activeTabGroup.activeTab = input === undefined ? undefined : { input };
  };
  const setContextCall = (value: boolean) => ["setContext", "quoll.markdownTextTabActive", value];

  beforeEach(() => {
    savedActiveTab = activeTabGroup.activeTab;
  });

  afterEach(() => {
    activeTabGroup.activeTab = savedActiveTab;
    resetStubTabListeners();
    vi.restoreAllMocks();
  });

  it.each(inputs)("publishes the key at registration for %s", (_label, input, expected) => {
    const execute = vi.spyOn(commands, "executeCommand");
    showTab(input);
    registerMarkdownTextTabContext();
    expect(execute.mock.calls).toEqual([setContextCall(expected)]);
  });

  it.each([
    ["tab", fireTabChange],
    ["tab group", fireTabGroupChange],
  ])("republishes the key on a %s change, until disposed", (_label, fire) => {
    const execute = vi.spyOn(commands, "executeCommand");
    showTab(mdText);
    const registration = registerMarkdownTextTabContext();

    showTab(new TabInputCustom(uri("/a.md"), "quoll.editMarkdown"));
    fire({});
    expect(execute).toHaveBeenLastCalledWith(...setContextCall(false));
    showTab(mdText);
    fire({});
    expect(execute).toHaveBeenLastCalledWith(...setContextCall(true));

    registration.dispose();
    execute.mockClear();
    fire({});
    expect(execute).not.toHaveBeenCalled();
  });

  it("logs a rejected setContext and still publishes on the next change", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("host detached");
    const execute = vi.spyOn(commands, "executeCommand").mockRejectedValueOnce(failure);
    showTab(mdText);
    registerMarkdownTextTabContext();
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledExactlyOnceWith("[quoll] setContext rejected", failure)
    );
    // Registration already made this same call, so count only the new one.
    execute.mockClear();
    fireTabChange({});
    expect(execute.mock.calls).toEqual([setContextCall(true)]);
  });
});
