import { t } from "../../../l10n.js";
import { atxHeadingText } from "../../headings.js";
import { collectAtxHeadingSteps } from "../heading-scan.js";
import type { Steps } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// The text two headings are compared by: atxHeadingText with whitespace runs
// collapsed. This is TEXTUAL normalization only — inline markup (emphasis, links,
// code) is NOT resolved — so it is a heuristic for "the same heading"; the message
// below is hedged to match.
function comparableText(raw: string): string {
  return atxHeadingText(raw).replace(/[ \t]+/g, " ");
}

// MD024-equivalent: flag a heading whose text repeats an earlier heading's text.
// Repeated headings tend to collide as link anchors / TOC entries, so the SECOND
// and later occurrences are flagged (the first is canonical). Document-wide (not
// siblings-only) and case-sensitive. Setext headings (=== / ---) are out of scope,
// matching heading-increment.ts. Empty headings are ignored (no text to compare).
// The diagnostic range covers the whole heading node, so the underline is always
// visible. severity "warning": a likely-unintended repeat is more than cosmetic.
export const duplicateHeadingText: LintRule = function* (
  ctx: LintContext
): Steps<LintDiagnostic[]> {
  const seen = new Set<string>();
  const diagnostics: LintDiagnostic[] = [];
  for (const h of yield* collectAtxHeadingSteps(ctx.tree)) {
    yield;
    const text = comparableText(ctx.text.slice(h.from, h.to));
    if (text === "") {
      continue; // empty heading: nothing to compare
    }
    if (seen.has(text)) {
      diagnostics.push({
        from: h.from,
        to: h.to,
        severity: "warning",
        code: "duplicate-heading-text",
        message: t(
          'Duplicate heading text "{0}"; repeated headings can collide as link anchors.',
          text
        ),
      });
    } else {
      seen.add(text);
    }
  }
  return diagnostics;
};
