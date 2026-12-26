// Entry point of the scratch copy of Quoll that the restart rig installs. Runs the
// real bundle with a `vscode` module that logs every `vscode.openWith`, so that the
// rig can tell a tab that VS Code restored from one that Quoll reopened, and that lets
// the next opening of an untitled document fail or hang when the rig asks for it.
const { appendFileSync, existsSync, readFileSync, rmSync } = require("node:fs");
const Module = require("node:module");
const { join } = require("node:path");
const vscode = require("vscode");

function executeCommand(command, ...args) {
  if (command === "vscode.openWith") {
    const [uri, viewType] = args;
    const line = `${uri.path.split("/").pop()} ${viewType}\n`;
    appendFileSync(join(process.env.QUOLL_RIG_DIR, "open-with.log"), line);
  }
  return vscode.commands.executeCommand(command, ...args);
}

// Before the document exists: VS Code opens a tab for an unsaved one by itself.
const nextUntitled = join(process.env.QUOLL_RIG_DIR, "next-untitled");
function openTextDocument(...args) {
  if (args[0]?.content === undefined || !existsSync(nextUntitled)) {
    return vscode.workspace.openTextDocument(...args);
  }
  const fate = readFileSync(nextUntitled, "utf8");
  rmSync(nextUntitled);
  return fate === "hangs"
    ? new Promise(() => {})
    : Promise.reject(new Error("refused by the restart rig"));
}

const patched = Object.create(vscode, {
  commands: { value: Object.create(vscode.commands, { executeCommand: { value: executeCommand } }) },
  workspace: {
    value: Object.create(vscode.workspace, { openTextDocument: { value: openTextDocument } }),
  },
});
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? patched : load.call(this, request, ...rest);
};
try {
  module.exports = require("./dist/extension.cjs");
} finally {
  Module._load = load;
}
