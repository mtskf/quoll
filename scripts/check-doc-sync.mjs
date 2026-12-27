#!/usr/bin/env node
// scripts/check-doc-sync.mjs
//
// Pin the `.claude/` docs to the code, by machine instead of by judgement — the
// third of the repo's local-only doc/code linters (siblings:
// check-todo-hygiene.mjs, check-stale-todo-markers.mjs). Two passes, both
// always run and reported, even when the other one fails:
//   1. MESSAGE NAMES — the names in CLAUDE.md's "Message protocol" bullet still
//      exist in protocol.ts.
//   2. DEAD LINKS — every relative Markdown link in the live docs points at
//      something on disk (see DEAD LINKS below).
//
// Why pass 1 exists: `.claude/CLAUDE.md` → "## Architecture invariants" →
// "**Message protocol**" enumerates specific security-sensitive message names
// (`open-external`, `open-link`, `image-write`) inline as a
// hand-maintained guardrail. When a message type is renamed or removed in
// src/shared/protocol.ts, nothing forces that prose to follow — a 2026-07-11
// audit found 5 of 7 such code-derived enumerations across CLAUDE.md had gone
// stale. This script fails when a message name the bullet still mentions no
// longer exists as a protocol message type, so the drift surfaces at
// `pnpm check:doc-sync` time rather than silently rotting.
//
// Why LOCAL-only (no CI equivalent): like both siblings, this reads files
// under `.claude/`, which is git-ignored and therefore ABSENT from CI
// checkouts. A GitHub Action would run against a missing file. So it ships as
// a tracked script under scripts/ plus a `pnpm check:doc-sync` entry, run
// locally. See CLAUDE.md § "Merging PRs" for why `.claude/` is out of git.
//
// ─────────────────────────────────────────────────────────────────────────
// THE MESSAGE-NAME CONTRACT — doc ⊆ code (deliberate direction; see below)
//
// Every message name the CLAUDE.md bullet enumerates MUST still exist as a
// message type in protocol.ts. Fail (exit 1) listing any orphaned name.
//
// Why NOT the reverse (code ⊆ doc, "every protocol message must appear in the
// bullet"): the bullet intentionally lists only the security-sensitive /
// non-negotiable messages, not all ~18 — it explicitly says "the message-type
// list lives there, don't duplicate it elsewhere". A full-enumeration equality
// would be immediately red and would force copying the entire union into the
// doc, defeating the bullet's design. doc ⊆ code is the meaningful,
// low-maintenance guard: it catches exactly the failure the originating TODO
// describes — a code rename silently orphaning stale guardrail prose.
//
// Reconciling the TODO's "add a fake message type … fails" wording: under
// doc ⊆ code, adding an *unrelated* message to protocol.ts does NOT fail (the
// bullet is not an exhaustive mirror — by design). The divergence this guard
// detects is a RENAME/REMOVAL of an *enumerated* name. Non-vacuity is verified
// by renaming an enumerated message in protocol.ts (e.g. `open-external` →
// `open-external-alt`) and watching this go red — the revert-check documented in
// the plan and the drift fixture in test/build/doc-sync.test.ts.
//
// ─────────────────────────────────────────────────────────────────────────
// EXTRACTION
//
// Code side (extractCodeMessageTypes): every message type declares its
// discriminant as a `type: "…"` field literal (`type: "document";`,
// `type: "open-external";`), and the two `build*Message` helpers repeat the
// same literals — dedup collapses those. `LintDiagnosticWire` (a sub-object,
// no `type:` field) and `Envelope` are correctly excluded. Direction is NOT
// split: the bullet does not distinguish host/webview, so the combined
// universe of valid names is what the guard needs.
//
// Doc side (extractDocMessageNames): from the single `- **Message protocol**`
// bullet, take backticked tokens matching lowercase kebab-case with at least
// one hyphen. That captures the enumerated names while excluding the path
// `src/shared/protocol.ts` (has `/` `.`) and the camelCase symbol
// `editSettledBarrier`. ACCEPTED LIMITATION: single-word message names
// (`document`/`theme`/`edit`/`ready`) are NOT checked — they are generic
// lifecycle primitives (not the security guardrail this bullet pins) and
// collide with ordinary English prose words, so requiring a hyphen removes the
// main false-positive risk. Every message the bullet is designed to call out
// is multi-word, so the guardrail's actual purpose is fully covered.
//
// Non-vacuity backstops (a broken regex must fail loud, never pass green):
//   - code set < 5 names  → exit 2 (the type: regex almost certainly broke)
//   - 0 doc names found    → exit 2 (the bullet was reworded past recognition)
//   - 0 relative links     → exit 2 (the link extraction broke)
//
// ─────────────────────────────────────────────────────────────────────────
// DEAD LINKS
//
// Moving a module or a doc rots every link to it, and nothing else notices.
// Covered: CLAUDE.md and every `.md` under the docs directory except
// EXCLUDED_DOCS. Each destination is resolved against its own file's directory.
//
// Links come from the Markdown syntax tree, not a regex, so link-shaped text in
// code spans and fenced code is never a link. Paths written AS code spans are
// not checked either. Anchors are not checked, only the path before the `#`.
// A `path:N` suffix is not stripped: no Markdown renderer resolves it, so
// `foo.ts:12` is dead unless a file of that name exists.
//
// Usage:
//   node scripts/check-doc-sync.mjs [protocol.ts] [CLAUDE.md] [docs-dir]
// Exit 0 = in sync, 1 = drift or dead links, 2 = unreadable file / extraction
// broke.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { parser, Table } from "@lezer/markdown";
import { decodeMarkdownDestination } from "../src/markdown/url-decode.ts";

