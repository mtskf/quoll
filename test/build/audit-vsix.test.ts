// A translation that is left out of the .vsix breaks nothing visible in English: VS
// Code shows a raw `%key%`, or falls back to the English walkthrough page. So the
// audit has to name the missing file.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs with no bundled types; vitest transpiles it.
import { checkVsixEntries } from "../../scripts/audit-vsix.mjs";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

const pages: string[] = pkg.contributes.walkthroughs.flatMap(
  (w: { steps: { media: { markdown: string } }[] }) => w.steps.map((s) => s.media.markdown)
);
const translations = [
  "package.nls.json",
  "package.nls.ja.json",
  "l10n/bundle.l10n.ja.json",
  ...pages.map((page) => page.replace(/\.md$/, ".nls.ja.md")),
];
const entries = [
  "package.json",
  "dist/extension.cjs",
  "dist/package.json",
  "dist/webview/index.js",
  "dist/webview/index.css",
  ...pages,
  ...translations,
].map((file) => `extension/${file}`);

describe("audit-vsix and the translation files", () => {
  it("accepts an archive that has them all", () => {
    expect(checkVsixEntries(entries)).toEqual({ missing: [], violations: [] });
  });

  it.each(translations)("rejects an archive without %s", (file) => {
    const rest = entries.filter((entry) => entry !== `extension/${file}`);
    expect(checkVsixEntries(rest)).toEqual({ missing: [file], violations: [] });
  });

  // VS Code looks for the bundle only in the folder that package.json names. Without
  // that property, or with another folder, the host stays English and says nothing.
  it("requires the host bundle where package.json tells VS Code to look for it", () => {
    const folder = pkg.l10n ?? "(package.json has no l10n)";
    expect(checkVsixEntries([]).missing).toContain(posix.join(folder, "bundle.l10n.ja.json"));
  });
});
