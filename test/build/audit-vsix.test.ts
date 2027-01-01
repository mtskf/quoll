// Runs scripts/audit-vsix.mjs on small archives. A translation that is left out of
// the .vsix breaks nothing visible in English: VS Code shows a raw `%key%`, or falls
// back to the English walkthrough page. So the audit has to name the missing file.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

const pages: string[] = pkg.contributes.walkthroughs.flatMap(
  (w: { steps: { media: { markdown: string } }[] }) => w.steps.map((s) => s.media.markdown)
);
const translations = [
  "package.nls.json",
  "package.nls.ja.json",
  ...pages.map((page) => page.replace(/\.md$/, ".nls.ja.md")),
];
const payload = [
  "package.json",
  "dist/extension.cjs",
  "dist/package.json",
  "dist/webview/index.js",
  "dist/webview/index.css",
  ...pages,
  ...translations,
];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quoll-audit-vsix-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function audit(files: string[]) {
  for (const file of files) {
    const path = join(dir, "extension", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  }
  execFileSync("zip", ["-qr", "test.vsix", "extension"], { cwd: dir });
  return spawnSync(
    process.execPath,
    [join(repoRoot, "scripts/audit-vsix.mjs"), join(dir, "test.vsix")],
    { encoding: "utf8" }
  );
}

describe("audit-vsix and the translation files", () => {
  it("accepts an archive that has them all", () => {
    const result = audit(payload);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each(translations)("rejects an archive without %s", (missing) => {
    const result = audit(payload.filter((file) => file !== missing));
    expect(result.stderr).toContain(`  extension/${missing}\n`);
    expect(result.status).toBe(1);
  });
});
