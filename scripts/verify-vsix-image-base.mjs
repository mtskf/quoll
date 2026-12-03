#!/usr/bin/env node
// scripts/verify-vsix-image-base.mjs
//
// Verify that the README packaged in a .vsix loads its repo images from a
// fixed ref. vsce rewrites relative image paths to `--baseImagesUrl`, which
// defaults to `https://github.com/<owner>/<repo>/raw/HEAD/` — that tracks
// main, so deleting or renaming an image on main breaks every Marketplace /
// Open VSX page already published (v0.1.93 lost its Features image this way).
// publish.yml packages with the release tag as the base; this script checks
// the packaged bytes actually carry it.
//
// Rule: every image under the base's repo must start with the base, no image
// may be left relative, and at least one image must be pinned (a README whose
// images all vanished would otherwise pass). Third-party images (badges) are
// out of scope.
//
// Usage: node scripts/verify-vsix-image-base.mjs <path-to-vsix> <base-url>
//   base-url: https://github.com/<owner>/<repo>/raw/<ref>/

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const BASE_RE = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/)raw\/[^/]+\/$/;

// Not rendered as images, so stripped before scanning: HTML comments, fenced
// code, inline code spans (the README shows `![](` as typed text).
const NON_RENDERED_RES = [/<!--[\s\S]*?-->/g, /^```[\s\S]*?^```/gm, /`[^`\n]*`/g];

// `![alt](url)` and `<img … src="url">` — the two image forms vsce rewrites.
const IMAGE_RES = [/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g, /<img\b[^>]*?\bsrc=["']([^"']+)["']/gi];

export function checkImageBase(markdown, base) {
  const match = BASE_RE.exec(base);
  if (!match) {
    throw new Error(
      `base must look like https://github.com/<owner>/<repo>/raw/<ref>/ — got ${base}`
    );
  }
  const repoPrefix = match[1];
  const rendered = NON_RENDERED_RES.reduce((text, re) => text.replace(re, ""), markdown);
  const urls = IMAGE_RES.flatMap((re) => [...rendered.matchAll(re)].map((m) => m[1]));
  const errors = [];
  let pinned = 0;
  for (const url of urls) {
    if (url.startsWith(base)) {
      pinned++;
    } else if (url.startsWith(repoPrefix)) {
      errors.push(`image not pinned to ${base}: ${url}`);
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      errors.push(`relative image left unrewritten: ${url}`);
    }
  }
  if (pinned === 0) {
    errors.push(`no image in the README points at ${base}`);
  }
  return { ok: errors.length === 0, pinned, errors };
}

function main() {
  const [vsixPath, base] = process.argv.slice(2);
  if (!vsixPath || !base) {
    console.error("usage: node scripts/verify-vsix-image-base.mjs <path-to-vsix> <base-url>");
    process.exit(2);
  }
  // vsce lowercases README.md to readme.md inside the archive.
  const readme = execFileSync("unzip", ["-p", vsixPath, "extension/readme.md"], {
    encoding: "utf8",
  });
  const result = checkImageBase(readme, base);
  if (!result.ok) {
    for (const e of result.errors) {
      console.error(`::error::verify-vsix-image-base: ${e}`);
    }
    process.exit(1);
  }
  console.log(`verify-vsix-image-base: OK — ${result.pinned} README images pinned to ${base}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
