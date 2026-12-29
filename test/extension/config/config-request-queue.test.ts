import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfigRequestQueue } from "../../../src/extension/config/config-request-queue.js";
import { handleResetConfig } from "../../../src/extension/config/handle-reset-config.js";
import { handleUpdateConfig } from "../../../src/extension/config/handle-update-config.js";
import { EDITOR_PREF_DEFAULTS, type EditorPrefKey } from "../../../src/shared/protocol.js";

const FONT = "quoll.editor.fontFamily";
const SIZE = "quoll.editor.fontSize";

/** The queue over the real handlers and a settings store whose writes land only
 *  when the test releases them, newest first if several are waiting: a write
 *  that did not wait its turn would land in the wrong order. */
function setup(initial: Partial<Record<EditorPrefKey, string>>, overridden: EditorPrefKey[] = []) {
  const globals = new Map(Object.entries(initial) as [EditorPrefKey, string][]);
  const waiting: (() => void)[] = [];
  const writes: [EditorPrefKey, string | undefined][] = [];
  const showInfo = vi.fn();
  const repush = vi.fn();
  const deps = {
    readPref: (key: EditorPrefKey) => globals.get(key) ?? EDITOR_PREF_DEFAULTS[key],
    updateConfig: (key: EditorPrefKey, value: string | undefined) => {
      writes.push([key, value]);
      return new Promise<void>((resolve) => {
        waiting.push(() => {
          if (value === undefined) {
            globals.delete(key);
          } else {
            globals.set(key, value);
          }
          resolve();
        });
      });
    },
    inspectOverride: (key: EditorPrefKey) => ({
      workspace: overridden.includes(key),
      folder: false,
    }),
    repush,
    showInfo,
    showError: vi.fn(),
  };
  const queue = createConfigRequestQueue({
    update: (key, value) => handleUpdateConfig(key, value, deps),
    reset: () => handleResetConfig(deps),
  });
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const settle = async () => {
    await tick();
    while (waiting.length > 0) {
      waiting.pop()?.();
      await tick();
    }
  };
  return { queue, globals, writes, showInfo, repush, tick, settle };
}

describe("createConfigRequestQueue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reset then a change: the change remains", async () => {
    const { queue, globals, settle } = setup({ [FONT]: "serif", [SIZE]: "large" });
    queue.reset();
    queue.update(FONT, "mono");
    await settle();
    expect([...globals]).toEqual([[FONT, "mono"]]);
  });

  it("a change then reset: everything is at its default", async () => {
    const { queue, globals, settle } = setup({});
    queue.update(FONT, "mono");
    queue.reset(); // must read the font AFTER the change has landed
    await settle();
    expect(globals.size).toBe(0);
  });

  it("repeated resets write and notify once, whether the first is waiting or running", async () => {
    const { queue, writes, showInfo, repush, tick, settle } = setup(
      { [FONT]: "serif", [SIZE]: "large" },
      [SIZE]
    );
    queue.reset();
    queue.reset();
    await tick(); // the first is now mid-write
    queue.reset();
    await settle();
    expect(writes).toEqual([[FONT, undefined]]);
    expect(showInfo).toHaveBeenCalledOnce();
    expect(repush).toHaveBeenCalledOnce();
  });

  it("a second reset runs when a change came between them", async () => {
    const { queue, globals, writes, settle } = setup({ [FONT]: "serif" });
    queue.reset();
    queue.update(FONT, "mono");
    queue.reset();
    await settle();
    expect(writes).toEqual([
      [FONT, undefined],
      [FONT, "mono"],
      [FONT, undefined],
    ]);
    expect(globals.size).toBe(0);
  });

  it("a reset after an earlier one finished runs again", async () => {
    const { queue, globals, settle } = setup({ [FONT]: "serif" });
    queue.reset();
    await settle();
    globals.set(FONT, "mono"); // changed elsewhere, e.g. in settings.json
    queue.reset();
    await settle();
    expect(globals.size).toBe(0);
  });

  it("a request that throws does not block the next one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const reset = vi.fn(() => Promise.resolve());
    const queue = createConfigRequestQueue({
      update: () => Promise.reject(new Error("boom")),
      reset,
    });
    queue.update(FONT, "mono");
    queue.reset();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledOnce());
    expect(logged).toHaveBeenCalledOnce();
  });
});
