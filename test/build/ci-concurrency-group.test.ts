// Pins the concurrency contract of ci.yml.
//
// By default GitHub keeps at most ONE pending run per concurrency group: when
// a newer run queues into a group that already has a pending one, the older
// pending run is cancelled — `cancel-in-progress: false` protects only the
// run that is already executing. So with one group for every push to main,
// three quick merges (A running, B pending, C arrives) silently cancel B and
// B's commit never gets a finished check, which breaks bisects and reverts.
//
// The contract therefore lives in the group key itself:
//  1. main: one group per commit, so a run for a different main commit can
//     never supersede a pending one (re-runs of the same SHA still share one).
//  2. PRs: one group per ref, so a new push to the same PR replaces the old run.
//
// The group expression is evaluated against sample `github` contexts and the
// rendered group identities are compared, rather than the text being matched.
// An equivalent key written in the supported expression subset (see
// `evaluateExpression`) passes; a key that merges main commits (e.g. plain
// `github.ref`) fails. A key that uses anything outside that subset, such as
// `format()`, makes the test throw: extend the evaluator rather than weaken it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workflowPath = ".github/workflows/ci.yml";
const raw = readFileSync(fileURLToPath(new URL(`../../${workflowPath}`, import.meta.url)), "utf8");

// Read the `group:` value inside the top-level `concurrency:` block. Only a
// single-line plain scalar is accepted: a continuation line, a block scalar
// (`|` / `>`) or a quoted value would make the string GitHub evaluates differ
// from the one this test evaluates, so those throw instead of being misread.
function concurrencyGroup(yaml: string): string {
  const lines = yaml.split("\n");
  const start = lines.indexOf("concurrency:");
  if (start === -1) {
    throw new Error(`top-level concurrency block not found in ${workflowPath}`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\S/.test(line));
  const block = end === -1 ? rest : rest.slice(0, end);
  const groupIndex = block.findIndex((line) => /^\s+group:/.test(line));
  if (groupIndex === -1) {
    throw new Error(`concurrency.group not found in ${workflowPath}`);
  }
  const groupLine = block[groupIndex];
  const indent = groupLine.length - groupLine.trimStart().length;
  const following = block
    .slice(groupIndex + 1)
    .find((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  if (following !== undefined && following.length - following.trimStart().length > indent) {
    throw new Error(`concurrency.group must be a single-line scalar: ${following.trim()}`);
  }
  const value = groupLine
    .replace(/^\s+group:\s*/, "")
    .replace(/\s+#.*$/, "")
    .trimEnd();
  // Follows YAML 1.2 plain-scalar rules (§7.3.3): the value may not start with
  // a flow/quote/anchor/tag/block/directive/reserved indicator, may start with
  // `-` / `?` / `:` only when a non-space follows, and may not contain a `: `
  // or end in `:` (that makes it a mapping). Anything else here is not the
  // plain string the evaluator models.
  if (
    value === "" ||
    /^[,[\]{}#&*!|>'"%@`]/.test(value) ||
    /^[-?:](\s|$)/.test(value) ||
    /:(\s|$)/.test(value)
  ) {
    throw new Error(`concurrency.group must be an unquoted single-line scalar: ${value}`);
  }
  return value;
}

interface GithubContext {
  ref: string;
  sha: string;
}

// Evaluate a group template the way Actions would, for the subset of the
// expression language a group key needs: string literals, `github.ref` /
// `github.sha`, `==` / `!=`, `&&` / `||` (which return an operand, not a
// boolean) and parentheses. Anything else throws instead of being misread.
type Value = string | boolean;

function evaluateExpression(expr: string, github: GithubContext): Value {
  const tokens = expr.match(/'[^']*'|[A-Za-z_][\w.]*|==|!=|&&|\|\||[()]|\S/g) ?? [];
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const next = (): string => {
    const token = tokens[pos++];
    if (token === undefined) {
      throw new Error(`unexpected end of concurrency group expression: ${expr}`);
    }
    return token;
  };
  const truthy = (value: Value): boolean => value !== "" && value !== false;

  const primary = (): Value => {
    const token = next();
    if (token === "(") {
      const value = or();
      if (next() !== ")") {
        throw new Error(`unbalanced parentheses in: ${expr}`);
      }
      return value;
    }
    if (/^'[^']*'$/.test(token)) {
      return token.slice(1, -1);
    }
    if (token === "github.ref") {
      return github.ref;
    }
    if (token === "github.sha") {
      return github.sha;
    }
    throw new Error(`unsupported token in concurrency group expression: ${token}`);
  };
  const comparison = (): Value => {
    const left = primary();
    const op = peek();
    if (op === "==" || op === "!=") {
      pos++;
      const right = primary();
      // Actions coerces mixed-type operands to numbers (so `true == '1'`);
      // this evaluator does not model that, so it refuses mixed types.
      if (typeof left !== typeof right) {
        throw new Error(`mixed-type comparison is not supported in: ${expr}`);
      }
      // Actions compares strings case-insensitively.
      const equal =
        typeof left === "string" && typeof right === "string"
          ? left.toLowerCase() === right.toLowerCase()
          : left === right;
      return op === "==" ? equal : !equal;
    }
    return left;
  };
  const and = (): Value => {
    let value = comparison();
    while (peek() === "&&") {
      pos++;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = (): Value => {
    let value = and();
    while (peek() === "||") {
      pos++;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };

  const value = or();
  if (pos !== tokens.length) {
    throw new Error(`trailing tokens in concurrency group expression: ${expr}`);
  }
  return value;
}

// Returns the group's identity, not its display string: Actions matches
// concurrency group names case-insensitively, so two keys that differ only in
// case are the same group and must compare equal here.
function evaluateGroup(template: string, github: GithubContext): string {
  return template
    .replace(/\$\{\{(.*?)\}\}/g, (_match, expr: string) => String(evaluateExpression(expr, github)))
    .toLowerCase();
}

const MAIN = "refs/heads/main";
const PR = "refs/pull/42/merge";

describe("ci.yml concurrency group", () => {
  const group = concurrencyGroup(raw);

  it("gives every main commit its own group, so a later commit cannot supersede a pending run", () => {
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).not.toBe(b);
  });

  it("puts every update of the same PR ref in one group, so a new push replaces the old run", () => {
    const first = evaluateGroup(group, { ref: PR, sha: "a".repeat(40) });
    const second = evaluateGroup(group, { ref: PR, sha: "b".repeat(40) });
    expect(first).toBe(second);
  });

  it("keeps different PR refs and main in separate groups", () => {
    const pr = evaluateGroup(group, { ref: PR, sha: "a".repeat(40) });
    const otherPr = evaluateGroup(group, { ref: "refs/pull/43/merge", sha: "a".repeat(40) });
    const main = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    expect(new Set([pr, otherPr, main]).size).toBe(3);
  });
});

describe("ci.yml concurrency group test helpers", () => {
  // Builds a `${{ … }}` expression without tripping noTemplateCurlyInString.
  const expr = (body: string): string => `\${{ ${body} }}`;
  const workflow = (group: string): string =>
    `concurrency:\n${group}\n  cancel-in-progress: true\n`;

  it("rejects a group value continued on the next line", () => {
    const yaml = workflow(`  group: ci-${expr("github.ref")}\n    -${expr("github.sha")}`);
    expect(() => concurrencyGroup(yaml)).toThrow(/single-line scalar/);
  });

  it("rejects every non-plain scalar by its style, not only by a continuation line", () => {
    const key = `ci-${expr("github.ref")}`;
    for (const value of [
      ">-",
      "|",
      `'${key}'`,
      `"${key}"`,
      `["${key}"]`,
      `{ k: ${key} }`,
      `&anchor ${key}`,
      `!!str ${key}`,
      `- ${key}`,
      `k: ${key}`,
      `${key}:`,
    ]) {
      expect(() => concurrencyGroup(workflow(`  group: ${value}`))).toThrow(
        /unquoted single-line scalar/
      );
    }
  });

  it("accepts a plain scalar that merely starts with -, ? or : followed by a non-space", () => {
    for (const value of [`-ci-${expr("github.ref")}`, `?ci-${expr("github.ref")}`]) {
      expect(concurrencyGroup(workflow(`  group: ${value}`))).toBe(value);
    }
  });

  it("refuses mixed-type comparisons instead of misjudging Actions' number coercion", () => {
    const group = `ci-${expr("(github.ref == 'refs/heads/main') == '1' && 'main' || github.sha")}`;
    expect(() => evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) })).toThrow(
      /mixed-type comparison/
    );
  });

  it("compares strings case-insensitively in both == and !=, as Actions does", () => {
    const ctx = { ref: MAIN, sha: "a".repeat(40) };
    expect(evaluateGroup(expr("github.ref == 'REFS/HEADS/MAIN'"), ctx)).toBe("true");
    expect(evaluateGroup(expr("github.ref != 'REFS/HEADS/MAIN'"), ctx)).toBe("false");
  });

  it("lets a differently cased guard decide the group the way Actions would", () => {
    const group = `ci-${expr("github.ref != 'refs/heads/Main' && github.ref == 'refs/heads/main' && github.sha || github.ref")}`;
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).toBe(b);
  });

  it("treats group names that differ only in case as the same group, as Actions does", () => {
    const group = `ci-${expr(`github.sha == '${"a".repeat(40)}' && 'Main' || 'main'`)}`;
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).toBe(b);
  });
});
