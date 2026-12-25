// Contract of scripts/background-vscode.mjs, driven end to end against a fake app:
// plain Node behind a shell shim, with a stub `electron` module. Node's inspector
// is the same one Electron's main process has, so the pause, the prelude and the
// resume are real; only the windows are not. Running the script by its own path
// also pins its shebang and executable bit, which test-electron relies on.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/background-vscode.mjs", import.meta.url));

// Records every call that reaches the native side.
const ELECTRON_STUB = `
const { EventEmitter } = require("node:events");
const calls = [];
const app = new EventEmitter();
app.setActivationPolicy = (policy) => calls.push("policy:" + policy);
app.focus = () => calls.push("app.focus");
app.dock = { show: async () => calls.push("dock.show") };
class BrowserWindow {}
for (const name of ["show", "showInactive", "focus", "maximize", "restore", "setFullScreen", "setOpacity", "setIgnoreMouseEvents", "setFocusable"]) {
  BrowserWindow.prototype[name] = (...args) => calls.push([name, ...args].join(":"));
}
module.exports = { app, BrowserWindow, calls };
`;

const PRINT_LAUNCH = `
console.log(JSON.stringify({
  args: process.argv.slice(2),
  marker: process.env.MARKER,
  own: Object.keys(process.env).filter((k) => k.startsWith("QUOLL_BACKGROUND_")),
  runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
}));
console.error("from the app");
process.exit(7);
`;

const USE_WINDOWS = `
const { app, BrowserWindow, calls } = require("electron");
const atFirstLine = calls.splice(0);
app.emit("ready");
const w = new BrowserWindow();
app.emit("browser-window-created", {}, w);
const created = calls.splice(0);
app.focus();
app.dock.show();
w.focus();
const focusing = calls.splice(0);
w.show();
w.maximize();
w.restore();
w.setFullScreen(true);
console.log(JSON.stringify({ atFirstLine, created, focusing, showing: calls }));
`;

const WAIT = `
console.log("READY");
setInterval(() => {}, 1000);
`;

let dir = "";
const appPids: number[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "quoll-background-")));
});

