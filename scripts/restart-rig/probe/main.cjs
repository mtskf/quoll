// Companion extension of the restart rig. Reports the pid of the extension host it
// runs in, so that the rig can stop exactly that process, and renames files.
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { commands, Uri, WorkspaceEdit, workspace } = require("vscode");

/** As the Explorer does it, so that VS Code moves the open tabs along. */
async function rename(...steps) {
  for (const [from, to] of steps) {
    const { uri } = workspace.workspaceFolders[0];
    const edit = new WorkspaceEdit();
    edit.renameFile(Uri.joinPath(uri, from), Uri.joinPath(uri, to));
    await workspace.applyEdit(edit);
  }
}

exports.activate = () => {
  appendFileSync(join(process.env.QUOLL_RIG_DIR, "hosts.log"), `${process.pid}\n`);
  commands.registerCommand("restartRig.rename", () => rename(["a.md", "e.md"]));
  commands.registerCommand("restartRig.swap", () =>
    rename(["a.md", "tmp.md"], ["b.md", "a.md"], ["tmp.md", "b.md"])
  );
};
