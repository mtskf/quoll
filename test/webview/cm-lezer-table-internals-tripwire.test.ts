// @vitest-environment node
//
// The TABLE-DELIM arm mirrors @lezer/markdown's PRIVATE table internals, and
// package.json pins `@lezer/markdown: "1.8.3"` exactly (plus patches/@lezer__markdown@1.8.3.patch,
// whose hunks touch none of the table internals).
// A doc comment naming a version cannot stop a deliberate bump from changing the thing
// being mirrored, so this test asserts the mirrored facts against the INSTALLED dist and
// reds on drift. It is
// deliberately a source-text assertion: the internals are not exported, so there is no
// API to interrogate.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTableDelimiterShaped } from "../../src/webview/cm/structural-guard.js";

const require_ = createRequire(import.meta.url);
const distPath = require_.resolve("@lezer/markdown");
const dist = readFileSync(distPath, "utf8");
const esm = readFileSync(join(dirname(distPath), "index.js"), "utf8");

// The installed `delimiterLine`, read from the source so the oracle is the parser's own regex.
const delimiterLineOf = (text: string) => {
  const m = /^const delimiterLine = (\/.*\/);$/m.exec(text);
  expect(m).not.toBeNull();
  const literal = (m as RegExpExecArray)[1];
  return { literal, regex: new RegExp(literal.slice(1, -1)) };
};

