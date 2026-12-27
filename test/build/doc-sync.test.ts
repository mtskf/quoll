// Non-vacuity pins for scripts/check-doc-sync.mjs.
//
// The linter enforces doc ⊆ code: every message name enumerated in
// CLAUDE.md's "Message protocol" bullet must still exist as a `type: "…"`
// message in src/shared/protocol.ts. These tests feed the PURE extraction /
// diff functions in-memory fixtures and assert both a clean baseline and a
// planted-drift case are caught — plus that doc-side extraction excludes
// non-message backtick tokens (paths, camelCase symbols).
//
// The dead-link pass is pinned further down against a temporary docs tree,
// because whether a link resolves is a question about files on disk.
//
// Why fixtures (never the real .claude/CLAUDE.md or protocol.ts): CLAUDE.md
// lives under `.claude/`, which is git-ignored and absent from CI checkouts,
// so reading it here would fail in CI. "Passes on current tree" is pinned
// separately by the local `pnpm check:doc-sync` run, not by this suite.
//
// The .mjs import below is untyped, so it carries a line-scoped
// `@ts-expect-error`; everything this file itself authors stays checked by
// `test/build/tsconfig.json` under `pnpm compile`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Namespace import so the module specifier — where TS7016 is reported — stays on
// the same line as the directive; a named import wide enough for all three
// bindings wraps and leaves the suppression unused (see theme-palettes.test.ts).
// @ts-expect-error — plain .mjs with no bundled types; vitest transpiles it.
import * as docSync from "../../scripts/check-doc-sync.mjs";

const { extractCodeMessageTypes, extractDocMessageNames, findDeadLinks, findDrift } = docSync;

// A minimal protocol.ts shaped like the real one: message types declare their
// discriminant via a `type: "…"` field; a builder repeats a literal (dedup);
// LintDiagnosticWire is a `type`-less sub-object that must be excluded.
const PROTOCOL = `export type DocumentMessage = Envelope & { type: "document"; content: string };
export type OpenExternalMessage = Envelope & { type: "open-external"; href: string };
export type OpenLinkMessage = Envelope & { type: "open-link"; href: string };
export type ImageWriteMessage = Envelope & { type: "image-write"; data: string };
export function buildSwitchToTextMessage() {
  return { protocol: 1, type: "switch-to-text" };
}
export type SwitchToTextMessage = Envelope & { type: "switch-to-text" };
export type LintDiagnosticWire = { startLine: number; severity: "warning" | "info" };
`;

// The guardrail bullet, verbatim shape: enumerates message names in backticks
// alongside a path and a camelCase symbol that must NOT be read as messages.
const CLAUDE_MD = `## Architecture invariants

- **Message protocol**: one versioned envelope in \`src/shared/protocol.ts\`. Non-negotiables: \`open-external\` / \`open-link\` / \`image-write\` are re-validated host-side, with handoff deferred behind the \`editSettledBarrier\`. Mechanics: §6.
- **Security gates**: unrelated bullet.
`;

describe("check-doc-sync — code-side extraction", () => {
  it('pulls every `type: "…"` discriminant and dedupes builder repeats', () => {
    const types = extractCodeMessageTypes(PROTOCOL);
    expect([...types].sort()).toEqual([
      "document",
      "image-write",
      "open-external",
      "open-link",
      "switch-to-text",
    ]);
  });

  it("excludes a `type`-less sub-object (LintDiagnosticWire)", () => {
    const types = extractCodeMessageTypes(PROTOCOL);
    // startLine/severity fields carry no discriminant literal, so nothing leaks.
    expect(types.has("warning")).toBe(false);
    expect(types.has("info")).toBe(false);
  });
});

