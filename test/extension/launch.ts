// Spawns a real VS Code Electron host pinned to engines.vscode
// (1.94.0) and hands off to the Mocha runner. Pinning the engine
// avoids "the daily stable broke our suite" failure modes — when
// engines.vscode bumps in package.json, this constant bumps with it.

import * as fs from "node:fs";
import * as path from "node:path";
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { createRunTempRoot, RUN_TEMP_ROOT_ENV } from "./temp-root";

const VS_CODE_VERSION = "1.94.0";

// Opt-in escape hatch from the pin: `QUOLL_E2E_VSCODE_VERSION=stable` (or any
// version @vscode/test-electron accepts) runs the suite against a newer host.
// The pin cannot notice an upstream change to an undocumented behaviour we
// lean on — e.g. finalizeForwardSwap assumes the target tab's open event
// reaches the ext host before the `openWith` reply — so this is the manual
// probe for that. Unset or empty keeps the pin. ci.yml never sets it, so its
// cache key (grepped from the constant above) stays valid; the weekly
// insiders-canary.yml sets it to `insiders` on its E2E step and does not cache
// `.vscode-test`.
// Both are pinned by test/build/insiders-canary-workflow.test.ts.
export const VSCODE_VERSION_ENV = "QUOLL_E2E_VSCODE_VERSION";

// On a Mac the suite runs in the background, so it does not take keyboard focus from
// whoever is working there: scripts/background-vscode.mjs stands in for the VS Code
// binary. `QUOLL_E2E_SHOW_WINDOW=1` launches the binary itself, to watch or debug a
// run. Every other platform always does that. `CI` does not count: local check scripts
// set it too, to keep test runners out of watch mode.
export const SHOW_WINDOW_ENV = "QUOLL_E2E_SHOW_WINDOW";

export function launchesInBackground(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return platform === "darwin" && !env[SHOW_WINDOW_ENV];
}

// Preflight: fixtures directory must exist before we spawn Electron.
// Mirrors test/extension/e2e/harness.ts FIXTURES_DIR (kept in sync
// manually — harness.ts cannot be imported here because it depends on
// `vscode` which only resolves inside the Electron host). Asserting
// once at the parent-process boundary lets us fail before VS Code
// starts; the previous module-load-time `existsSync` inside harness.ts
// ran on every test file's first require and crashed the Electron
// runner with no mocha context, which triaged as an activation bug.
// Throws rather than process.exit()ing, and runs BEFORE the run root exists.
// Both halves matter: exit() would skip the reclaim in the finally, and a throw
// from after createRoot() escapes with no finally to reclaim either. The
// ordering is load-bearing, so it rides the LaunchDeps seam and is pinned by
// launch-wiring.test.ts rather than left to a comment.
function preflightFixturesDir(): void {
  // __dirname at runtime is `out/test-e2e/`. Resolve up to the repo
  // root then back into the source-controlled fixtures directory.
  const fixturesDir = path.resolve(__dirname, "../..", "test/extension/e2e/fixtures");
  if (!fs.existsSync(fixturesDir)) {
    throw new Error(
      `[e2e] FIXTURES_DIR misresolved: ${fixturesDir} — tsconfig outDir may have changed`
    );
  }
}

/** Injectable seam so the wiring below — which env key carries the root, which
 *  dir VS Code gets, and that dispose() runs on BOTH the pass and fail paths —
 *  is unit-testable without downloading and spawning Electron. */
export interface LaunchDeps {
  runTests: typeof runTests;
  createRoot: typeof createRunTempRoot;
  preflight: typeof preflightFixturesDir;
  background: () => boolean;
  download: typeof downloadAndUnzipVSCode;
}

const realDeps: LaunchDeps = {
  runTests,
  createRoot: createRunTempRoot,
  preflight: preflightFixturesDir,
  background: () => launchesInBackground(process.platform, process.env),
  download: downloadAndUnzipVSCode,
};

