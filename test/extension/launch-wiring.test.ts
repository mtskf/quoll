import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { launchesInBackground, runE2E, SHOW_WINDOW_ENV, VSCODE_VERSION_ENV } from "./launch";
import type { RunTempRoot } from "./temp-root";

// The reclaim this PR exists for lives in launch.ts's wiring, not in the seam:
// which env key carries the root, which dir VS Code is given, and that
// dispose() runs on BOTH the pass and the fail path. Restoring `process.exit(1)`
// in the catch (the conventional CLI idiom) would keep every other suite green
// while silently skipping the finally — so pin it here.
const fakeRoot = (): RunTempRoot & { dispose: Mock<() => void> } => ({
  root: "/t/r",
  userDataDir: "/t/r/ud",
  workDir: "/t/r/w",
  dispose: vi.fn<() => void>(),
});

// The launch every platform but a Mac gets. Fixed here so these tests mean
// the same thing on a Mac and on CI.
const normalLaunch = {
  preflight: (): void => undefined,
  background: (): boolean => false,
  download: vi.fn(),
};

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("runE2E wiring", () => {
  it("hands the run root to the host and the user-data dir to VS Code", async () => {
    const run = fakeRoot();
    const runTests = vi.fn().mockResolvedValue(0);
    await runE2E({ runTests, createRoot: () => run, ...normalLaunch });

    const opts = runTests.mock.calls[0][0];
    expect(opts.extensionTestsEnv).toEqual({
      QUOLL_E2E_TEMP_ROOT: "/t/r",
      ...(process.platform !== "win32" && {
        PATH: [path.resolve(__dirname, "e2e/fixtures/external-browser"), process.env.PATH].join(
          path.delimiter
        ),
        QUOLL_E2E_EXTERNAL_OPEN_LOG: path.join(run.root, "external-open.log"),
      }),
    });
    expect(opts.launchArgs).toContain("--user-data-dir=/t/r/ud");
    // The explicit `.js` is what the opt-in newer-host probe needs; the
    // extensionless form still resolves on the pinned host, so nothing else notices.
    expect(opts.extensionTestsPath).toMatch(/e2e[\\/]index\.js$/);
    expect(run.dispose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it("pins the engines.vscode host unless the version override is set", async () => {
    const runWith = async (): Promise<string | undefined> => {
      const runTests = vi.fn().mockResolvedValue(0);
      await runE2E({ runTests, createRoot: fakeRoot, ...normalLaunch });
      return runTests.mock.calls[0][0].version;
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    vi.stubEnv(VSCODE_VERSION_ENV, undefined);
    expect(await runWith()).toBe("1.94.0");
    vi.stubEnv(VSCODE_VERSION_ENV, "");
    expect(await runWith()).toBe("1.94.0");
    vi.stubEnv(VSCODE_VERSION_ENV, "stable");
    expect(await runWith()).toBe("stable");
  });

  it("still reclaims the root when the suite fails", async () => {
    const run = fakeRoot();
    const runTests = vi.fn().mockRejectedValue(new Error("suite failed"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runE2E({ runTests, createRoot: () => run, ...normalLaunch });

    expect(run.dispose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("fails the run loudly when the root cannot be reclaimed", async () => {
    const run = fakeRoot();
    run.dispose.mockImplementation(() => {
      throw new Error("EBUSY");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runE2E({
      runTests: vi.fn().mockResolvedValue(0),
      createRoot: () => run,
      ...normalLaunch,
    });

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls[0][0]).toContain("/t/r");
  });

  it("never creates a root it would have no finally to reclaim", async () => {
    // The preflight must run BEFORE createRoot: a throw from after it escapes
    // with no finally, stranding the root. Ordering, not just the throw.
    const createRoot = vi.fn();
    const preflight = vi.fn(() => {
      throw new Error("[e2e] FIXTURES_DIR misresolved");
    });
    await expect(
      runE2E({ ...normalLaunch, runTests: vi.fn(), createRoot, preflight })
    ).rejects.toThrow(/FIXTURES_DIR/);
    expect(createRoot).not.toHaveBeenCalled();
  });
});

describe("runE2E signal wiring", () => {
  it("stays passive while the library owns SIGINT, then reclaims and exits 130", async () => {
    // Post-spawn, @vscode/test-electron's ctrlc1 is also listening (simulated
    // here). We must NOT reclaim mid-run — the library is still gracefully
    // closing the child — but the run must not report a pass either.
    const run = fakeRoot();
    const before = process.listenerCount("SIGINT");
    const libraryHandler = (): void => undefined;
    let duringRun = 0;
    const runTests = vi.fn().mockImplementation(async () => {
      // ctrlc1 is registered inside innerRunTests, i.e. only once the child has
      // spawned — so it appears AFTER ours, which is what the baseline check
      // detects.
      process.on("SIGINT", libraryHandler);
      duringRun = process.listenerCount("SIGINT");
      process.emit("SIGINT");
      expect(run.dispose).not.toHaveBeenCalled(); // passive: the finally reclaims
      process.removeListener("SIGINT", libraryHandler);
      return 0;
    });

    await runE2E({ runTests, createRoot: () => run, ...normalLaunch });

    expect(duringRun).toBe(before + 2);
    expect(run.dispose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("reclaims and exits itself when nothing else is listening (pre-spawn Ctrl+C)", async () => {
    // Before the child spawns there is no ctrlc1, and merely holding a listener
    // suppresses Node's default terminate — so Ctrl+C would otherwise do
    // nothing at all for the whole download window.
    const run = fakeRoot();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const runTests = vi.fn().mockImplementation(async () => {
      process.emit("SIGINT");
      return 0;
    });

    await runE2E({ runTests, createRoot: () => run, ...normalLaunch });

    expect(exit).toHaveBeenCalledWith(130);
    // Before the exit, not merely "at some point" — the finally would satisfy that.
    expect(run.dispose.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]);
  });

  it("does not downgrade a real failure to 130", async () => {
    const run = fakeRoot();
    const libraryHandler = (): void => undefined;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runTests = vi.fn().mockImplementation(async () => {
      process.on("SIGINT", libraryHandler);
      process.emit("SIGINT");
      process.removeListener("SIGINT", libraryHandler);
      throw new Error("suite failed");
    });

    await runE2E({ runTests, createRoot: () => run, ...normalLaunch });

    expect(process.exitCode).toBe(1); // the `??=`, not `=`
  });

  it("leaves no signal listeners behind on the happy path", async () => {
    const before = process.listenerCount("SIGINT");
    await runE2E({
      runTests: vi.fn().mockResolvedValue(0),
      createRoot: fakeRoot,
      ...normalLaunch,
    });
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("background launch", () => {
  it("is the default on a Mac only, whether CI is set or not", () => {
    expect(launchesInBackground("darwin", {})).toBe(true);
    expect(launchesInBackground("linux", {})).toBe(false);
    expect(launchesInBackground("win32", {})).toBe(false);
    expect(launchesInBackground("darwin", { CI: "1" })).toBe(true);
  });

  it("gives way to the variable that shows the window", () => {
    expect(SHOW_WINDOW_ENV).toBe("QUOLL_E2E_SHOW_WINDOW");
    expect(launchesInBackground("darwin", { [SHOW_WINDOW_ENV]: "1" })).toBe(false);
    // Empty means unset, as for the version override.
    expect(launchesInBackground("darwin", { [SHOW_WINDOW_ENV]: "" })).toBe(true);
  });

  it("leaves download and executable to the library when it is off", async () => {
    const runTests = vi.fn().mockResolvedValue(0);
    const download = vi.fn();
    await runE2E({ ...normalLaunch, runTests, createRoot: fakeRoot, download });

    expect(download).not.toHaveBeenCalled();
    const opts = runTests.mock.calls[0][0];
    expect(opts).not.toHaveProperty("vscodeExecutablePath");
    expect(opts.extensionTestsEnv).not.toHaveProperty("QUOLL_BACKGROUND_VSCODE_BIN");
  });

  it("runs the wrapper on the requested version, everything else unchanged", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv(VSCODE_VERSION_ENV, "insiders");
    const runTests = vi.fn().mockResolvedValue(0);
    const download = vi.fn().mockResolvedValue("/dl/Code.app/Contents/MacOS/Electron");
    await runE2E({ ...normalLaunch, runTests, createRoot: fakeRoot });
    await runE2E({
      ...normalLaunch,
      runTests,
      createRoot: fakeRoot,
      background: () => true,
      download,
    });

    const [[normal], [background]] = runTests.mock.calls;
    expect(download.mock.calls[0][0]).toMatchObject({ version: "insiders" });
    expect(background).toEqual({
      ...normal,
      vscodeExecutablePath: path.resolve(__dirname, "../../scripts/background-vscode.mjs"),
      extensionTestsEnv: {
        ...normal.extensionTestsEnv,
        QUOLL_BACKGROUND_VSCODE_BIN: "/dl/Code.app/Contents/MacOS/Electron",
      },
    });
    expect(fs.existsSync(background.vscodeExecutablePath)).toBe(true);
  });

  it("reclaims the root when the download fails or is interrupted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = fakeRoot();
    const runTests = vi.fn();
    const background = { ...normalLaunch, runTests, background: () => true };
    await runE2E({
      ...background,
      createRoot: () => failed,
      download: vi.fn().mockRejectedValue(new Error("offline")),
    });
    expect(failed.dispose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(runTests).not.toHaveBeenCalled();

    const interrupted = fakeRoot();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runE2E({
      ...background,
      createRoot: () => interrupted,
      download: vi.fn().mockImplementation(async () => {
        process.emit("SIGINT");
        return "/dl/Electron";
      }),
    });
    expect(exit).toHaveBeenCalledWith(130);
    expect(interrupted.dispose.mock.invocationCallOrder[0]).toBeLessThan(
      exit.mock.invocationCallOrder[0]
    );
  });
});
