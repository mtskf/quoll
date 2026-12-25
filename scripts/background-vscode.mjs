#!/usr/bin/env node
// scripts/background-vscode.mjs
//
// Stand-in for the VS Code binary on macOS that never takes keyboard focus and
// shows nothing on screen. Spawn it wherever you would spawn the real one:
//
//   QUOLL_BACKGROUND_VSCODE_BIN=<…/Contents/MacOS/Code> scripts/background-vscode.mjs <args>
//
// Arguments, environment, stdin, stdout, stderr, SIGINT/SIGTERM/SIGHUP and the exit
// code or signal pass straight through. The app's own pid is printed to stderr as
// "[background-vscode] app pid <n>".
//
// Why a wrapper: macOS and VS Code offer no switch for this, and a modified copy
// of the app fails its signature check ("is damaged"). So the real binary starts
// paused before its first line (--inspect-brk), `prelude` below runs inside its
// main process, and only then does it continue. If the prelude cannot run, the app
// is killed while still paused, so a window can never appear by accident.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const BIN_ENV = "QUOLL_BACKGROUND_VSCODE_BIN";
const PRELUDE_TIMEOUT_MS = 20_000;

// macOS counts a window behind other windows as hidden, and Chromium then stops its
// animation frames and slows its timers and process. A background run is always
// behind the user's windows, so tests would wait on frames that never come.
const KEEP_RENDERING = [
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

/** Runs inside the app's main process, sent there as source text: it can use
 *  nothing from this file. `require` is the inspector's. */
function prelude(require) {
  const { app, BrowserWindow } = require("electron");

  // VS Code 1.94 (Node 20) calls module.register(), which waits for a worker thread
  // that --inspect-brk also pauses: a deadlock. All the hook does in the main
  // process is map "fs" to "original-fs", so go without it.
  if (Number(process.versions.node.split(".")[0]) < 22) {
    const nodeModule = require("node:module");
    nodeModule.register = () => {};
    nodeModule.syncBuiltinESMExports();
  }

  // "prohibited" is the policy of an app that may not be activated: this is what
  // keeps focus where it is. Electron and AppKit set up the app's own policy while it
  // launches, so repeat ours at each stage rather than trust the order.
  const stayInBackground = () => app.setActivationPolicy("prohibited");
  stayInBackground();
  app.on("will-finish-launching", stayInBackground);
  app.on("ready", stayInBackground);
  // These two activate the app on request; dock.show() also resets the policy.
  app.focus = () => {};
  if (app.dock) {
    app.dock.show = async () => {};
  }

  // Windows must really be shown, or the page counts as hidden and stops rendering;
  // showInactive() does that without making the window key.
  const window = BrowserWindow.prototype;
  const { showInactive } = window;
  for (const method of ["show", "maximize", "restore", "setFullScreen"]) {
    window[method] = function () {
      showInactive.call(this);
    };
  }
  window.focus = () => {};
  app.on("browser-window-created", (_event, created) => {
    stayInBackground();
    // Shown, but not to the user: invisible, and clicks fall through to what is below.
    created.setOpacity(0);
    created.setIgnoreMouseEvents(true);
    // Page content can ask for focus without going through BrowserWindow.focus().
    created.setFocusable(false);
  });
}

/** Run `prelude` in the paused process behind this inspector URL, then resume it. */
async function injectPrelude(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const paused = new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === "Debugger.paused") {
        resolve();
      }
      pending.get(message.id)?.(message);
    };
  });
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("the inspector refused the connection"));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = pending.size + 1;
      pending.set(id, ({ error, result }) =>
        error ? reject(new Error(`${method}: ${error.message}`)) : resolve(result)
      );
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send("Debugger.enable");
  await send("Runtime.runIfWaitingForDebugger");
  await paused;
  const { exceptionDetails } = await send("Runtime.evaluate", {
    expression: `(${prelude})(require)`,
    includeCommandLineAPI: true, // provides `require`
  });
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  }
  preludeRan = true; // before resuming: a short-lived app can exit before the reply
  await send("Debugger.disable"); // resumes
  socket.close();
}

