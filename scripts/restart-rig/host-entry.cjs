// Entry point of the scratch copy of Quoll that the restart rig installs. Runs the
// real bundle with a `vscode` module that logs every `vscode.openWith`, so that the
// rig can tell a tab that VS Code restored from one that Quoll reopened.
const { appendFileSync } = require("node:fs");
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

const patched = Object.create(vscode, {
  commands: { value: Object.create(vscode.commands, { executeCommand: { value: executeCommand } }) },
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
