// Export-surface gate: every runtime export of a src module is either imported
// by another src module, or imported only by tests and marked as such.
//
// Why a self-written gate and not knip: Biome (2.6) has no cross-module
// unused-export rule, and knip would be a new dependency for one check that
// the TypeScript checker already answers (decision recorded in LEARNING.md
// "Dependency policy", 2026-12-18).
//
// The rules, per runtime export name of a non-entry src module:
//   - imported by another src module         → must NOT carry the marker
//   - imported only by tests                 → must carry the marker
//   - imported by nothing                    → fail: drop the `export`
// The marker is a leading comment on the exporting statement containing
// `Exported for tests` (a line comment between a JSDoc and the declaration is
// fine). Type-only exports (`export type`, `export { type X }`, interfaces,
// aliases) are out of scope: a type named in an exported signature is a
// deliberate convenience and costs nothing at runtime.
//
// The census is keyed by (module, export name), not by the declared symbol:
// a re-export (`export { x } from "./y.js"`) is its own export that needs its
// own consumer, and the re-export statement in turn counts as a use of `x` in
// y.ts. A name counts as imported from a module when another file
//   - names it in an import or re-export specifier from that module,
//   - reads it as a property of that module's namespace object
//     (`import * as ns` then `ns.x`, or `(await import("…")).x`), or
//   - destructures it from that namespace object
//     (`const { x } = await import("…")`, renamed bindings included), or
//   - names it as a string key of that namespace object (`ns["x"]`, or
//     `vi.spyOn(ns, "x")`).
// Star re-exports (`export *`, `export * as ns`, `export type *`) are rejected
// outright rather than half-supported.
// The fixture under fixtures/export-surface pins each of these forms.
import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURE_ROOT = join(REPO_ROOT, "test/build/fixtures/export-surface");

/** esbuild entry points: their exports are consumed by VS Code or the E2E
 *  harness bundle, not by an import this gate can see. */
const REPO_ENTRY_FILES = new Set([
  "src/extension/extension.ts",
  "src/extension/test-harness.ts",
  "src/webview/index.ts",
]);

const MARKER = "Exported for tests";

const listTs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : listTs(path);
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });

type Verdict = "src" | "test-marked" | "test-unmarked" | "dead" | "stale-marker" | "unsupported";

function isTypeOnlyExport(symbol: ts.Symbol): boolean {
  return (symbol.declarations ?? []).some(
    (decl) => ts.isExportSpecifier(decl) && (decl.isTypeOnly || decl.parent.parent.isTypeOnly)
  );
}

function isSpyOnCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
  return ts.isIdentifier(name) && name.text === "spyOn";
}

function topLevelStatement(node: ts.Node): ts.Node {
  let statement = node;
  while (statement.parent && !ts.isSourceFile(statement.parent)) {
    statement = statement.parent;
  }
  return statement;
}

/** Census of runtime exports under `root`: `src/` modules are censused,
 *  `src/` and `test/` files are consumers. Returns `file::name` → verdict. */