afterEach(() => {
  // A regression here strands processes; reclaim exactly the ones we started.
  for (const pid of appPids.splice(0)) {
    if (alive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function fakeApp(source: string, { electron = true } = {}): string {
  writeFileSync(join(dir, "app.cjs"), source);
  if (electron) {
    mkdirSync(join(dir, "modules/electron"), { recursive: true });
    writeFileSync(join(dir, "modules/electron/index.js"), ELECTRON_STUB);
  }
  const bin = join(dir, "fake-code");
  // The inspector switch is Node's; everything after it belongs to the app.
  writeFileSync(
    bin,
    `#!/bin/sh
inspect=$1
shift
NODE_PATH='${dir}/modules' exec '${process.execPath}' "$inspect" '${dir}/app.cjs' "$@"
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** An executable that is not a debuggable app: `body` is the whole shell script. */
function shellBin(body: string): string {
  const bin = join(dir, "shell-bin");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** `bin`, with its inspector announcement delivered in two pieces cut inside the URL. */
function splitAnnouncement(bin: string): string {
  const log = join(dir, "stderr.log");
  // exec, so that the app itself is the process the wrapper started.
  return shellBin(`: > '${log}'
(
  until read -r line < '${log}'; do sleep 0.1; done
  printf '%s' "\${line%-*}-"
  sleep 0.5
  printf '%s\\n' "\${line##*-}"
) >&2 &
exec '${bin}' "$@" 2> '${log}'`);
}

function start(bin: string | undefined, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(SCRIPT, args, {
    cwd: dir,
    env: { ...process.env, QUOLL_BACKGROUND_VSCODE_BIN: bin, ...env },
  });
  return track(child);
}

function track(child: ChildProcess) {
  const run = { child, stdout: "", stderr: "", exit: once(child, "close") };
  child.stdout?.on("data", (d) => {
    run.stdout += d;
  });
  child.stderr?.on("data", (d) => {
    run.stderr += d;
    const pid = appPid(run.stderr);
    if (pid && !appPids.includes(pid)) {
      appPids.push(pid);
    }
  });
  return run;
}

const appPid = (stderr: string): number =>
  Number(/^\[background-vscode\] app pid (\d+)$/m.exec(stderr)?.[1] ?? 0);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean): Promise<void> {
  await expect.poll(condition, { timeout: 15_000 }).toBe(true);
}

// The wrapper is for macOS; the fakes need a POSIX shell, shebangs and signals.
describe.skipIf(process.platform === "win32")("background-vscode", { timeout: 30_000 }, () => {
  it("stands in for the binary: arguments, environment, output and exit code", async () => {
    const run = start(fakeApp(PRINT_LAUNCH), ["--user-data-dir=/x y", "a.md"], {
      MARKER: "kept",
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(await run.exit).toEqual([7, null]);

    const seen = JSON.parse(run.stdout);
    expect(seen.args.slice(-2)).toEqual(["--user-data-dir=/x y", "a.md"]);
    expect(seen).toMatchObject({ marker: "kept", own: [], runAsNode: null });
    expect(run.stderr).toContain("from the app");
  });

  it("takes focus away before the app's first line and shows windows inactive", async () => {
    const run = start(fakeApp(USE_WINDOWS));
    expect(await run.exit).toEqual([0, null]);

    const seen = JSON.parse(run.stdout);
    expect(seen.atFirstLine).toEqual(["policy:prohibited"]);
    expect(seen.created).toEqual(
      expect.arrayContaining(["setOpacity:0", "setIgnoreMouseEvents:true", "setFocusable:false"])
    );
    expect(seen.focusing).toEqual([]);
    expect(seen.showing).toEqual(Array(4).fill("showInactive"));
  });

  it("kills the app before its first line when the prelude fails", async () => {
    const run = start(fakeApp('console.log("APP RAN");', { electron: false }));
    expect(await run.exit).toEqual([1, null]);

    expect(run.stderr).toMatch(/Cannot find module 'electron'[\s\S]*the app was killed/);
    expect(run.stdout).not.toContain("APP RAN");
    expect(appPid(run.stderr)).toBeGreaterThan(0);
    expect(alive(appPid(run.stderr))).toBe(false);
  });

  it("waits for the whole inspector URL when it arrives in pieces", async () => {
    const run = start(splitAnnouncement(fakeApp(USE_WINDOWS)));
    expect(await run.exit, run.stderr).toEqual([0, null]);
    expect(JSON.parse(run.stdout).atFirstLine).toEqual(["policy:prohibited"]);
  });

  it("does not call an app that exited before the prelude a success", async () => {
    const run = start(shellBin("exit 0"));
    expect(await run.exit).toEqual([1, null]);
    expect(run.stderr).toContain("the app exited before the prelude ran");
  });

  it.each([
    ["exit 5", [5, null]],
    ["kill -TERM $$", [null, "SIGTERM"]],
  ])("keeps an early failure as it is: %s", async (body, expected) => {
    expect(await start(shellBin(body)).exit).toEqual(expected);
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "hands %s to the app and reports its exit",
    async (signal) => {
      const run = start(
        fakeApp(
          `process.on("${signal}", () => { console.log("closing"); process.exit(3); });${WAIT}`
        )
      );
      await until(() => run.stdout.includes("READY"));
      run.child.kill(signal);

      expect(await run.exit).toEqual([3, null]);
      expect(run.stdout).toContain("closing");
      expect(alive(appPid(run.stderr))).toBe(false);
    }
  );

  it("reports the signal that ended the app", async () => {
    const run = start(fakeApp(WAIT));
    await until(() => run.stdout.includes("READY"));
    process.kill(appPid(run.stderr), "SIGKILL");
    expect(await run.exit).toEqual([null, "SIGKILL"]);
  });

  // An orphan would be a running editor that nobody can see or close.
  it("leaves no app behind when the process that launched it dies", async () => {
    const launcher = track(
      spawn(
        process.execPath,
        [
          "-e",
          `require("node:child_process").spawn(${JSON.stringify(SCRIPT)}, { stdio: "inherit" })`,
        ],
        { cwd: dir, env: { ...process.env, QUOLL_BACKGROUND_VSCODE_BIN: fakeApp(WAIT) } }
      )
    );
    await until(() => launcher.stdout.includes("READY"));
    launcher.child.kill("SIGKILL");
    await until(() => !alive(appPid(launcher.stderr)));
  });

  it("leaves no app behind when the wrapper itself is killed", async () => {
    const run = start(fakeApp(WAIT));
    await until(() => run.stdout.includes("READY"));
    run.child.kill("SIGKILL");
    await until(() => !alive(appPid(run.stderr)));
  });

  it("leaves no app behind when the wrapper is killed before the prelude", async () => {
    // No inspector announcement, so the wrapper is still waiting when it dies.
    const run = start(shellBin("exec sleep 60"));
    await until(() => appPid(run.stderr) > 0);
    run.child.kill("SIGKILL");
    await until(() => !alive(appPid(run.stderr)));
  });

  it("leaves no app behind when the wrapper is killed the moment the app has started", async () => {
    const bin = shellBin("exec sleep 60");
    const pidFile = join(dir, "pid");
    // Preloaded into the wrapper: SIGKILL it inside the spawn() call that starts the
    // app, so that nothing the wrapper would do next can help.
    const hook = join(dir, "die-after-spawn.cjs");
    writeFileSync(
      hook,
      `
const cp = require("node:child_process");
const { spawn } = cp;
cp.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  if ([file, ...args].includes(${JSON.stringify(bin)})) {
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    process.kill(process.pid, "SIGKILL");
  }
  return child;
};
require("node:module").syncBuiltinESMExports();
`
    );
    const run = start(bin, [], { NODE_OPTIONS: `--require=${hook}` });
    await once(run.child, "exit");
    const pid = Number(readFileSync(pidFile, "utf8"));
    appPids.push(pid);
    expect(pid).toBeGreaterThan(0);
    await until(() => !alive(pid));
  });

  // Only launchd is sure to adopt orphans as pid 1; on Linux it can be a subreaper.
  it.runIf(process.platform === "darwin")(
    "does not start the app when its launcher is already gone",
    async () => {
      // The shell exits at once; by the time the wrapper starts, it is an orphan.
      const launcher = track(
        spawn("/bin/sh", ["-c", `(sleep 0.5; exec '${SCRIPT}') &`], {
          cwd: dir,
          env: { ...process.env, QUOLL_BACKGROUND_VSCODE_BIN: fakeApp(PRINT_LAUNCH) },
        })
      );
      await launcher.exit;
      expect(launcher.stderr).toContain("the process that launched it is gone");
      expect(launcher.stderr).not.toContain("app pid");
      expect(launcher.stdout).toBe("");
    }
  );

  it("fails clearly when the binary does not exist", async () => {
    const run = start(join(dir, "missing"));
    const [code] = await run.exit;
    expect(code).toBeGreaterThan(0);
    expect(run.stderr).toMatch(/missing.*(No such file|not found|ENOENT)/);
  });

  it("refuses to start without the real binary", () => {
    const { QUOLL_BACKGROUND_VSCODE_BIN: _, ...env } = process.env;
    const run = spawnSync(SCRIPT, [], { encoding: "utf8", env });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("QUOLL_BACKGROUND_VSCODE_BIN");
  });
});
