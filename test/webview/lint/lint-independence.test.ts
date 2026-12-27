import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../"); // test/webview/lint -> repo root

// Read from the folder, so a new lint file is covered without listing it here.
const LINT_DIR = "src/webview/cm/lint";
const LINT_SOURCE_FILES = readdirSync(path.join(ROOT, LINT_DIR), {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `${LINT_DIR}/${file.split(path.sep).join("/")}`)
  .sort();

const HOST_MODULE = /src\/extension\//;
function importsHost(rel: string, mod: string): boolean {
  const resolved = mod.startsWith(".")
    ? path
        .resolve(path.dirname(path.join(ROOT, rel)), mod)
        .split(path.sep)
        .join("/")
    : mod;
  return HOST_MODULE.test(resolved);
}
// Matchers mirror test/markdown/no-pm-import.test.ts so the full surface is
// covered: IMPORT_FROM's `[^;'"]` spans newlines (catches multiline imports),
// plus dedicated side-effect, re-export, and dynamic-import forms.
const IMPORT_FROM = /^\s*import\s+(?:type\s+)?(?:[^;'"]+?\s+from\s+)?["']([^"']+)["']/gm;
const SIDE_EFFECT_IMPORT = /^\s*import\s+["']([^"']+)["']/gm;
const REEXPORT_FROM = /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

function importedModules(src: string): string[] {
  const mods: string[] = [];
  for (const re of [IMPORT_FROM, SIDE_EFFECT_IMPORT, REEXPORT_FROM, DYNAMIC_IMPORT]) {
    for (const m of src.matchAll(re)) {
      mods.push(m[1]!);
    }
  }
  return mods;
}

describe("lint layer is independent of the host", () => {
  it("finds the lint sources, subfolders included", () => {
    expect(LINT_SOURCE_FILES).toEqual(
      expect.arrayContaining([`${LINT_DIR}/engine.ts`, `${LINT_DIR}/rules/index.ts`])
    );
  });

  it.each(LINT_SOURCE_FILES)("%s imports nothing from the host", (rel) => {
    const src = readFileSync(path.join(ROOT, rel), "utf8");
    for (const mod of importedModules(src)) {
      expect(importsHost(rel, mod)).toBe(false);
    }
  });

  it("detects a relative import of host edit decisions", () => {
    expect(
      importsHost("src/webview/cm/lint/engine.ts", "../../../extension/session/edit-decision.js")
    ).toBe(true);
  });
});
