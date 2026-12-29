import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleResetConfig } from "../../../src/extension/config/handle-reset-config.js";
import { EDITOR_PREF_DEFAULTS, type EditorPrefKey } from "../../../src/shared/protocol.js";

const CHANGED: Record<EditorPrefKey, string> = {
  "quoll.editor.fontFamily": "serif",
  "quoll.editor.fontSize": "large",
  "quoll.editor.lineHeight": "roomy",
  "quoll.editor.contentWidth": "wide",
};
const ALL_KEYS = Object.keys(CHANGED);

function makeDeps(prefs: Record<EditorPrefKey, string> = CHANGED) {
  return {
    readPref: (key: EditorPrefKey) => prefs[key],
    updateConfig: vi.fn((_key: EditorPrefKey, _value: string | undefined) => Promise.resolve()),
    inspectOverride: vi.fn((_key: EditorPrefKey) => ({ workspace: false, folder: false })),
    repush: vi.fn(),
    showInfo: vi.fn(),
    showError: vi.fn(),
  };
}

const writtenKeys = (deps: ReturnType<typeof makeDeps>) =>
  deps.updateConfig.mock.calls.map(([key]) => key);

describe("handleResetConfig", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("removes each changed setting instead of writing its default, then pushes once", async () => {
    const deps = makeDeps();
    deps.repush.mockImplementation(() => {
      expect(deps.updateConfig).toHaveBeenCalledTimes(4); // only after the last write
    });
    await handleResetConfig(deps);
    expect(deps.updateConfig.mock.calls).toEqual(ALL_KEYS.map((key) => [key, undefined]));
    expect(deps.repush).toHaveBeenCalledOnce();
    expect(deps.showInfo).not.toHaveBeenCalled();
    expect(deps.showError).not.toHaveBeenCalled();
  });

  it("skips a setting already at its default, without an override notice", async () => {
    const deps = makeDeps({ ...EDITOR_PREF_DEFAULTS, "quoll.editor.fontSize": "small" });
    deps.inspectOverride.mockImplementation((key) => ({
      workspace: key !== "quoll.editor.fontSize",
      folder: false,
    }));
    await handleResetConfig(deps);
    expect(writtenKeys(deps)).toEqual(["quoll.editor.fontSize"]);
    expect(deps.showInfo).not.toHaveBeenCalled();
    expect(deps.repush).toHaveBeenCalledOnce();
  });

  it("leaves overridden settings alone and says so once", async () => {
    const deps = makeDeps();
    deps.inspectOverride.mockImplementation((key) => ({
      workspace: key === "quoll.editor.fontFamily",
      folder: key === "quoll.editor.lineHeight",
    }));
    await handleResetConfig(deps);
    expect(writtenKeys(deps)).toEqual(["quoll.editor.fontSize", "quoll.editor.contentWidth"]);
    expect(deps.showInfo).toHaveBeenCalledOnce();
    expect(deps.repush).toHaveBeenCalledOnce();
  });

  it("keeps going after a failure and reports all failures once", async () => {
    const deps = makeDeps();
    deps.inspectOverride.mockImplementation((key) => {
      if (key === "quoll.editor.fontFamily") {
        throw new Error("inspect boom");
      }
      return { workspace: false, folder: false };
    });
    deps.updateConfig.mockImplementation((key) =>
      key === "quoll.editor.fontSize" ? Promise.reject(new Error("denied")) : Promise.resolve()
    );
    await handleResetConfig(deps);
    expect(writtenKeys(deps)).toEqual([
      "quoll.editor.fontSize",
      "quoll.editor.lineHeight",
      "quoll.editor.contentWidth",
    ]);
    expect(deps.showError).toHaveBeenCalledOnce();
    expect(deps.repush).toHaveBeenCalledOnce();
  });
});