export const DEFAULT_PROTOCOL = "src/shared/protocol.ts";
export const DEFAULT_CLAUDE_MD = ".claude/CLAUDE.md";
export const DEFAULT_DOCS_DIR = ".claude/docs";

// Past records, relative to the docs directory: they describe the tree as it was
// on their date, so their links are history and are not rewritten. Undated files
// beside them (a README, a template) are live docs and stay covered.
const EXCLUDED_DOCS = [
  /^TODO-archive\.md$/,
  /^TODO-audit-\d{4}-\d{2}-\d{2}\.md$/,
  /^review-\d{4}-\d{2}-\d{2}-[^/]+\.md$/,
  /^(?:security-audit|a11y-audit|a11y)\/\d{4}-\d{2}-\d{2}-[^/]+\.md$/,
];

// Minimum plausible size of the code-side message set. The real union is ~18;
// anything under this means the `type:` regex stopped matching (a reformat, a
// moved file) and the run must fail loud rather than pass vacuously.
const MIN_CODE_MESSAGE_TYPES = 5;

// A protocol message name on the wire: lowercase, digits, hyphens only.
const CODE_TYPE_RE = /\btype:\s*"([a-z][a-z0-9-]*)"/g;

// A backticked token counts as an enumerated MESSAGE NAME iff it is lowercase
// kebab-case with >= 1 hyphen (see the doc-side note above for why single-word
// tokens are deliberately out of scope).
const DOC_NAME_SHAPE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

/** Every message-type discriminant string declared in protocol.ts, deduped. */
export function extractCodeMessageTypes(protocolText) {
  const out = new Set();
  for (const m of protocolText.matchAll(CODE_TYPE_RE)) {
    out.add(m[1]);
  }
  return out;
}

/** The hyphenated message names enumerated in the "Message protocol" bullet,
 *  in first-seen order. Returns [] if the bullet cannot be located (the caller
 *  treats that as an extraction failure, not "nothing to check"). */
