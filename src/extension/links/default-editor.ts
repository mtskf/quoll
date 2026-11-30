import { commands, type FileStat, FileType, type Uri, workspace } from "vscode";

/** Check the File bit so a contained symlink to a regular file is eligible. */
export async function isRegularFile(
  uri: Uri,
  stat: (uri: Uri) => Thenable<FileStat> = (target) => workspace.fs.stat(target)
): Promise<boolean> {
  try {
    return ((await stat(uri)).type & FileType.File) !== 0;
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "FileNotFound")) {
      console.warn("[quoll] open-link file check failed", err);
    }
    return false;
  }
}

/** Open through VS Code's default editor association for the URI. */
export function openInDefaultEditor(
  uri: Uri,
  exec: (command: string, ...rest: unknown[]) => Thenable<unknown> = commands.executeCommand
): Thenable<unknown> {
  return exec("vscode.open", uri);
}
