import { t } from "../../../l10n.js";
import { collectAtxHeadingSteps } from "../heading-scan.js";
import type { Steps } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// MD001-equivalent: heading levels must not jump by more than one. A document
// that goes h1 -> h3 (skipping h2) gets a warning on the h3 line. Setext
// headings (=== / ---) are out of scope (collectAtxHeadingSteps).
export const headingIncrement: LintRule = function* (ctx: LintContext): Steps<LintDiagnostic[]> {
  const headings = yield* collectAtxHeadingSteps(ctx.tree);

  const diagnostics: LintDiagnostic[] = [];
  let prevLevel = 0;
  for (const h of headings) {
    yield;
    if (prevLevel !== 0 && h.level > prevLevel + 1) {
      diagnostics.push({
        from: h.from,
        to: h.to,
        severity: "warning",
        code: "heading-increment",
        message: t(
          "Heading levels should increment by one: an h{0} is followed by an h{1} (expected h{2} or lower).",
          prevLevel,
          h.level,
          prevLevel + 1
        ),
      });
    }
    prevLevel = h.level;
  }
  return diagnostics;
};
