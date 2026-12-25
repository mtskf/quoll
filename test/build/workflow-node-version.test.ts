// Every setup-node step in .github/workflows must select the same Node version.
//
// CI on a PR runs only ci.yml. The publish jobs first run at a release and the
// Insiders canary runs weekly, so a job left behind by a Node bump would show up
// only there. This compares the steps with each other and names no version, so a
// bump that changes all of them needs no edit here.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const workflowsDir = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

/** One entry per setup-node step: `file:line` and the version it selects. */
function setupNodeSteps(): { at: string; version: string | undefined }[] {
  return readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => {
      const lines = readFileSync(`${workflowsDir}${file}`, "utf8").split(/\r?\n/);
      return lines.flatMap((line, i) => {
        if (!/^\s*(?:- )?uses: actions\/setup-node@/.test(line)) {
          return [];
        }
        // The step ends at the next list item, so a missing version stays
        // missing instead of borrowing the next step's.
        const rest = lines.slice(i + 1);
        const end = rest.findIndex((next) => /^\s*- /.test(next));
        const step = end === -1 ? rest : rest.slice(0, end);
        const version = step
          .map((next) => next.match(/^\s*node-version: '([^']+)'\s*$/)?.[1])
          .find((found) => found !== undefined);
        return [{ at: `${file}:${i + 1}`, version }];
      });
    });
}

it("selects one Node version in every workflow job", () => {
  const steps = setupNodeSteps();
  // ci.yml (2), publish.yml (3) and insiders-canary.yml (1). A pattern that
  // stopped matching would otherwise pass on an empty list.
  expect(steps.length).toBeGreaterThanOrEqual(6);
  const expected = steps[0]?.version;
  expect(expected).toBeDefined();
  expect(steps.filter((step) => step.version !== expected)).toEqual([]);
});
