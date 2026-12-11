import { expect, it } from "vitest";
import type { Uri } from "vscode";
import { isWithinDir } from "../../../src/extension/links/within-dir.js";

const uri = (scheme: string, authority: string, path: string) =>
  ({ scheme, authority, path }) as Uri;

it.each([
  ["a different scheme", uri("vscode-vfs", "h", "/ws/x"), uri("vscode-remote", "h", "/ws")],
  [
    "a file target under an empty-authority remote dir",
    uri("file", "", "/ws/x"),
    uri("vscode-remote", "", "/ws"),
  ],
  [
    "the same scheme on a different authority",
    uri("vscode-remote", "a", "/ws/x"),
    uri("vscode-remote", "b", "/ws"),
  ],
  [
    "an authority-less target under an authority",
    uri("vscode-remote", "", "/ws/x"),
    uri("vscode-remote", "h", "/ws"),
  ],
])("refuses a lexically nested path on %s", (_label, target, dir) => {
  expect(isWithinDir(target, dir)).toBe(false);
});

it("accepts the same path prefix when scheme and authority match", () => {
  expect(isWithinDir(uri("vscode-remote", "h", "/ws/x"), uri("vscode-remote", "h", "/ws"))).toBe(
    true
  );
});