describe("check-doc-sync — doc-side extraction", () => {
  it("keeps only hyphenated message names, dropping path / camelCase tokens", () => {
    expect(extractDocMessageNames(CLAUDE_MD)).toEqual([
      "open-external",
      "open-link",
      "image-write",
    ]);
  });

  it.each([
    "- **Message protocol**: ",
    "- **Message protocol**: see `src/shared/protocol.ts` and `editSettledBarrier`.",
  ])("returns no names for an empty or unrecognizable list: %s", (bullet) => {
    const { docNames, bulletFound } = findDrift(PROTOCOL, bullet);
    expect(bulletFound).toBe(true);
    expect(docNames).toEqual([]);
  });

  it("returns [] when the Message protocol bullet is absent", () => {
    expect(extractDocMessageNames("## Nothing here\n\n- **Other**: text.\n")).toEqual([]);
  });
});

describe("check-doc-sync — drift contract (doc ⊆ code)", () => {
  it("clean baseline: every enumerated name exists in code → no orphans", () => {
    const { orphans, docNames, bulletFound } = findDrift(PROTOCOL, CLAUDE_MD);
    expect(bulletFound).toBe(true);
    expect(docNames).toEqual(["open-external", "open-link", "image-write"]);
    expect(orphans).toEqual([]);
  });

  it("planted drift: a renamed code type orphans the doc reference", () => {
    // Simulate `open-external` renamed away in protocol.ts; the bullet still
    // mentions it → it must be reported as stale. The new name stays all-lowercase
    // so the orphan arises purely from `open-external` disappearing, not from the
    // code-side charclass rejecting an uppercase char.
    const renamed = PROTOCOL.replace('type: "open-external"', 'type: "open-external-alt"');
    const { orphans } = findDrift(renamed, CLAUDE_MD);
    expect(orphans).toEqual(["open-external"]);
  });

  it("an unrelated extra code message does NOT orphan anything (bullet is not exhaustive)", () => {
    const extra = `${PROTOCOL}export type FakeMsg = { type: "fake-msg" };\n`;
    const { orphans } = findDrift(extra, CLAUDE_MD);
    expect(orphans).toEqual([]);
  });
});

// The message-name backstops exit 2 rather than pass green when extraction
// breaks. The command-line cases below pin the exit status; these pin the
// DECISION INPUTS (codeCount, bulletFound) that findDrift exports, so a regressed
// threshold / bullet-detection cannot silently start passing.
describe("check-doc-sync — backstop decision inputs", () => {
  it("codeCount falls below the exit-2 floor when the type regex extracts nothing", () => {
    const { codeCount } = findDrift("no message types here", CLAUDE_MD);
    expect(codeCount).toBe(0);
    expect(codeCount).toBeLessThan(5);
  });

  it("bulletFound is false when the Message protocol bullet is absent", () => {
    const { bulletFound } = findDrift(PROTOCOL, "## Nothing\n\n- **Other**: text.\n");
    expect(bulletFound).toBe(false);
  });
});

const SCRIPT = fileURLToPath(new URL("../../scripts/check-doc-sync.mjs", import.meta.url));

