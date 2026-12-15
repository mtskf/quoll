// Pins the contract of insiders-canary.yml, the weekly run of the suite against
// VS Code Insiders.
//
// Three properties carry the design, and nothing GitHub checks enforces any of
// them:
//
//  1. NEVER GATES A PR. The canary exists to see upstream breakage weeks before
//     it reaches stable; a red Insiders build is news about VS Code, not about
//     the PR. So the workflow is reachable from `schedule` + `workflow_dispatch`
//     only — a `pull_request` / `push` trigger would turn it into a required-
//     looking check that goes red for reasons no PR can fix.
//  2. THE E2E HOST IS INSIDERS. The launcher keeps its 1.94.0 pin unless
//     QUOLL_E2E_VSCODE_VERSION is set; if the E2E step lost that env, the
//     canary would silently re-run the pinned suite and stay green forever.
//  3. THE SUITES ACTUALLY RUN, AND A FAILURE TURNS THE RUN RED. The step list
//     is pinned in order (build before E2E, Playwright before the browser
//     suite), and no step may carry `if:` or `continue-on-error:` — either
//     could leave a green run that skipped or tolerated the Insiders tests.
//
// It also pins the weekly cron, a read-only token (no job-level override), and
// that `.vscode-test` is not cached across runs: Insiders changes daily, so a
// weekly restore would almost always be re-downloaded anyway, and the pinned
// key in ci.yml is not the place to park an Insiders build.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VSCODE_VERSION_ENV } from "../extension/launch";
import { indentOf } from "./workflow-run-script";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");

const canaryPath = ".github/workflows/insiders-canary.yml";

