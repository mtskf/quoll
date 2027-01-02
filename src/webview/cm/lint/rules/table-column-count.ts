import { parseTable } from "../../../../markdown/table/index.js";
import { t } from "../../../l10n.js";
import { type Steps, walkTree } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// The two numbers always differ, so "1 cell" never meets "1 column".
function mismatchMessage(cells: number, columns: number): string {
  if (cells === 1) {
    return t(
      "Table row has {0} cell but the table defines {1} columns (per the delimiter row).",
      cells,
      columns
    );
  }
  if (columns === 1) {
    return t(
      "Table row has {0} cells but the table defines {1} column (per the delimiter row).",
      cells,
      columns
    );
  }
  return t(
    "Table row has {0} cells but the table defines {1} columns (per the delimiter row).",
    cells,
    columns
  );
}

// Flag a GFM table BODY row whose cell count differs from the delimiter row's.
// The table block widget renders each row's cells as-is: a short row leaves its
// trailing column(s) blank (so it looks plausibly correct), while an overflow row
// extends the grid with extra columns. Either way the row is ragged in source —
// this lint surfaces each mismatched row in the Problems panel, where a short
// row's defect is otherwise invisible in the rendered grid.
//
// A table is a Lezer `Table` node, as for the block widget, and its rows come from
// `parseTable` (the same pure GFM model the widget renders), so lint, render, and
// structural ops never drift on what a "table" or a "row" is. `parseTable` guarantees `header.cells.length === delimiter.cells.length`
// (it returns null otherwise — a header/delimiter mismatch is not a GFM table at
// all, so Lezer never forms a `Table` node for it either), so only BODY rows can be
// ragged in a parsed table; the header is compared implicitly via the delimiter.
//
// A pipeless line that follows a table with no blank separator is a LEGITIMATE
// 1-cell body row per GFM (spec §4.10, example 206) — NOT a Lezer overshoot to trim.
// It is counted like any row, so a genuinely ragged trailing line is correctly flagged.
//
// `parseTable` returns null for a `Table` node it cannot model (a blockquote-nested
// table whose continuation lines carry `>` markers); such nodes are skipped rather
// than mis-attributed. Advisory only (severity "warning", no autofix): a ragged row
// still renders, so it is a hygiene hint, not a write-blocking failure.
export const tableColumnCount: LintRule = function* (ctx: LintContext): Steps<LintDiagnostic[]> {
  const ranges: { from: number; to: number }[] = [];
  yield* walkTree(ctx.tree, (node) => {
    if (node.name !== "Table") {
      return undefined;
    }
    ranges.push({ from: node.from, to: node.to });
    return false; // GFM tables don't nest
  });
  const diagnostics: LintDiagnostic[] = [];
  for (const range of ranges) {
    yield;
    const table = parseTable(ctx.text, range.from, range.to);
    if (!table) {
      continue; // Table node parseTable cannot model (e.g. blockquote-nested)
    }
    const expected = table.delimiter.cells.length;
    for (const row of table.rows) {
      const actual = row.cells.length;
      if (actual !== expected) {
        diagnostics.push({
          from: row.from,
          to: row.to,
          severity: "warning",
          code: "table-column-count",
          message: mismatchMessage(actual, expected),
        });
      }
    }
  }
  return diagnostics;
};
