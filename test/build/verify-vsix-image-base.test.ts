// Non-vacuity pins for scripts/verify-vsix-image-base.mjs — the publish gate
// that keeps the packaged README's repo images pinned to the release tag
// instead of vsce's default `raw/HEAD` (which tracks main, so deleting an image
// on main broke the already-published v0.1.93 Marketplace page).
//
// Real-archive coverage comes from CI, which packages with a pinned base and
// runs the script on the .vsix of every PR.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs with no bundled types; vitest transpiles it.
import * as verifyImageBase from "../../scripts/verify-vsix-image-base.mjs";

const { checkImageBase } = verifyImageBase;

const BASE = "https://github.com/mtskf/quoll/raw/v1.2.3/";

describe("checkImageBase", () => {
  it("accepts repo images pinned to the base, ignoring third-party badges", () => {
    const readme = [
      `<img src="${BASE}images/hero.png" alt="hero" width="900">`,
      "[![badge](https://badgen.net/vs-marketplace/v/mtskf.quoll)](https://example.com)",
      `![demo](${BASE}images/demo.gif)`,
    ].join("\n");
    expect(checkImageBase(readme, BASE)).toEqual({ ok: true, pinned: 2, errors: [] });
  });

  it("rejects vsce's default raw/HEAD image URL (both <img> and markdown forms)", () => {
    const readme = [
      `<img src="${BASE}images/hero.png">`,
      '<img src="https://github.com/mtskf/quoll/raw/HEAD/images/a.png">',
      "![b](https://github.com/mtskf/quoll/raw/HEAD/images/b.png)",
    ].join("\n");
    const result = checkImageBase(readme, BASE);
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.join("\n")).toContain("raw/HEAD/images/a.png");
    expect(result.errors.join("\n")).toContain("raw/HEAD/images/b.png");
  });

  it("rejects a repo image pinned to a different ref", () => {
    const readme = "![a](https://github.com/mtskf/quoll/raw/v1.2.2/images/a.png)";
    expect(checkImageBase(readme, BASE).ok).toBe(false);
  });

  it("rejects a relative image left unrewritten", () => {
    const readme = `<img src="${BASE}images/hero.png">\n<img src="images/raw.png">`;
    const result = checkImageBase(readme, BASE);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("images/raw.png");
  });

  it("fails when no image is pinned at all (a README with only badges proves nothing)", () => {
    const readme = "![badge](https://img.shields.io/x)";
    expect(checkImageBase(readme, BASE).ok).toBe(false);
  });

  it("ignores image syntax inside code and HTML comments (not rendered as images)", () => {
    // Shapes taken from the real README: a `![](` prompt in a code span and a
    // rewritten example inside an HTML comment.
    const readme = [
      `<img src="${BASE}images/hero.png">`,
      "type `![](` to browse images",
      "<!-- vsce rewrites `![](https://github.com/mtskf/quoll/raw/HEAD/x.png)` -->",
      "```md\n![x](images/y.png)\n```",
    ].join("\n");
    expect(checkImageBase(readme, BASE)).toEqual({ ok: true, pinned: 1, errors: [] });
  });

  it("rejects a base that is not a GitHub raw ref URL", () => {
    expect(() => checkImageBase("", "https://github.com/mtskf/quoll/raw/v1/x")).toThrow();
    expect(() => checkImageBase("", "https://example.com/raw/v1/")).toThrow();
  });
});

// Every path that packages a .vsix for release (or rehearses it) must pass a
// fixed image base to vsce and run the gate on the result. A path left on
// vsce's default ships raw/HEAD images, which is the breakage this guards.
describe("packaging paths pin and verify the image base", () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

  for (const rel of [
    ".github/workflows/publish.yml",
    ".github/workflows/ci.yml",
    "scripts/deploy.sh",
  ]) {
    it(rel, () => {
      const source = read(rel);
      const pkg = source.indexOf("vsce package");
      const verify = source.indexOf("scripts/verify-vsix-image-base.mjs");
      expect(pkg).toBeGreaterThan(-1);
      expect(source.slice(pkg).split("\n")[0]).toContain("--baseImagesUrl");
      expect(verify).toBeGreaterThan(pkg);
    });
  }
});
