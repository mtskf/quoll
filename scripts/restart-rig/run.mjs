// Restart rig: drives Quoll in a real VS Code, while the extension host dies or while a
// user edits, saves and reopens files.
// Usage, scenarios and exit codes: README.md in this folder.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { editScenarios } from "./edit-scenarios.mjs";
import { scenarios as restartScenarios } from "./scenarios.mjs";

const SUITES = { restart: restartScenarios, edit: editScenarios };

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const launcher = resolve(root, "scripts/background-vscode.mjs");

const SETTINGS = {
  // Else a busy machine gets a message of VS Code's own.
  "application.shellEnvironmentResolutionTimeout": 120,
  "chat.disableAIFeatures": true,
  "extensions.autoCheckUpdates": false,
  "extensions.autoUpdate": false,
  "extensions.ignoreRecommendations": true,
  "git.enabled": false,
  "security.workspace.trust.enabled": false,
  "telemetry.telemetryLevel": "off",
  "update.mode": "none",
  "window.dialogStyle": "custom",
  "workbench.editor.enablePreview": false,
  "workbench.editor.useModal": "off",
  "workbench.enableExperiments": false,
  "workbench.startupEditor": "none",
};

function installExtensions(target) {
  const quoll = join(target, "mtskf.quoll-0.0.0");
  mkdirSync(quoll, { recursive: true });
  cpSync(join(root, "dist"), join(quoll, "dist"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(
    join(quoll, "package.json"),
    JSON.stringify({ ...manifest, main: "./host-entry.cjs" })
  );
  cpSync(join(root, "package.nls.json"), join(quoll, "package.nls.json"));
  cpSync(join(here, "host-entry.cjs"), join(quoll, "host-entry.cjs"));
  const bundle = join(quoll, "dist/webview/index.js");
  const prelude = readFileSync(join(here, "page-prelude.js"), "utf8");
  writeFileSync(bundle, prelude + readFileSync(bundle, "utf8"));
  cpSync(join(here, "probe"), join(target, "quoll-dev.restart-rig-probe-0.0.1"), {
    recursive: true,
  });
}

function freePort() {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** The pid of the app that has keyboard focus. */
function frontPid() {
  const run = (...args) => spawnSync("lsappinfo", args, { encoding: "utf8" }).stdout;
  const info = run("info", "-only", "pid", run("front").trim());
  return Number(/\bpid"?\s*=\s*(\d+)/.exec(info)?.[1]); // `"pid"=1` or `pid = 1 !signalled`
}

/** Wait for a truthy value. Running out of time is the rig's failure, not Quoll's. */
async function poll(what, read, timeout = 40_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
    const value = await read();
    if (value) {
      return value;
    }
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Run one scenario in a VS Code of its own. */
async function runScenario(
  name,
  { settings, files, noFolder, run },
  { app, version, stop, label }
) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logDir = join(root, "artifacts/restart-rig", `${stamp}-${version}-${label}-${name}`);
  mkdirSync(logDir, { recursive: true });
  const log = (...parts) => {
    const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
    appendFileSync(join(logDir, "run.log"), `${new Date().toISOString()} ${line}\n`);
  };
  const failures = [];
  const check = (what, pass, seen) => {
    log(pass ? "PASS" : "FAIL", what, seen ?? "");
    if (!pass) {
      failures.push({ what, seen });
    }
    return Boolean(pass);
  };

  const scratch = mkdtempSync(join(tmpdir(), "quoll-rig-"));
  const workspace = join(scratch, "ws");
  const userData = join(scratch, "u");
  mkdirSync(join(userData, "User"), { recursive: true });
  mkdirSync(workspace);
  installExtensions(join(scratch, "e"));
  for (const file of ["a", "b", "c", "d"]) {
    writeFileSync(join(workspace, `${file}.md`), `# ${file}\n\ntext of ${file}\n`);
  }
  for (const [file, text] of Object.entries(files ?? {})) {
    writeFileSync(join(workspace, file), text);
  }
  writeFileSync(join(userData, "User/settings.json"), JSON.stringify({ ...SETTINGS, ...settings }));

  const hosts = () => {
    const file = join(logDir, "hosts.log");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
  };
  const rig = { check, log, sleep, poll, hosts, workspace, logDir, userData, stop };
  let child;
  let browser;
  let appPid = 0;
  let stoleFocus = false;
  const exited = () => child.exitCode !== null || child.signalCode !== null;

  async function launch() {
    // Nothing of the editor this may have been started from: neither its ELECTRON_*
    // switch nor its VSCODE_* sockets.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(VSCODE_|ELECTRON_)/.test(key))
    );
    const port = await freePort();
    const before = hosts().length;
    appPid = 0;
    child = spawn(
      launcher,
      [
        `--user-data-dir=${userData}`,
        `--extensions-dir=${join(scratch, "e")}`,
        `--remote-debugging-port=${port}`,
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-workspace-trust",
        "--disable-updates",
        "--use-mock-keychain",
        "--new-window",
        // Last: VS Code would read a path right after a switch it does not know, such as
        // those the launcher puts in front, as the value of that switch.
        noFolder ? join(workspace, "a.md") : workspace,
      ],
      {
        env: {
          ...env,
          QUOLL_RIG_DIR: logDir,
          QUOLL_BACKGROUND_VSCODE_BIN: join(app, "Contents/MacOS", appBinary(app)),
        },
        stdio: ["ignore", "ignore", "pipe"],
      }
    );
    let stderr = "";
    child.stderr.on("data", (data) => {
      stderr += data;
      appPid ||= Number(/app pid (\d+)\n/.exec(stderr)?.[1] ?? 0);
      appendFileSync(join(logDir, "vscode.log"), data);
    });
    browser = await poll("VS Code to start", () =>
      chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null)
    );
    const page = await poll("the workbench window", () =>
      browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((candidate) => candidate.url().includes("workbench"))
    );
    page.setDefaultTimeout(8000);
    page.on("console", (message) => {
      if (/error|warning/.test(message.type())) {
        appendFileSync(join(logDir, "console.log"), `[${message.type()}] ${message.text()}\n`);
      }
    });
    const opened = noFolder ? ".part.editor .tab" : ".explorer-folders-view .monaco-list-row";
    await page.waitForSelector(opened, { timeout: 60_000 });
    await poll("the extension host", () => hosts().length > before);
    await sleep(1500);
    rig.page = page;
  }
  /** Quit as a user does, then start again on the same profile and folder. */
  rig.quitAndStart = async () => {
    await rig.page.keyboard.press("Meta+KeyQ");
    await poll("the window to close", () => rig.page.isClosed());
    // Playwright's own connection would keep the app from ending.
    await browser.close().catch(() => {});
    await poll("VS Code to end", exited, 60_000);
    await launch();
  };

  const guard = setInterval(() => {
    if (appPid && frontPid() === appPid) {
      stoleFocus = true;
      child.kill("SIGKILL"); // the wrapper's guardian takes the app with it
    }
  }, 700);
  let broken = null;
  try {
    await launch();
    await run(rig);
  } catch (error) {
    broken = String(error.stack ?? error);
    log("RIG?", broken);
  } finally {
    clearInterval(guard);
    await rig.page?.screenshot({ path: join(logDir, "end.png") }).catch(() => {});
    await browser?.close().catch(() => {});
    if (child && !exited()) {
      child.kill("SIGTERM");
      await poll("VS Code to end", exited, 4000).catch(() => child.kill("SIGKILL"));
    }
    await sleep(500);
    copyHostLogs(userData, logDir);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
  if (stoleFocus) {
    console.error(`VS Code took keyboard focus and was stopped; see ${logDir}`);
    process.exit(2);
  }
  return { failures, broken, logDir };
}

function appBinary(app) {
  return readdirSync(join(app, "Contents/MacOS")).find((f) => f === "Code" || f === "Electron");
}

function copyHostLogs(userData, logDir) {
  const logs = join(userData, "logs");
  if (!existsSync(logs)) {
    return;
  }
  for (const file of readdirSync(logs, { recursive: true })) {
    if (basename(file) === "exthost.log") {
      appendFileSync(join(logDir, "exthost.log"), readFileSync(join(logs, file)));
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      app: { type: "string", default: "/Applications/Visual Studio Code.app" },
      stop: { type: "string", default: "restart" },
      suite: { type: "string", default: "restart" },
    },
  });
  if (!Object.hasOwn(SUITES, values.suite)) {
    throw new Error(`Unknown: --suite=${values.suite}. Suites: ${Object.keys(SUITES).join(", ")}`);
  }
  const scenarios = SUITES[values.suite];
  const names = positionals.length > 0 ? positionals : Object.keys(scenarios);
  const unknown = names.filter((name) => !Object.hasOwn(scenarios, name));
  if (unknown.length > 0 || !["restart", "crash"].includes(values.stop)) {
    throw new Error(
      `Unknown: ${unknown.join(", ") || `--stop=${values.stop}`}. ` +
        `Scenarios: ${Object.keys(scenarios).join(", ")}`
    );
  }
  if (!frontPid()) {
    throw new Error("cannot tell which app has keyboard focus, so nothing would guard it");
  }
  const app = resolve(values.app);
  const manifest = join(app, "Contents/Resources/app/package.json");
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));

  // No host ends in the edit suite, so `--stop` says nothing about it.
  const label = values.suite === "restart" ? values.stop : values.suite;
  console.log(`VS Code ${version}, ${label}`);
  const count = { "ok  ": 0, FAIL: 0, "RIG?": 0 };
  for (const name of names) {
    const { failures, broken, logDir } = await runScenario(name, scenarios[name], {
      app,
      version,
      stop: values.stop,
      label,
    });
    // A failed check was measured, whatever broke after it: often the rig stumbles over
    // the very thing that failed.
    const result = failures.length > 0 ? "FAIL" : broken ? "RIG?" : "ok  ";
    count[result]++;
    console.log(`${result} ${name}  ${logDir}`);
    for (const { what, seen } of failures) {
      console.log(`       not true: ${what}. Seen: ${JSON.stringify(seen)}`);
    }
    if (broken) {
      console.log(`       the rig could not go on: ${broken.split("\n")[0]}`);
    }
  }
  console.log(`${count["ok  "]} passed, ${count.FAIL} failed, ${count["RIG?"]} not measured`);
  return count["RIG?"] > 0 ? 2 : count.FAIL > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error.message);
    process.exit(2);
  }
);