// Comments are stripped so the header's prose (which names `pull_request` and
// `.vscode-test` while explaining why they are absent) cannot satisfy or trip
// an assertion about the wiring.
function stripComments(yaml: string): string {
  return yaml
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"))
    .map((line) => line.replace(/\s+#.*$/, ""))
    .join("\n");
}

function topLevelBlock(yaml: string, key: string): string {
  const lines = yaml.split("\n");
  const start = lines.indexOf(`${key}:`);
  if (start === -1) {
    throw new Error(`top-level key not found in ${canaryPath}: ${key}`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\S/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

function stepBlock(yaml: string, name: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start === -1) {
    throw new Error(`step not found in ${canaryPath}: ${name}`);
  }
  // The step ends at the next line indented no deeper than its `- ` marker:
  // the next step, or a dedent back to job scope. Stopping only at the next
  // `- ` entry would let a job-level block after the LAST step read as part
  // of it.
  const indent = indentOf(lines[start]);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() !== "" && indentOf(line) <= indent);
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join("\n");
}

// These assertions read lines, not a YAML tree, so they hold only for the one
// spelling the file uses. YAML has others for the same mapping — a quoted key
// (`'permissions': …`) or a flow mapping (`- { cron: … }`) — that a line match
// would not see. Rather than chase each, reject them: outside `run: |` bodies,
// every line must be a plain unquoted key (optionally a list item) and nothing
// may open a flow collection except a `${{ … }}` expression. Same fail-closed
// stance as ci-concurrency-group.test.ts's reader.
function nonCanonicalLines(yaml: string): string[] {
  const bad: string[] = [];
  let blockIndent = -1;
  for (const line of yaml.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    if (blockIndent >= 0 && indentOf(line) > blockIndent) {
      continue;
    }
    blockIndent = -1;
    const plainKey = /^ *(?:- )?[A-Za-z][A-Za-z0-9_-]*:(?: .*)?$/.test(line);
    const flow = /[{[]/.test(line.replace(/\$\{\{.*?\}\}/g, ""));
    if (!plainKey || flow) {
      bad.push(line);
    }
    if (/:\s*[|>][-+]?$/.test(line)) {
      blockIndent = indentOf(line);
    }
  }
  return bad;
}

const canary = stripComments(read(canaryPath));
const ci = stripComments(read(".github/workflows/ci.yml"));

const E2E_STEP = "E2E tests against VS Code Insiders (xvfb-run)";

// Every step of the one job, in order: each `- ` entry at step indent, by its
// `name:` (or `uses:` for the unnamed setup actions, ref stripped). Any other
// first key — an unnamed `- run: exit 1` — is kept verbatim, so it changes the
// list rather than slipping past it. The exact list is the contract: a
// reorder (E2E before build), a dropped prerequisite, or an extra step all
// change it.
function stepIds(yaml: string): string[] {
  return yaml
    .split("\n")
    .filter((line) => /^ {6}- /.test(line))
    .map((line) => {
      const entry = line.trim();
      const uses = /^- uses: ([^@\s]+)@/.exec(entry);
      if (uses) {
        return uses[1];
      }
      return entry.startsWith("- name: ") ? entry.slice("- name: ".length) : entry;
    });
}

describe("insiders canary is written in the one spelling these checks read", () => {
  it("uses no quoted keys and no flow collections", () => {
    expect(nonCanonicalLines(canary)).toEqual([]);
  });
});

describe("insiders canary never gates a PR", () => {
  it("runs on schedule + workflow_dispatch and nothing else", () => {
    // An allowlist, not a denylist of push / pull_request: any other trigger
    // (pull_request_target, workflow_run, merge_group) would attach the canary
    // to branch activity just the same.
    const triggers = topLevelBlock(canary, "on");
    const triggerKeys = triggers
      .split("\n")
      .filter((line) => /^ {2}\S/.test(line))
      .map((line) => line.trim());
    expect(triggerKeys).toEqual(["schedule:", "workflow_dispatch:"]);
    // Exactly one cron, exactly this one (Wednesdays 05:43 UTC — Actions
    // schedules are UTC unless a `timezone:` is given, and none may be).
    const crons = triggers.split("\n").filter((line) => /^\s+- cron: /.test(line));
    expect(crons.map((line) => line.trim())).toEqual(["- cron: '43 5 * * 3'"]);
    expect(triggers).not.toMatch(/timezone:/);
  });

  it("grants the workflow token no write scope", () => {
    expect(topLevelBlock(canary, "permissions").trim()).toBe("contents: read");
    // A job-level `permissions:` would override the top-level block for the job.
    const permissionKeys = canary.split("\n").filter((line) => /^\s*permissions:/.test(line));
    expect(permissionKeys).toEqual(["permissions:"]);
  });
});

describe("insiders canary runs the E2E host on Insiders", () => {
  it("sets the launcher override to insiders on the E2E step", () => {
    const step = stepBlock(canary, E2E_STEP);
    // A child of the step's own `env:` mapping: the env key two spaces past
    // the `- ` marker, the variable two spaces past that.
    expect(step).toMatch(
      new RegExp(`^ {8}env:\\n {10}${VSCODE_VERSION_ENV}: insiders$`, "m")
    );
    expect(step).toMatch(/^\s+run: xvfb-run -a pnpm test:e2e:run$/m);
  });

  it("sets the override nowhere else in the file", () => {
    // Scoped to the E2E step on purpose: unit and browser suites never spawn a
    // VS Code host, so a workflow-level env would only blur which step the
    // override is for.
    const hits = canary.split("\n").filter((line) => line.includes(VSCODE_VERSION_ENV));
    expect(hits).toHaveLength(1);
  });

  it("runs every suite, in order, after its prerequisites", () => {
    expect(stepIds(canary)).toEqual([
      "actions/checkout",
      "pnpm/action-setup",
      "actions/setup-node",
      "Install deps",
      "Unit tests",
      "Resolve Playwright version",
      "Cache Playwright browsers",
      "Install Playwright chromium",
      "Browser tests (@vitest/browser chromium)",
      "Build (host + webview via esbuild)",
      E2E_STEP,
    ]);
    // Each one-line command, pinned per step, so a step cannot keep its name
    // and lose its work (`run: true` in place of the Playwright install would
    // leave a cold runner with no browser). test:e2e:run only compiles the
    // launcher; the host loads dist/, which the Build step produces.
    const oneLineRuns = Object.fromEntries(
      [
        "Install deps",
        "Unit tests",
        "Install Playwright chromium",
        "Browser tests (@vitest/browser chromium)",
        "Build (host + webview via esbuild)",
        E2E_STEP,
      ].map((name) => [name, /^\s+run: (.*)$/m.exec(stepBlock(canary, name))?.[1]])
    );
    expect(oneLineRuns).toEqual({
      "Install deps": "pnpm install --frozen-lockfile",
      "Unit tests": "pnpm test:unit",
      "Install Playwright chromium": "pnpm exec playwright install --with-deps chromium",
      "Browser tests (@vitest/browser chromium)": "pnpm test:browser",
      "Build (host + webview via esbuild)": "pnpm build",
      [E2E_STEP]: "xvfb-run -a pnpm test:e2e:run",
    });
  });

  it("lets no step be skipped or have its failure tolerated", () => {
    expect(canary).not.toMatch(/^\s*(?:- )?(?:if|continue-on-error):/m);
  });

  it("does not cache the rolling Insiders download", () => {
    expect(canary).not.toMatch(/\.vscode-test|vscode-test-/);
  });
});

describe("ci.yml keeps the pinned E2E host", () => {
  it("never sets the launcher override", () => {
    // ci.yml's `.vscode-test` cache key is grepped from the pinned constant in
    // launch.ts; an override there would run a different host under that key.
    expect(ci).not.toContain(VSCODE_VERSION_ENV);
  });
});
