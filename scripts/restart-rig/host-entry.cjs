// Entry point of the scratch copy of Quoll that the restart rig installs. Runs the
// real bundle with a `vscode` module that logs every `vscode.openWith`, so that the
// rig can tell a tab that VS Code restored from one that Quoll reopened, and that lets
// the next `vscode.openWith`, or the next opening of an untitled document, fail or hang
// when the rig asks for it.
const { appendFileSync, existsSync, readFileSync, rmSync } = require("node:fs");
const Module = require("node:module");
const { join } = require("node:path");
const vscode = require("vscode");

const control = (name) => join(process.env.QUOLL_RIG_DIR, name);

/** `<view type> fails`: the next opening in that editor is refused. `<view type> holds`:
 *  the tab opens, but the caller learns of it only once the rig removes the file. */
async function executeCommand(command, ...args) {
  if (command !== "vscode.openWith") {
    return vscode.commands.executeCommand(command, ...args);
  }
  const [uri, viewType] = args;
  appendFileSync(control("open-with.log"), `${uri.path.split("/").pop()} ${viewType}\n`);
  const next = control("next-open-with");
  const fate = existsSync(next) ? readFileSync(next, "utf8") : "";
  if (fate === `${viewType} fails`) {
    rmSync(next);
    throw new Error("refused by the restart rig");
  }
  const result = await vscode.commands.executeCommand(command, ...args);
  if (fate === `${viewType} holds`) {
    appendFileSync(control("held.log"), `${viewType}\n`);
    while (existsSync(next)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return result;
}

// Before the document exists: VS Code opens a tab for an unsaved one by itself.
const nextUntitled = control("next-untitled");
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
  const quoll = require("./dist/extension.cjs");
  // The next host can be up before the rig has typed into the page of the dead one.
  const activate = async (context) => {
    while (existsSync(control("hold-host"))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return quoll.activate(context);
  };
  module.exports = { ...quoll, activate };
} finally {
  Module._load = load;
}