function censusExports(root: string, entryFiles: ReadonlySet<string>): Map<string, Verdict> {
  const files = [...listTs(join(root, "src")), ...listTs(join(root, "test"))];
  const program = ts.createProgram(files, {
    noEmit: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    types: [],
    resolveJsonModule: true,
  });
  const checker = program.getTypeChecker();
  const rel = (fileName: string) => relative(root, fileName).split("\\").join("/");
  const inRoot = (file: string) => file.startsWith("src/") || file.startsWith("test/");

  type Entry = { marked: boolean; src: boolean; test: boolean };
  const entries = new Map<string, Entry>();
  const unsupported: string[] = [];
  for (const sf of program.getSourceFiles()) {
    const file = rel(sf.fileName);
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (!file.startsWith("src/") || entryFiles.has(file) || !moduleSymbol) {
      continue;
    }
    const text = sf.getFullText();
    // Star re-exports (`export * from`, `export * as ns from`, and their
    // `export type` forms) fail closed: the census cannot give a forwarded
    // name its own statement and marker, and src has none today.
    for (const statement of sf.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        (!statement.exportClause || ts.isNamespaceExport(statement.exportClause))
      ) {
        const line = sf.getLineAndCharacterOfPosition(statement.getStart(sf)).line + 1;
        unsupported.push(`${file}:${line}: ${statement.getText(sf)}`);
      }
    }
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const isAlias = (exported.flags & ts.SymbolFlags.Alias) !== 0;
      const target = isAlias ? checker.getAliasedSymbol(exported) : exported;
      const decl = exported.declarations?.[0];
      // An export whose declaration (alias or not) sits in another file
      // arrives through `export *`, and `export * as ns` declares a namespace
      // export: both are reported as unsupported above.
      const forwardedByStar =
        decl !== undefined && (decl.getSourceFile() !== sf || ts.isNamespaceExport(decl));
      if (
        !decl ||
        forwardedByStar ||
        isTypeOnlyExport(exported) ||
        !(target.flags & ts.SymbolFlags.Value)
      ) {
        continue;
      }
      const statement = topLevelStatement(decl);
      const marked = (ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? []).some(
        (range) => text.slice(range.pos, range.end).includes(MARKER)
      );
      entries.set(`${file}::${exported.name}`, { marked, src: false, test: false });
    }
  }

  /** The file a module-specifier or namespace-object symbol stands for. */
  const moduleFileOf = (symbol: ts.Symbol | undefined): string | undefined => {
    const decl = symbol?.valueDeclaration;
    return decl && ts.isSourceFile(decl) ? rel(decl.fileName) : undefined;
  };

  for (const sf of program.getSourceFiles()) {
    const consumer = rel(sf.fileName);
    if (sf.isDeclarationFile || !inRoot(consumer)) {
      continue;
    }
    const credit = (moduleFile: string | undefined, name: string) => {
      const entry = moduleFile === consumer ? undefined : entries.get(`${moduleFile}::${name}`);
      if (entry) {
        entry[consumer.startsWith("src/") ? "src" : "test"] = true;
      }
    };
    const namespaceFileOf = (node: ts.Node) =>
      moduleFileOf(checker.getTypeAtLocation(node).getSymbol());
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const moduleFile = moduleFileOf(checker.getSymbolAtLocation(node.moduleSpecifier));
        const specifiers = ts.isImportDeclaration(node)
          ? node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
            ? node.importClause.namedBindings.elements
            : []
          : node.exportClause && ts.isNamedExports(node.exportClause)
            ? node.exportClause.elements
            : [];
        for (const specifier of specifiers) {
          credit(moduleFile, (specifier.propertyName ?? specifier.name).text);
        }
        if (ts.isImportDeclaration(node) && node.importClause?.name) {
          credit(moduleFile, "default");
        }
      } else if (ts.isPropertyAccessExpression(node)) {
        credit(namespaceFileOf(node.expression), node.name.text);
      } else if (ts.isElementAccessExpression(node)) {
        if (ts.isStringLiteralLike(node.argumentExpression)) {
          credit(namespaceFileOf(node.expression), node.argumentExpression.text);
        }
      } else if (ts.isCallExpression(node) && isSpyOnCall(node)) {
        // `vi.spyOn(ns, "name")`: the string names one of the namespace's
        // exports. Any other call taking (namespace, string) selects nothing.
        const [object, key] = node.arguments;
        if (object && key && ts.isStringLiteralLike(key)) {
          credit(namespaceFileOf(object), key.text);
        }
      } else if (ts.isObjectBindingPattern(node)) {
        const moduleFile = namespaceFileOf(node);
        for (const element of node.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key)) {
            credit(moduleFile, key.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const verdicts = new Map<string, Verdict>();
  for (const [key, { marked, src, test }] of entries) {
    verdicts.set(
      key,
      src
        ? marked
          ? "stale-marker"
          : "src"
        : test
          ? marked
            ? "test-marked"
            : "test-unmarked"
          : "dead"
    );
  }
  for (const statement of unsupported) {
    verdicts.set(statement, "unsupported");
  }
  return verdicts;
}

const keysWith = (census: Map<string, Verdict>, verdict: Verdict) =>
  [...census].filter(([, v]) => v === verdict).map(([key]) => key);

describe("export-surface census (fixture)", () => {
  it("classifies every fixture export by how it is consumed", () => {
    const census = censusExports(FIXTURE_ROOT, new Set());
    expect(Object.fromEntries([...census].sort())).toEqual({
      // Forwarded name with no consumer of its own, upstream used directly.
      "src/barrel.ts::forwardedTestOnly": "test-marked",
      "src/barrel.ts::upstream": "dead",
      "src/consumer.ts::consume": "test-unmarked",
      "src/lib.ts::dead": "dead",
      // Destructured from `await import(…)`, plain and renamed.
      "src/lib.ts::dynamicOnly": "test-marked",
      "src/lib.ts::renamedDynamicOnly": "test-marked",
      "src/lib.ts::staleMarker": "stale-marker",
      "src/lib.ts::testOnly": "test-marked",
      "src/lib.ts::usedBySrc": "src",
      // Named by string key on the namespace: `lib["…"]` and `spyOn(lib, "…")`.
      "src/lib.ts::usedViaElementAccess": "test-marked",
      // Read through `import * as lib`.
      "src/lib.ts::usedViaNamespace": "src",
      "src/lib.ts::usedViaSpyOn": "test-marked",
      // The barrel's re-export statement is a src use of the declaration.
      "src/upstream.ts::upstream": "src",
      // A runtime name exported next to an inline `type` specifier.
      "src/lib.ts::inlineSibling": "dead",
      // `Options`, `Inline` (type-only exports of classes) and `Shape` (a type)
      // are absent: type-only exports are out of scope. `dead` stays dead
      // although a test passes `(lib, "dead")` to a call that is not spyOn.
      // Star re-exports are rejected, with their forwarded names left uncensused.
      'src/star.ts:4: export type * as libTypes from "./lib.js";': "unsupported",
      // Forwards lib.ts's `inlineSibling`, an alias declared in lib.ts: no
      // `src/star.ts::inlineSibling` entry may appear.
      'src/star.ts:5: export * from "./lib.js";': "unsupported",
      'src/star.ts:6: export * from "./upstream.js";': "unsupported",
      'src/star.ts:7: export * as upstreamNamespace from "./upstream.js";': "unsupported",
    });
  });
});

describe("export surface (repo)", () => {
  const census = censusExports(REPO_ROOT, REPO_ENTRY_FILES);

  it("sees the repo (non-vacuous)", () => {
    expect(census.size).toBeGreaterThan(300);
    expect(keysWith(census, "src").length).toBeGreaterThan(0);
    expect(keysWith(census, "test-marked").length).toBeGreaterThan(0);
  });

  it("has no runtime export that nothing imports (drop the `export`)", () => {
    expect(keysWith(census, "dead")).toEqual([]);
  });

  it(`marks every test-only runtime export with a "${MARKER}" comment`, () => {
    expect(keysWith(census, "test-unmarked")).toEqual([]);
  });

  it(`carries no stale "${MARKER}" marker on an export src imports`, () => {
    expect(keysWith(census, "stale-marker")).toEqual([]);
  });

  it("has no star re-export (the census cannot attribute forwarded names)", () => {
    expect(keysWith(census, "unsupported")).toEqual([]);
  });
});
