import { describe, expect, it, vi } from "vitest";

import type { Uri } from "vscode";
import {
  DEFAULT_TEXT_EDITOR_VIEW_TYPE,
  openWith,
} from "../../../src/extension/surface/open-with.js";

describe("openWith", () => {
  it.each([
    ["the Quoll custom editor", "quoll.editMarkdown"],
    ["the built-in text editor", DEFAULT_TEXT_EDITOR_VIEW_TYPE],
  ])("opens the uri in %s via vscode.openWith", async (_label, viewType) => {
    const exec = vi.fn(async () => undefined);
    const uri = { path: "/notes/a.md" } as unknown as Uri;
    await openWith(uri, viewType, exec);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("vscode.openWith", uri, viewType);
  });

  it("pins the default text-editor viewType id", () => {
    expect(DEFAULT_TEXT_EDITOR_VIEW_TYPE).toBe("default");
  });
});
