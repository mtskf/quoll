// Executes publish.yml's two release gates — "tag is reachable from main" and
// "tag matches package.json version" — against throwaway git repos.
//
// publish-workflow-sbom-config.test.ts pins the job's SHAPE only: deleting
// either gate's check, or its `exit 1`, keeps that suite green while a `v*` tag
// on an unreviewed commit (or a stale package.json) would publish live. This
// file runs the gates' real `run:` text, sliced out of the workflow, so the
// failure paths are behaviour, not prose. The shell is never copied into the
// test — an edit to the workflow is what this suite executes.
//
// Extraction is the same line scan the sibling workflow suites use (no YAML
// parser dependency); moving to a parser is the "Verify the release workflows'
// gating shape by PARSING the YAML" TODO entry's scope.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workflowPath = ".github/workflows/publish.yml";
const workflow = readFileSync(
  fileURLToPath(new URL(`../../${workflowPath}`, import.meta.url)),
  "utf8"
);

const REACHABILITY_STEP = "Verify tag is reachable from main (release gate)";
const VERSION_STEP = "Verify tag matches package.json version";

function buildJob(yaml: string): string[] {
  const lines = yaml.split("\n");
  const start = lines.indexOf("  build:");
  if (start === -1) {
    throw new Error(`build job not found in ${workflowPath}`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

const indentOf = (line: string) => line.length - line.trimStart().length;

// The body of the step's `run: |` block scalar, dedented: every following line
// that is blank or indented deeper than the `run:` key.
function runScript(block: string[], name: string): string {
  const start = block.findIndex((line) => line.trim() === "run: |");
  if (start === -1) {
    throw new Error(`no \`run: |\` block in step: ${name}`);
  }
  const keyIndent = indentOf(block[start]);
  const body: string[] = [];
  for (const line of block.slice(start + 1)) {
    if (line.trim() !== "" && indentOf(line) <= keyIndent) {
      break;
    }
    body.push(line);
  }
  while (body.length > 0 && body[body.length - 1].trim() === "") {
    body.pop();
  }
  const bodyIndent = Math.min(...body.filter((l) => l.trim() !== "").map(indentOf));
  const script = body.map((line) => line.slice(bodyIndent)).join("\n");
  if (script.trim() === "") {
    throw new Error(`empty \`run:\` block in step: ${name}`);
  }
  return `${script}\n`;
}

// The step's `env:` mapping, each value a single `${{ github.<key> }}`
// expression, resolved against the fixture's github context. Reading the
// mapping from the workflow (rather than hard-coding TAGGED_SHA / REF_NAME)
// keeps a renamed variable or a re-pointed context from slipping past.
function stepEnv(
  block: string[],
  name: string,
  github: Record<string, string>
): Record<string, string> {
  const start = block.findIndex((line) => line.trim() === "env:");
  if (start === -1) {
    throw new Error(`no \`env:\` in step: ${name}`);
  }
  const keyIndent = indentOf(block[start]);
  const env: Record<string, string> = {};
  for (const line of block.slice(start + 1)) {
    if (line.trim() === "") {
      continue;
    }
    if (indentOf(line) <= keyIndent) {
      break;
    }
    const match = /^\s*([A-Z_][A-Z0-9_]*):\s*\$\{\{\s*github\.([a-z_]+)\s*\}\}\s*$/.exec(line);
    if (!match) {
      throw new Error(`unsupported env entry in step ${name}: ${line.trim()}`);
    }
    const value = github[match[2]];
    if (value === undefined) {
      throw new Error(`fixture has no github.${match[2]} (step ${name})`);
    }
    env[match[1]] = value;
  }
  return env;
}

function releaseGates(yaml: string) {
  if (/^(?:defaults|"defaults"|'defaults')\s*:/m.test(yaml)) {
    throw new Error(`workflow defaults in ${workflowPath}: revisit the test's shell flags`);
  }

  const job = buildJob(yaml);
  if (job.some((line) => /^ {4}(?:defaults|"defaults"|'defaults')\s*:/.test(line))) {
    throw new Error(`build job defaults in ${workflowPath}: revisit the test's shell flags`);
  }

  // Count every step so an unnamed step also breaks adjacency to checkout.
  const steps = job.flatMap((line, index) =>
    /^ {6}-(?: |$)/.test(line) ? [{ entry: line.trim(), index }] : []
  );
  const checkoutEntry = /^- uses: actions\/checkout@/;
  const checkout = steps.findIndex(({ entry }) => checkoutEntry.test(entry));
  const reachability = steps.findIndex(({ entry }) => entry === `- name: ${REACHABILITY_STEP}`);
  const version = steps.findIndex(({ entry }) => entry === `- name: ${VERSION_STEP}`);
  if (checkout === -1 || reachability !== checkout + 1) {
    throw new Error("the build job's reachability gate must immediately follow actions/checkout");
  }
  if (version <= reachability) {
    throw new Error("the build job's version gate must follow the reachability gate");
  }

  return steps.flatMap(({ entry, index }, order) => {
    const block = job.slice(index + 1, steps[order + 1]?.index);
    if (checkoutEntry.test(entry)) {
      const body = block.find((line) => !/^\s*(?:#|$)/.test(line));
      if (body && indentOf(body) > indentOf(job[index])) {
        throw new Error("checkout inputs in the build job: revisit the test's checkout fixture");
      }
    }
    if (order !== reachability && order !== version) {
      return [];
    }
    const name = entry.slice("- name: ".length);
    if (block.some((line) => /^ {8}(?:shell|"shell"|'shell')\s*:/.test(line))) {
      throw new Error(`shell override in step ${name}: revisit the test's shell flags`);
    }
    if (
      block.some((line) =>
        /^ {8}(?:working-directory|"working-directory"|'working-directory')\s*:/.test(line)
      )
    ) {
      throw new Error(
        `working-directory override in step ${name}: revisit the test's working directory`
      );
    }
    return [{ name, block, script: runScript(block, name) }];
  });
}

const GATES = releaseGates(workflow);

// Hermetic git: no user/system config (signing, hooks, templates) leaks in.
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, ...GIT_ENV },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

const VERSION = "1.2.3";
const MISMATCH_TAG = "v1.2.4";
const OFF_MAIN_VERSION = "1.2.5";

describe("publish.yml release gates", () => {
  let root: string;
  let origin: string;
  let onMain: string;
  let offMain: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "quoll-release-gate-"));
    origin = join(root, "origin");
    git(root, "init", "--quiet", "--initial-branch=main", origin);
    const commit = (message: string, version = VERSION) => {
      writeFileSync(join(origin, "package.json"), `${JSON.stringify({ version })}\n`);
      writeFileSync(join(origin, "log.txt"), `${message}\n`);
      git(origin, "add", ".");
      git(origin, "commit", "--quiet", "--no-gpg-sign", "-m", message);
      return git(origin, "rev-parse", "HEAD");
    };
    const tag = (name: string, sha: string) =>
      git(origin, "tag", "-a", name, "-m", `Release ${name}`, sha);
    // The tagged commit is an ANCESTOR of main's tip, not the tip, so the gate
    // must walk main's history rather than compare against one SHA.
    onMain = commit("release");
    tag(`v${VERSION}`, onMain);
    tag(MISMATCH_TAG, onMain);
    // Reading main's tip would reject the valid tag and accept the mismatch.
    commit("after release", MISMATCH_TAG.slice(1));
    git(origin, "checkout", "--quiet", "-b", "feature", onMain);
    offMain = commit("unreviewed", OFF_MAIN_VERSION);
    tag(`v${OFF_MAIN_VERSION}`, offMain);
    git(origin, "checkout", "--quiet", "main");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // Mirror the pinned actions/checkout with a plain `git remote add` and a
  // depth-1 fetch of the remote tag ref to preserve the annotated tag object.
  // Check that it peels to the event SHA. Run the gates in job order
  // with the Linux runner's implicit `bash -e` (pipefail off), stopping on failure.
  function runGates(sha: string, refName: string) {
    const work = mkdtempSync(join(root, "checkout-"));
    git(work, "init", "--quiet");
    git(work, "remote", "add", "origin", `file://${origin}`);
    const tagRef = `refs/tags/${refName}`;
    git(work, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", `+${tagRef}:${tagRef}`);
    git(work, "checkout", "--quiet", "--detach", tagRef);
    expect(git(work, "cat-file", "-t", tagRef)).toBe("tag");
    expect(git(work, "rev-parse", `${tagRef}^{commit}`)).toBe(sha);
    expect(git(work, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/main")).toBe("");

    const github = { sha, ref_name: refName };
    const ran: { name: string; status: number | null; output: string }[] = [];
    for (const gate of GATES) {
      const scriptPath = join(root, `${ran.length}-${refName}-${sha.slice(0, 7)}.sh`);
      writeFileSync(scriptPath, gate.script);
      const result = spawnSync("bash", ["-e", scriptPath], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: work,
          ...GIT_ENV,
          ...stepEnv(gate.block, gate.name, github),
        },
      });
      expect(result.error).toBeUndefined();
      ran.push({ name: gate.name, status: result.status, output: result.stdout + result.stderr });
      if (result.status !== 0) {
        break;
      }
    }
    return ran;
  }

  it("passes both gates for a commit on main whose package.json matches the tag", () => {
    const ran = runGates(onMain, `v${VERSION}`);
    expect(ran.map(({ name, status }) => ({ name, status }))).toEqual([
      { name: REACHABILITY_STEP, status: 0 },
      { name: VERSION_STEP, status: 0 },
    ]);
  });

  it("stops at the reachability gate for a commit main cannot reach", () => {
    const ran = runGates(offMain, `v${OFF_MAIN_VERSION}`);
    expect(ran.map(({ name }) => name)).toEqual([REACHABILITY_STEP]);
    expect(ran[0].status).not.toBe(0);
    expect(ran[0].output).toContain(
      `::error::Tagged commit ${offMain} is not reachable from origin/main`
    );
  });

  it("stops at the version gate when the tag does not match package.json", () => {
    const ran = runGates(onMain, MISMATCH_TAG);
    expect(ran.map(({ name }) => name)).toEqual([REACHABILITY_STEP, VERSION_STEP]);
    expect(ran[0].status).toBe(0);
    expect(ran[1].status).not.toBe(0);
    expect(ran[1].output).toContain(
      `Tag version (${MISMATCH_TAG.slice(1)}) does not match package.json version (${VERSION})`
    );
  });
});