export function extractDocMessageNames(claudeMdText) {
  const lines = claudeMdText.split(/\r?\n/);
  // The bullet is a single physical line beginning `- **Message protocol**`.
  const bullet = lines.find((l) => /^- \*\*Message protocol\*\*/.test(l));
  if (bullet === undefined) {
    return [];
  }
  const names = [];
  for (const m of bullet.matchAll(/`([^`]+)`/g)) {
    const token = m[1];
    if (DOC_NAME_SHAPE.test(token) && !names.includes(token)) {
      names.push(token);
    }
  }
  return names;
}

/** Compare the two sides. `orphans` = enumerated doc names absent from the
 *  code set. `bulletFound` is false when the bullet could not be located. */
export function findDrift(protocolText, claudeMdText) {
  const codeTypes = extractCodeMessageTypes(protocolText);
  const bulletFound = /^- \*\*Message protocol\*\*/m.test(claudeMdText);
  const docNames = extractDocMessageNames(claudeMdText);
  const orphans = docNames.filter((n) => !codeTypes.has(n));
  return { orphans, docNames, codeCount: codeTypes.size, bulletFound };
}

// Table only, not the GFM bundle: its Autolink extension also puts URL nodes in
// link TEXT (`[pkg@1.2.3](https://…)`), where they read as destinations.
const markdownParser = parser.configure(Table);

/** Whether an href is a relative on-disk target. Schemes are listed rather than
 *  matched by shape, because `foo.ts:12` is shaped like one. The win32 rule
 *  covers `/x` as well as `C:/x` and `\\host`, on every platform. */
function isRelativePath(href) {
  return href !== "" && !/^(?:https?:|mailto:|#)/i.test(href) && !win32.isAbsolute(href);
}

/** Every relative link destination in a Markdown text (inline links, images and
 *  reference definitions), with its 1-based line. `target` is the destination as
 *  written, `path` the on-disk path it names. */
export function extractRelativeLinks(markdown) {
  const links = [];
  markdownParser.parse(markdown).iterate({
    enter(node) {
      // A URL node elsewhere is an `<https://…>` autolink, never a relative path.
      if (
        node.name !== "URL" ||
        !["Link", "Image", "LinkReference"].includes(node.node.parent.name)
      ) {
        return;
      }
      const target = markdown.slice(node.from, node.to);
      const href = decodeMarkdownDestination(target);
      if (isRelativePath(href)) {
        const line = markdown.slice(0, node.from).split("\n").length;
        links.push({ line, target, path: linkPath(href) });
      }
    },
  });
  return links;
}

/** The on-disk path an href names: fragment dropped, `%20` etc. decoded. */
function linkPath(href) {
  const path = href.split("#", 1)[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // a stray `%` is part of the name
  }
}

/** Check every relative link in CLAUDE.md and the live docs. */
export function findDeadLinks(claudeMdPath, docsDir) {
  const docs = readdirSync(docsDir, { recursive: true })
    .map((path) => path.split(sep).join("/"))
    .filter((path) => path.endsWith(".md") && !EXCLUDED_DOCS.some((re) => re.test(path)))
    .sort();
  const deadLinks = [];
  let linkCount = 0;
  for (const file of [claudeMdPath, ...docs.map((doc) => `${docsDir}/${doc}`)]) {
    for (const { line, target, path } of extractRelativeLinks(readFileSync(file, "utf8"))) {
      linkCount++;
      if (!existsSync(resolve(dirname(file), path))) {
        deadLinks.push({ file, line, target });
      }
    }
  }
  return { deadLinks, linkCount };
}

/** Pass 1. Prints its result and returns its exit code. */
function checkMessageNames(protocolPath, claudeMdPath) {
  let drift;
  try {
    drift = findDrift(readFileSync(protocolPath, "utf8"), readFileSync(claudeMdPath, "utf8"));
  } catch (err) {
    console.error(`check-doc-sync: cannot check message names: ${err.message}`);
    return 2;
  }
  const { orphans, docNames, codeCount, bulletFound } = drift;

  // Non-vacuity backstops — a broken extraction fails loud, never green.
  if (codeCount < MIN_CODE_MESSAGE_TYPES) {
    console.error(
      `check-doc-sync: only ${codeCount} message type(s) extracted from ${protocolPath} ` +
        `(expected ≥ ${MIN_CODE_MESSAGE_TYPES}). The \`type: "…"\` extraction likely broke — ` +
        "refusing to pass vacuously."
    );
    return 2;
  }
  if (!bulletFound) {
    console.error(
      `check-doc-sync: could not find the "- **Message protocol**" bullet in ${claudeMdPath}. ` +
        "The guardrail prose moved or was reworded — refusing to pass vacuously."
    );
    return 2;
  }
  if (docNames.length === 0) {
    console.error(
      `check-doc-sync: the "Message protocol" bullet in ${claudeMdPath} enumerates no message ` +
        "names (expected e.g. `open-external`). It was reworded past recognition — refusing to " +
        "pass vacuously."
    );
    return 2;
  }

  if (orphans.length === 0) {
    console.log(
      `check-doc-sync: ${docNames.length} enumerated message name(s) in ${claudeMdPath} ` +
        `all present in ${protocolPath} — OK`
    );
    return 0;
  }

  console.error(`check-doc-sync: ${orphans.length} stale message name(s) in ${claudeMdPath}\n`);
  for (const name of orphans) {
    console.error(`  ✗ \`${name}\` is enumerated in the "Message protocol" bullet but no`);
    console.error(`      \`type: "${name}"\` message exists in ${protocolPath}`);
  }
  console.error(
    "\nRemediation: a message type was renamed/removed in protocol.ts, orphaning the\n" +
      'CLAUDE.md guardrail prose. Update the "Message protocol" bullet to the current\n' +
      "name(s), then re-run this check."
  );
  return 1;
}

/** Pass 2. Prints its result and returns its exit code. */
function checkLinks(claudeMdPath, docsDir) {
  let result;
  try {
    result = findDeadLinks(claudeMdPath, docsDir);
  } catch (err) {
    console.error(`check-doc-sync: cannot check links: ${err.message}`);
    return 2;
  }
  const { deadLinks, linkCount } = result;

  if (linkCount === 0) {
    console.error(
      `check-doc-sync: no relative link found in ${claudeMdPath} or ${docsDir}. The link ` +
        "extraction likely broke — refusing to pass vacuously."
    );
    return 2;
  }
  if (deadLinks.length === 0) {
    console.log(`check-doc-sync: ${linkCount} relative link(s) all resolve — OK`);
    return 0;
  }

  console.error(`check-doc-sync: ${deadLinks.length} dead link(s) of ${linkCount} checked\n`);
  for (const { file, line, target } of deadLinks) {
    console.error(`  ✗ ${file}:${line} → ${target}`);
  }
  console.error("\nRemediation: point each link at the file's current path, or unlink it.");
  return 1;
}

function main() {
  const protocolPath = process.argv[2] ?? DEFAULT_PROTOCOL;
  const claudeMdPath = process.argv[3] ?? DEFAULT_CLAUDE_MD;
  const docsDir = process.argv[4] ?? DEFAULT_DOCS_DIR;
  const nameStatus = checkMessageNames(protocolPath, claudeMdPath);
  const linkStatus = checkLinks(claudeMdPath, docsDir);
  // Not process.exit(): it drops output still queued for a pipe, cutting the list.
  process.exitCode = Math.max(nameStatus, linkStatus);
}

// Only run main when invoked directly (not when imported by the test suite).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
