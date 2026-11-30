import { FileType, type Uri } from "vscode";
import { isAllowedUrl } from "../../markdown/url-allowlist.js";
import {
  type DirectoryEntry,
  MAX_DIRECTORY_ENTRIES,
  MAX_HREF_LENGTH,
} from "../../shared/protocol.js";
import type { RealContainment } from "./real-containment.js";
import { isWithinDir } from "./within-dir.js";

export type HandleListDirectoryDeps = {
  documentUri: Uri;
  joinPath: (base: Uri, ...segments: string[]) => Uri;
  workspaceFolderOf: (uri: Uri) => Uri | undefined;
  realContainment: (targetPath: string, rootPath: string) => Promise<RealContainment>;
  readDirectory: (uri: Uri) => Thenable<[string, FileType][]>;
  isDisposed: () => boolean;
  post: (requestId: string, entries: DirectoryEntry[] | null) => void;
};

function isRelativePath(path: string): boolean {
  // The allowlist rejects C0/DEL even before trimming.
  return (
    isAllowedUrl(path) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(path.trimStart()) &&
    !path.startsWith("/") &&
    !path.includes("\\")
  );
}

async function listDirectory(
  dir: string,
  deps: HandleListDirectoryDeps
): Promise<DirectoryEntry[]> {
  if (dir !== "" && !isRelativePath(dir)) {
    return [];
  }
  const docDir = deps.joinPath(deps.documentUri, "..");
  const root = deps.workspaceFolderOf(deps.documentUri) ?? docDir;
  const target = deps.joinPath(docDir, dir);
  if (
    !isWithinDir(target, root) ||
    (target.scheme === "file" &&
      (await deps.realContainment(target.fsPath, root.fsPath)) !== "inside")
  ) {
    return [];
  }
  if (deps.isDisposed()) {
    return [];
  }

  const children = await deps.readDirectory(target);
  const prefix = dir === "" || dir.endsWith("/") ? dir : `${dir}/`;
  const entries: DirectoryEntry[] = [];
  const sorted = [...children].sort(
    ([a, aType], [b, bType]) =>
      (bType & FileType.Directory) - (aType & FileType.Directory) || a.localeCompare(b)
  );
  for (const [name, type] of sorted) {
    const kind = type & FileType.Directory ? "directory" : type & FileType.File ? "file" : null;
    const path = prefix + name + (kind === "directory" ? "/" : "");
    if (
      kind === null ||
      name === "" ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      path.length > MAX_HREF_LENGTH ||
      !isRelativePath(path)
    ) {
      continue;
    }
    // Non-file providers offer no real-path verification through the local filesystem.
    if (
      type & FileType.SymbolicLink &&
      (target.scheme !== "file" ||
        (await deps.realContainment(deps.joinPath(target, name).fsPath, root.fsPath)) !== "inside")
    ) {
      continue;
    }
    entries.push({ name, kind });
    if (entries.length === MAX_DIRECTORY_ENTRIES) {
      break;
    }
  }
  return entries;
}

export async function handleListDirectory(
  requestId: string,
  dir: string,
  deps: HandleListDirectoryDeps
): Promise<void> {
  if (deps.isDisposed()) {
    return;
  }
  let entries: DirectoryEntry[] | null;
  try {
    entries = await listDirectory(dir, deps);
  } catch {
    entries = null;
  }
  if (!deps.isDisposed()) {
    deps.post(requestId, entries);
  }
}