// Read before anything is started. An orphan belongs to launchd, pid 1, and that never
// changes, so the check further down would not notice a launcher that died before now.
const launcher = process.ppid;
if (launcher === 1) {
  console.error("[background-vscode] the process that launched it is gone; not starting the app");
  process.exit(1);
}

const { [BIN_ENV]: bin, ...env } = process.env;
if (!bin) {
  console.error(`[background-vscode] ${BIN_ENV} must name the VS Code binary to run`);
  process.exit(2);
}
// Inherited from any shell inside VS Code; it would start the binary as plain Node.
delete env.ELECTRON_RUN_AS_NODE;

// Nobody could see or close an app that outlived this script, paused or running, and
// SIGKILL leaves no chance to clean up here. So a guardian reads the app's pid from a
// pipe, then blocks until the pipe closes and kills the app. It gets its own process
// group so that Ctrl+C misses it.
const guardian = spawn("/bin/sh", ["-c", 'read -r pid && { read -r _; kill -9 "$pid"; }'], {
  stdio: ["pipe", "ignore", "ignore"],
  detached: true,
});

// The app writes its own pid to that pipe (fd 3): a shell does it, then becomes the app
// under the same pid. If this script wrote it, dying just before would strand the app.
// The shell closes its end first, which leaves this script as the only holder.
const REGISTER_THEN_RUN = 'echo $$ >&3; exec 3>&-; exec "$0" "$@"';

let preludeRan = false;
const app = spawn(
  "/bin/sh",
  [
    "-c",
    REGISTER_THEN_RUN,
    bin,
    "--inspect-brk=127.0.0.1:0",
    ...KEEP_RENDERING,
    ...process.argv.slice(2),
  ],
  // stderr is piped because the inspector announces its URL there.
  { env, stdio: ["inherit", "inherit", "pipe", guardian.stdin] }
);
if (app.pid) {
  console.error(`[background-vscode] app pid ${app.pid}`);
}
const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of signals) {
  process.on(signal, () => app.kill(signal));
}
// Covers an ordinary exit or crash of this script. Does nothing once the app has exited.
process.on("exit", () => app.kill("SIGKILL"));
// The same goes for an app whose launcher died: nobody is waiting for it any more.
setInterval(() => {
  if (process.ppid !== launcher) {
    process.exit(1);
  }
}, 1000).unref();

let failed = false;
const fail = (reason) => {
  failed = true;
  app.kill("SIGKILL");
  console.error(`[background-vscode] ${reason}; the app was killed`);
};
const timeout = setTimeout(() => fail("the prelude did not run in time"), PRELUDE_TIMEOUT_MS);

let head = "";
const findInspector = (chunk) => {
  head += chunk;
  // Up to the newline: a chunk can end in the middle of the URL.
  const url = /Debugger listening on (ws:\/\/\S+)\n/.exec(head)?.[1];
  if (url) {
    app.stderr.off("data", findInspector);
    injectPrelude(url).then(
      () => clearTimeout(timeout),
      (error) => fail(error.message)
    );
  }
};
app.stderr.on("data", findInspector);
app.stderr.pipe(process.stderr);

const [code, signal] = await once(app, "exit");
// First of all: from here on the pid may belong to another process.
guardian.kill("SIGKILL");
clearTimeout(timeout);
// The last lines may still be in the pipe. Helper processes can hold it open after
// the app is gone, so do not wait for its end forever.
await Promise.race([once(app.stderr, "end"), sleep(500)]);
if (signal && !failed) {
  // End the same way, so the caller sees the signal and not a made-up code.
  for (const name of signals) {
    process.removeAllListeners(name);
  }
  process.kill(process.pid, signal);
}
if (code === 0 && !preludeRan) {
  console.error("[background-vscode] the app exited before the prelude ran");
  process.exit(1);
}
process.exit(code ?? 1);