export async function runE2E(deps: LaunchDeps = realDeps): Promise<void> {
  deps.preflight();

  // VS Code creates a unix-domain IPC socket under user-data-dir; on
  // macOS the socket path must fit in 103 chars. The repo path under
  // ~/Dev/... + worktree name routinely exceeds that, so we put the
  // user-data-dir in a short tmp path. mkdtemp guarantees a unique
  // root per run so parallel CI shards don't collide.
  //
  // The root also parents every per-test workspace dir — the suites
  // allocate through temp-root's makeTempDir, which reads the root from
  // RUN_TEMP_ROOT_ENV below — so this one dispose() reclaims the run's
  // whole tmp footprint. Before it, every run stranded its user-data dir
  // plus one dir per temp-file test, forever (+53 dirs per run measured
  // 2026-08-14, 2 544 accumulated).
  const run = deps.createRoot();
  // Own SIGINT ourselves. @vscode/test-electron ends innerRunTests with
  // `if (exitRequested && process.listenerCount('SIGINT') === 0) process.exit(1)`
  // — so without a listener here, the FIRST Ctrl+C (graceful close, child exits
  // 0) hard-exits this process from inside the await and the finally below
  // never runs, stranding the whole root. Holding a listener keeps the exit on
  // our side; a second Ctrl+C still force-closes through the library's own
  // handler.
  //
  // Baseline rather than a bare count: "has the library taken over?" means "did
  // a listener appear after ours", which reads correctly in a bare `node` run
  // (0 → 1) and under any host that already listens.
  const sigintListenersBefore = process.listenerCount("SIGINT");
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    // Post-spawn, the library's ctrlc1 has appeared and does the graceful child
    // close, so we stay passive and reclaim in the finally. Pre-spawn — during
    // downloadAndUnzipVSCode, minutes on a cold cache — ctrlc1 does not exist
    // yet, and merely holding this listener suppresses Node's default
    // termination. Without this branch Ctrl+C would be a dead key for that
    // whole window.
    if (process.listenerCount("SIGINT") <= sigintListenersBefore + 1) {
      try {
        run.dispose();
      } catch (err) {
        console.error(`[e2e] failed to reclaim temp root ${run.root}:`, err);
      }
      process.exit(130); // 128 + SIGINT
    }
  };
  process.on("SIGINT", onSigint);
  // SIGTERM is deliberately NOT handled. The library exposes no child pid and
  // no graceful stop, so a handler could only reclaim the root while VS Code
  // may still be running — and a plain `kill` of this process alone leaves the
  // child alive to recreate user-data-dir under the path just removed, trading
  // one stranded root for a stranded root plus an orphaned editor. An aborted
  // run keeping its own single root is the accepted outcome. (A background run does
  // not leave the editor: the wrapper ends it within a second or two of losing us.)
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, "../..");
    // Explicit `.js`: newer hosts load this path with ESM `import()`, which
    // does no extension probing (1.144 fails "Cannot find module …/e2e/index").
    const extensionTestsPath = path.resolve(__dirname, "./e2e/index.js");
    const override = process.env[VSCODE_VERSION_ENV];
    if (override) {
      console.log(`[e2e] ${VSCODE_VERSION_ENV}=${override} — not the pinned ${VS_CODE_VERSION}`);
    }

    const version = override || VS_CODE_VERSION;

    // Naming an executable makes runTests skip its download, so do that step here
    // with the same options. It stays inside this try, after the SIGINT listener:
    // the pre-spawn branch above covers it like the library's own download.
    const background = deps.background()
      ? {
          wrapper: path.join(extensionDevelopmentPath, "scripts/background-vscode.mjs"),
          binary: await deps.download({ version, extensionDevelopmentPath }),
        }
      : undefined;
    if (background) {
      console.log(`[e2e] running in the background; ${SHOW_WINDOW_ENV}=1 shows the window`);
    }

    await deps.runTests({
      version,
      ...(background && { vscodeExecutablePath: background.wrapper }),
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: {
        [RUN_TEMP_ROOT_ENV]: run.root,
        ...(background && { QUOLL_BACKGROUND_VSCODE_BIN: background.binary }),
        ...(process.platform !== "win32" && {
          // On macOS the shim shadows /usr/bin/open for the whole E2E host.
          PATH: [
            path.join(extensionDevelopmentPath, "test/extension/e2e/fixtures/external-browser"),
            process.env.PATH,
          ].join(path.delimiter),
          QUOLL_E2E_EXTERNAL_OPEN_LOG: path.join(run.root, "external-open.log"),
        }),
      },
      launchArgs: ["--disable-extensions", `--user-data-dir=${run.userDataDir}`],
    });
  } catch (err) {
    console.error("Failed to run E2E tests:", err);
    // exitCode, not process.exit: exit() skips the finally below and would
    // strand the whole root on every failing run.
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
    if (interrupted) {
      // An interrupted run is not a pass — without this it would exit 0.
      process.exitCode ??= 130; // 128 + SIGINT
    }
    try {
      run.dispose();
    } catch (err) {
      // Never silent — an unreclaimable root is the bug this owns.
      console.error(`[e2e] failed to reclaim temp root ${run.root}:`, err);
      process.exitCode = 1;
    }
  }
}

// `require.main === module` holds only under `node out/test-e2e/launch.js`, so
// the wiring test can import runE2E without spawning anything.
if (require.main === module) {
  void runE2E().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