describe("check-doc-sync — dead relative links", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "quoll-doc-sync-"));
    write(".claude/CLAUDE.md", CLAUDE_MD);
    write(".claude/docs/SPEC.md", "# Spec\n");
    write("src/foo.ts", "");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, text: string) {
    const abs = join(root, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }

  function check() {
    return findDeadLinks(join(root, ".claude/CLAUDE.md"), join(root, ".claude/docs"));
  }

  /** Dead links as `file:line target`, with file relative to the fixture root. */
  function dead(): string[] {
    const { deadLinks } = check();
    return deadLinks.map(
      (d: { file: string; line: number; target: string }) =>
        `${d.file
          .slice(root.length + 1)
          .split(sep)
          .join("/")}:${d.line} ${d.target}`
    );
  }

  it("reports every dead link across CLAUDE.md and nested docs in one run", () => {
    write(".claude/CLAUDE.md", `${CLAUDE_MD}\n[gone](docs/GONE.md)\n`);
    write(".claude/docs/SPEC.md", "# Spec\n\n[a](../../src/a.ts) and [b](b.md)\n\n![c](c.png)\n");
    write(".claude/docs/learning/x.md", "| h |\n| --- |\n| [d](../d.md) |\n\n[ref]: ./e.md\n");
    expect(dead()).toEqual([
      ".claude/CLAUDE.md:6 docs/GONE.md",
      ".claude/docs/SPEC.md:3 ../../src/a.ts",
      ".claude/docs/SPEC.md:3 b.md",
      ".claude/docs/SPEC.md:5 c.png",
      ".claude/docs/learning/x.md:3 ../d.md",
      ".claude/docs/learning/x.md:5 ./e.md",
    ]);
  });

  // linkCount separates "checked and found" from "never looked at".
  it.each([
    ["a file", "[x](../../src/foo.ts)"],
    ["a directory", "[x](../../src/)"],
    ["a path#fragment", "[x](../../src/foo.ts#L3)"],
    ["a percent-encoded name", "[x](with%20space.md)"],
    ["an angle-bracketed name", "[x](<with space.md>)"],
    ["backslash-escaped punctuation", "[x](foo\\(1\\).md)"],
    ["character references", "[x](foo&#40;1&#41;.md)"],
  ])("resolves %s", (_name, markdown) => {
    write(".claude/docs/with space.md", "");
    write(".claude/docs/foo(1).md", "");
    write(".claude/docs/SPEC.md", `${markdown}\n`);
    expect(check()).toEqual({ deadLinks: [], linkCount: 1 });
  });

  const NOT_CHECKED = [
    ["a bare fragment", "[x](#heading)"],
    ["an encoded fragment", "[x](&#35;heading)"],
    ["a web URL", "[x](https://example.com/a.md)"],
    ["a mail address", "[x](mailto:a@example.com)"],
    ["an absolute path", "[x](/nowhere/a.md)"],
    ["a percent-encoded absolute path", "[x](%2Fnowhere/a.md)"],
    ["a Windows drive path", "[x](C:/nowhere/a.md)"],
    ["a percent-encoded Windows drive path", "[x](C%3A/nowhere/a.md)"],
    ["a Windows network path", "[x](\\\\\\\\server\\\\a.md)"],
    ["a code span", "`[x](gone.md)`"],
    ["a fenced block", "```md\n[x](gone.md)\n```"],
    ["a host name as link text", "[www.example.com](https://www.example.com)"],
    ["a mail address as link text", "[a@example.com](mailto:a@example.com)"],
    ["a package version as link text", "[pkg@1.2.3](https://example.com)"],
  ];

  it.each(NOT_CHECKED)("does not count %s as a relative link", (_name, markdown) => {
    write(".claude/docs/SPEC.md", `${markdown}\n`);
    expect(check()).toEqual({ deadLinks: [], linkCount: 0 });
  });

  it("checks the path part of a path#fragment link", () => {
    write(".claude/docs/SPEC.md", "[x](gone.md#part)\n");
    expect(dead()).toEqual([".claude/docs/SPEC.md:1 gone.md#part"]);
  });

  it("prints a dead destination in its source spelling", () => {
    write(".claude/docs/SPEC.md", "[x](<gone&#40;1&#41;.md>)\n");
    expect(dead()).toEqual([".claude/docs/SPEC.md:1 <gone&#40;1&#41;.md>"]);
  });

  it("looks a path:N destination up as written, with or without a leading ./", () => {
    // foo.ts exists next to the doc; foo.ts:12 does not.
    write(".claude/docs/foo.ts", "");
    write(".claude/docs/SPEC.md", "[x](./foo.ts:12)\n[y](foo.ts:12)\n[z](./foo.ts)\n");
    expect(dead()).toEqual([
      ".claude/docs/SPEC.md:1 ./foo.ts:12",
      ".claude/docs/SPEC.md:2 foo.ts:12",
    ]);
  });

  it("skips past records but covers the live docs beside them", () => {
    for (const record of [
      "TODO-archive.md",
      "TODO-audit-2026-01-02.md",
      "review-2026-01-02-scope.md",
      "security-audit/2026-01-02-scope.md",
      "a11y/2026-01-02-scope.md",
      "a11y-audit/2026-01-02-scope.md",
    ]) {
      write(`.claude/docs/${record}`, "[x](gone.md)\n");
    }
    expect(dead()).toEqual([]);

    write(".claude/docs/security-audit/README.md", "[x](gone.md)\n");
    write(".claude/docs/TODO.md", "[x](gone.md)\n");
    expect(dead()).toEqual([
      ".claude/docs/TODO.md:1 gone.md",
      ".claude/docs/security-audit/README.md:1 gone.md",
    ]);
  });

  describe("command line", () => {
    function run(...args: string[]) {
      write("src/shared/protocol.ts", PROTOCOL);
      return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: "utf8" });
    }

    it("exits 1 on a dead link alone, in the docs directory it was given", () => {
      write("other/A.md", "[x](gone.md)\n");
      const { status, stderr } = run("src/shared/protocol.ts", ".claude/CLAUDE.md", "other");
      expect(status).toBe(1);
      expect(stderr).toContain("other/A.md:1 → gone.md");
    });

    it("exits 1 listing stale message names and dead links together", () => {
      write(".claude/CLAUDE.md", CLAUDE_MD.replace("open-link", "open-gone"));
      write(".claude/docs/SPEC.md", "[a](a.md)\n\n[b](b.md)\n");
      const { status, stderr } = run();
      expect(status).toBe(1);
      expect(stderr).toContain("`open-gone`");
      expect(stderr).toContain(".claude/docs/SPEC.md:1 → a.md");
      expect(stderr).toContain(".claude/docs/SPEC.md:3 → b.md");
    });

    // Needs a POSIX shell for the late reader.
    it.skipIf(process.platform === "win32")(
      "prints the whole list even when the pipe is read late",
      () => {
        // More than a pipe buffer holds, so an exit that does not wait loses lines.
        const count = 5_000;
        const links = Array.from({ length: count }, (_, i) => `[x](gone-${i}.md)\n`);
        write("src/shared/protocol.ts", PROTOCOL);
        write(".claude/docs/SPEC.md", links.join(""));
        const { stdout } = spawnSync(
          "sh",
          ["-c", '"$0" "$1" 2>&1 | (sleep 1; cat)', process.execPath, SCRIPT],
          { cwd: root, encoding: "utf8" }
        );
        expect(stdout.split(" → gone-").length - 1).toBe(count);
        expect(stdout).toContain("Remediation: point each link");
      }
    );

    it("exits 0 when names and links are all in sync", () => {
      write(".claude/docs/SPEC.md", "[a](../../src/foo.ts)\n");
      const { status, stderr } = run();
      expect(stderr).toBe("");
      expect(status).toBe(0);
    });

    it("exits 2 when no relative link is found, still listing stale names", () => {
      write(".claude/CLAUDE.md", CLAUDE_MD.replace("open-link", "open-gone"));
      write(".claude/docs/SPEC.md", NOT_CHECKED.map(([, markdown]) => markdown).join("\n\n"));
      const { status, stderr } = run();
      expect(status).toBe(2);
      expect(stderr).toContain("`open-gone`");
    });

    it("exits 2 when protocol.ts cannot be read, still listing dead links", () => {
      write(".claude/docs/SPEC.md", "[x](gone.md)\n");
      const { status, stderr } = run("missing.ts");
      expect(status).toBe(2);
      expect(stderr).toContain("cannot check message names");
      expect(stderr).toContain("missing.ts");
      expect(stderr).toContain(".claude/docs/SPEC.md:1 → gone.md");
    });

    it("exits 2 when the docs directory cannot be read, still listing stale names", () => {
      write(".claude/CLAUDE.md", CLAUDE_MD.replace("open-link", "open-gone"));
      const { status, stderr } = run("src/shared/protocol.ts", ".claude/CLAUDE.md", "missing-dir");
      expect(status).toBe(2);
      expect(stderr).toContain("cannot check links");
      expect(stderr).toContain("missing-dir");
      expect(stderr).toContain("`open-gone`");
    });

    it("exits 2 when the message bullet is missing, still listing dead links", () => {
      write(".claude/CLAUDE.md", "# No bullet\n");
      write(".claude/docs/SPEC.md", "[a](a.md)\n");
      const { status, stderr } = run();
      expect(status).toBe(2);
      expect(stderr).toContain(".claude/docs/SPEC.md:1 → a.md");
    });
  });
});
