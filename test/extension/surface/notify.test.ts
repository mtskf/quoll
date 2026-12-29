import { afterEach, describe, expect, it, vi } from "vitest";
import { window } from "vscode";
import { notify } from "../../../src/extension/surface/notify.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("notify", () => {
  it.each([
    ["info", "showInformationMessage"],
    ["warning", "showWarningMessage"],
    ["error", "showErrorMessage"],
  ] as const)("%s shows plain text and returns the pressed button", async (level, api) => {
    const show = vi.spyOn(window, api).mockResolvedValue("Reload" as never);
    const pressed = await notify(level, "a [x](command:y)\r\n\u2028b", "Reload", "Keep");
    expect(show).toHaveBeenCalledExactlyOnceWith("a  x (command:y)   b", "Reload", "Keep");
    expect(pressed).toBe("Reload");
  });

  it("logs a notification that VS Code could not show, and does not reject", async () => {
    const failure = new Error("host detached");
    vi.spyOn(window, "showErrorMessage").mockRejectedValue(failure);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(notify("error", "message")).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledExactlyOnceWith("[quoll] showErrorMessage rejected", failure);
  });
});
