// No job in publish.yml may restore a dependency cache (see that file's header).
//
// publish.yml runs only on a release tag, so a cache added back there would not
// show up on any PR.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const publishYml = fileURLToPath(new URL("../../.github/workflows/publish.yml", import.meta.url));

it("restores no dependency cache in any publish job", () => {
  const lines = readFileSync(publishYml, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#"));
  const setupNodeSteps = lines.filter((line) => /uses:\s*['"]?actions\/setup-node@/.test(line));

  // The only mention of a cache is each setup-node step opting out of its
  // automatic one. Matching the bare word also rejects `cache:` on any action
  // and an actions/cache step.
  expect(lines.filter((line) => /cache/i.test(line))).toEqual(
    setupNodeSteps.map(() => "package-manager-cache: false")
  );
});
