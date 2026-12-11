import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FileType, Uri } from "vscode";
import {
  type HandleListDirectoryDeps,
  handleListDirectory,
} from "../../../src/extension/links/handle-list-directory.js";
import { resolveRealContainment } from "../../../src/extension/links/real-containment.js";
import { MAX_DIRECTORY_ENTRIES } from "../../../src/shared/protocol.js";
import { makeUnitTempDir } from "../temp-root.js";

const fileUri = (path: string) => ({ path, fsPath: path, scheme: "file" }) as Uri;

function setup(overrides: Partial<HandleListDirectoryDeps> = {}) {
  const post = vi.fn<HandleListDirectoryDeps["post"]>();
  const readDirectory = vi.fn<HandleListDirectoryDeps["readDirectory"]>(async () => [
    ["z.md", FileType.File],
    ["Archive", FileType.Directory],
    ["unknown", FileType.Unknown],
    ["a.md", FileType.File],
    ["Zoo", FileType.Directory],
  ]);
  const deps: HandleListDirectoryDeps = {
    documentUri: fileUri("/ws/notes/doc.md"),
    workspaceFolderOf: () => fileUri("/ws"),
    joinPath: (base, ...parts) => Uri.joinPath(base, ...parts),
    realContainment: async () => "inside",
    readDirectory,
    isDisposed: () => false,
    post,
    ...overrides,
  };
  return { deps, post, readDirectory };
}

it.each([
  ["", "/ws/notes"],
  ["sub/", "/ws/notes/sub"],
  ["../assets/", "/ws/assets"],
])("lists %j relative to the document, with directories first", async (dir, expected) => {
  const { deps, post, readDirectory } = setup();
  await handleListDirectory("1", dir, deps);
  expect(readDirectory).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: expected })
  );
  expect(post).toHaveBeenCalledExactlyOnceWith("1", [
    { name: "Archive", kind: "directory" },
    { name: "Zoo", kind: "directory" },
    { name: "a.md", kind: "file" },
    { name: "z.md", kind: "file" },
  ]);
});

it.each(["../../", "https:foo/", "x:foo/", "/etc/", "sub\\child/", "bad\x1f/", "bad\x7f/"])(
  "refuses %j before reading entries",
  async (dir) => {
    const { deps, post, readDirectory } = setup();
    await handleListDirectory("1", dir, deps);
    expect(readDirectory).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledExactlyOnceWith("1", []);
  }
);

it("uses the document folder as the root outside a workspace", async () => {
  const { deps, post, readDirectory } = setup({ workspaceFolderOf: () => undefined });
  await handleListDirectory("1", "../", deps);
  expect(readDirectory).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledExactlyOnceWith("1", []);
});

it("omits names refused by the click path and caps the sorted reply", async () => {
  const { deps, post, readDirectory } = setup();
  readDirectory.mockResolvedValue([
    ["http:untitled", FileType.File],
    ["bad\\name", FileType.File],
    ["bad\x1fname", FileType.File],
    ["bad\x7fname", FileType.File],
    ["  ", FileType.File],
    ["literal #.md", FileType.File],
  ]);
  await handleListDirectory("1", "", deps);
  expect(post).toHaveBeenLastCalledWith("1", [{ name: "literal #.md", kind: "file" }]);

  readDirectory.mockResolvedValue([
    ...Array.from({ length: MAX_DIRECTORY_ENTRIES }, (_, i): [string, FileType] => [
      String(MAX_DIRECTORY_ENTRIES - i).padStart(4, "0"),
      FileType.File,
    ]),
    ["last", FileType.Directory],
  ]);
  await handleListDirectory("2", "", deps);
  const entries = post.mock.calls.at(-1)?.[1];
  expect(entries).toHaveLength(MAX_DIRECTORY_ENTRIES);
  expect(entries?.[0]).toEqual({ name: "last", kind: "directory" });
  expect(entries?.at(-1)).toEqual({ name: "0999", kind: "file" });
});

it("returns null on read failure and drops a response after disposal", async () => {
  let disposed = false;
  const { deps, post, readDirectory } = setup({ isDisposed: () => disposed });
  readDirectory.mockRejectedValueOnce(new Error("permission denied"));
  await handleListDirectory("1", "", deps);
  expect(post).toHaveBeenCalledExactlyOnceWith("1", null);

  readDirectory.mockImplementationOnce(async () => {
    disposed = true;
    return [["late.md", FileType.File]];
  });
  await handleListDirectory("2", "", deps);
  expect(post).toHaveBeenCalledOnce();
});

it("does nothing when already disposed on entry", async () => {
  const realContainment = vi.fn<HandleListDirectoryDeps["realContainment"]>(async () => "inside");
  const { deps, post, readDirectory } = setup({ isDisposed: () => true, realContainment });
  await handleListDirectory("1", "", deps);
  expect(realContainment).not.toHaveBeenCalled();
  expect(readDirectory).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("does not read the directory when disposed during the containment check", async () => {
  let disposed = false;
  let settle: (verdict: "inside") => void = () => undefined;
  const realContainment = vi.fn<HandleListDirectoryDeps["realContainment"]>(
    () => new Promise((resolve) => (settle = resolve))
  );
  const { deps, post, readDirectory } = setup({ isDisposed: () => disposed, realContainment });
  const pending = handleListDirectory("1", "", deps);
  expect(realContainment).toHaveBeenCalledOnce();
  disposed = true;
  settle("inside");
  await pending;
  expect(readDirectory).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("requires an existing directory and omits escaping and dangling symlinks", async () => {
  const temp = makeUnitTempDir("list-directory");
  try {
    const root = join(temp.dir, "workspace");
    const outside = join(temp.dir, "outside");
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(join(root, "file.md"), "");
    await fs.writeFile(join(outside, "other.md"), "");
    await fs.symlink(join(root, "file.md"), join(root, "inside.md"), "file");
    await fs.symlink(join(outside, "other.md"), join(root, "outside.md"), "file");
    await fs.symlink(join(root, "absent.md"), join(root, "dangling.md"), "file");
    await fs.symlink(outside, join(root, "outside-dir"), "dir");

    const readDirectory = vi.fn<HandleListDirectoryDeps["readDirectory"]>(async (uri) => {
      const children = await fs.readdir(uri.fsPath, { withFileTypes: true });
      return Promise.all(
        children.map(async (child): Promise<[string, FileType]> => {
          const isLink = child.isSymbolicLink();
          const stat = isLink
            ? await fs.stat(join(uri.fsPath, child.name)).catch(() => null)
            : child;
          const kind = stat?.isDirectory() ? FileType.Directory : FileType.File;
          return [child.name, kind | (isLink ? FileType.SymbolicLink : 0)];
        })
      );
    });
    const { deps, post } = setup({
      documentUri: fileUri(join(root, "document.md")),
      workspaceFolderOf: () => fileUri(root),
      readDirectory,
      realContainment: resolveRealContainment,
    });
    await handleListDirectory("1", "", deps);
    expect(post).toHaveBeenLastCalledWith("1", [
      { name: "file.md", kind: "file" },
      { name: "inside.md", kind: "file" },
    ]);
    await handleListDirectory("2", "missing/", deps);
    expect(post).toHaveBeenLastCalledWith("2", []);
    await handleListDirectory("3", "outside-dir/", deps);
    expect(post).toHaveBeenLastCalledWith("3", []);
    expect(readDirectory).toHaveBeenCalledOnce();
  } finally {
    temp.dispose();
  }
});
