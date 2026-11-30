import { describe, expect, it, vi } from "vitest";
import { FileType, type Uri } from "vscode";
import { isRegularFile, openInDefaultEditor } from "../../../src/extension/links/default-editor.js";

const target = { path: "/ws/notes/foo.ts" } as Uri;

describe("isRegularFile", () => {
  it.each([
    [FileType.File, true],
    [FileType.File | FileType.SymbolicLink, true],
    [FileType.Directory, false],
    [FileType.Unknown, false],
    [FileType.Directory | FileType.SymbolicLink, false],
  ])("checks the File bit in type %i", async (type, expected) => {
    const stat = vi.fn(async () => ({ type, ctime: 0, mtime: 0, size: 0 }));
    expect(await isRegularFile(target, stat)).toBe(expected);
    expect(stat).toHaveBeenCalledExactlyOnceWith(target);
  });

  it.each([
    ["FileNotFound", false],
    ["EACCES", true],
  ])("returns false when stat throws %s", async (code, warns) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stat = vi.fn().mockRejectedValue(Object.assign(new Error("stat failed"), { code }));
      expect(await isRegularFile(target, stat)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
    } finally {
      warn.mockRestore();
    }
  });
});

it("opens the URI with vscode.open", async () => {
  const exec = vi.fn(async () => undefined);
  await openInDefaultEditor(target, exec);
  expect(exec).toHaveBeenCalledExactlyOnceWith("vscode.open", target);
});