describe("@lezer/markdown table internals the guard mirrors", () => {
  it("ships the same delimiterLine in both builds", () => {
    expect(delimiterLineOf(esm).literal).toBe(delimiterLineOf(dist).literal);
  });

  // The oracle is the installed regex itself (1.8.3 spells it linearly, so Quoll no longer
  // patches it). The prefixes cover both call sites: endLeaf's raw peeked line and
  // TableParser.nextLine's `line.pos`-onward text.
  it("answers like the installed delimiterLine regex on every short line", () => {
    const upstream = delimiterLineOf(dist).regex;
    const alphabet = [" ", "\t", ">", "|", ":", "-", "x", "\u00a0"];
    let lines = [""];
    let checked = 0;
    let delimiters = 0;
    const mismatches: string[] = [];
    for (let len = 0; len <= 5; len++) {
      for (const line of lines) {
        for (const prefix of ["", "   ", "> ", "\t> > "]) {
          const text = prefix + line;
          const want = upstream.test(text);
          if (isTableDelimiterShaped(text) !== want) {
            mismatches.push(text);
          }
          checked++;
          delimiters += want ? 1 : 0;
        }
      }
      lines = lines.flatMap((l) => alphabet.map((c) => l + c));
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBeGreaterThan(100_000);
    expect(delimiters).toBeGreaterThan(1_000);
  });

  it("rejects a long indented non-delimiter line in linear time", () => {
    // The 1.8.1 spelling took seconds here (quadratic backtracking on the indent).
    const text = `${" ".repeat(50_000)}plain prose`;
    const start = performance.now();
    expect(isTableDelimiterShaped(text)).toBe(false);
    expect(isTableDelimiterShaped(`${" ".repeat(50_000)}|---|`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("still applies that regex to the RAW peeked line in endLeaf", () => {
    // endLeaf tests `cx.peekLine()` raw while TableParser.nextLine tests
    // `line.text.slice(line.pos)`. `isTableDelimiterShaped` reads the raw line ONCE because the
    // regex's head (`(?:\s*>)*(?:\s*\|)?` in 1.8.3) absorbs the leading whitespace both call
    // sites differ by. The short-line test checks that against the installed regex; if it
    // goes red, re-derive how each site reads the line.
    expect(dist).toMatch(/let next = cx\.peekLine\(\);\s*\n\s*return delimiterLine\.test\(next\)/);
    expect(dist).toContain("delimiterLine.test(lineText = line.text.slice(line.pos))");
  });

  it("still counts cells with the parseRow loop the mirror reproduces", () => {
    expect(dist).toContain("if (!first || cellStart > -1)");
    expect(dist).toContain("esc = !esc && next == 92");
  });

  it("still starts hasPipe / parseRow at the container-content offset", () => {
    // The mirrors read the WHOLE raw line while the parser starts at `line.pos` /
    // `line.basePos` / `leaf.content`. Three cases, not one:
    //   1. WHITESPACE prefix — equivalent, because it holds no pipe and never opens a cell.
    //   2. CONTAINER-MARKER prefix (`> | b`) — NOT equivalent: 1 cell to the parser, 2 to
    //      the mirror. Carried by the fenced field's own `touchesStructural` container
    //      alternation (fenced-code-collapse.ts) firing on such a line first, a CROSS-ARM
    //      dependency spelled out in structural-guard.ts's TABLE-DELIM header ("Narrowing
    //      that alternation would make these mirrors unsound without touching them"). The
    //      bounded StateFields do not consult the mirrors on this path; they recompute the
    //      reparsed span (`boundedRebuildPlan`).
    //   3. The FOURTH assertion below — `endLeaf` measures the PEEKED line with the
    //      PRECEDING line's `basePos`, so a delimiter line LESS indented than its header is
    //      measured from an offset that is neither whitespace nor a container marker. No
    //      per-line mirror can reproduce that, which is why the guard retreats to PRESENCE
    //      on a delimiter-shaped line instead of comparing it.
    // Pin the call sites so a future upstream change to those offsets is a red, not a
    // silent divergence (Codex rev.2, Confidence 87).
    expect(dist).toContain("hasPipe(leaf.content, 0)");
    expect(dist).toContain("hasPipe(line.text, line.basePos)");
    expect(dist).toContain("parseRow(cx, line.text, line.pos, content, cx.lineStart)");
    expect(dist).toContain(
      "parseRow(cx, line.text, line.basePos) == parseRow(cx, next, line.basePos)"
    );
  });

  it("resolves to the version the mirrors were derived from", () => {
    // ⚠️ `require("@lezer/markdown/package.json")` throws ERR_PACKAGE_PATH_NOT_EXPORTED —
    // the package's `exports` map does not expose it (measured, 2026-09-05). Read it off
    // the resolved dist path instead. `require_.resolve` returns dist/index.cjs, so the
    // manifest is two levels up.
    const manifest = JSON.parse(
      readFileSync(join(dirname(distPath), "..", "package.json"), "utf8")
    ) as { version: string };
    // The mirrors were re-checked against 1.8.3 (first derived from 1.6.4, re-derived from 1.8.1). A bump is not forbidden, but it must be a
    // CONSCIOUS edit here — the four assertions above are what actually check the
    // behaviour, and this line is what makes an unnoticed bump visible in the diff.
    expect(manifest.version).toBe("1.8.3");
  });
});

describe("the fenced-code field keeps its own narrower guard", () => {
  const guardSrc = readFileSync(
    new URL("../../src/webview/cm/structural-guard.ts", import.meta.url),
    "utf8"
  );
  const fencedSrc = readFileSync(
    new URL("../../src/webview/cm/fenced-code/fenced-code-collapse.ts", import.meta.url),
    "utf8"
  );

  it("imports only the frontier term and the table-shape arm, never the shared structural guard", () => {
    // The fenced field composes the shared frontier predicate (`frontierIncomplete`) with
    // its OWN structural predicate (`fencedCollapseSpec.docChangePlan`), so its import from
    // the shared guard must name only `frontierIncomplete` and the table-shape arm: importing
    // `boundedRebuildPlan` would change its in-fence hot path's admission without a decision
    // to adopt the reparsed span there.
    // ⚠️ Assert the IMPORT FORM, not the bare path: the file also carries the literal
    // `../structural-guard.js` inside a COMMENT, so a bare-path match reads a comment. That
    // is the mirror image of the vacuous-grep trap in docs/LEARNING.md (a comment literal
    // satisfying a source contract).
    const imports = [
      ...fencedSrc.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from "\.\.\/structural-guard\.js"/g
      ),
    ].map((m) => m[1].trim());
    // `tableRowShapeChanged` is allowed: the field applies it only to TOP-LEVEL edits
    // (`topLevelBoundaryRisk`), so in-fence typing stays bounded.
    expect(imports).toEqual(["frontierIncomplete, tableRowShapeChanged"]);
  });

  it("keeps an ATX / Setext / underscore-free regex; the shared guard has no line regex at all", () => {
    // The retired shared guard carried an ATX, an underscore and a Setext alternation; the
    // fenced one must have none of that, or its in-fence hot path is gone. Since PERF-01 the
    // shared admission reads structure off the tree, so no `STRUCTURAL` regex may come back
    // there as a second mechanism.
    const fencedRe = /const STRUCTURAL =\s*\n\s*(\/.*\/i);/.exec(fencedSrc)?.[1] ?? "";
    expect(fencedRe).not.toBe("");
    expect(fencedRe).not.toContain("#{1,6}");
    expect(fencedRe).not.toContain("=+");
    expect(fencedRe).not.toContain("_[ \\t]*");
    expect(guardSrc).not.toMatch(/const STRUCTURAL\b/);
  });
});
