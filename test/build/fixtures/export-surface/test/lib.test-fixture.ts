// Fixture: the test-side consumer. Not a vitest suite (no `.test.ts` suffix).
import { forwardedTestOnly } from "../src/barrel.js";
import { consume } from "../src/consumer.js";
import * as lib from "../src/lib.js";
import { testOnly } from "../src/lib.js";

declare const vi: { spyOn(object: object, key: string): void };
declare function log(...values: unknown[]): void;

export async function exercise(): Promise<number> {
  const { dynamicOnly, renamedDynamicOnly: renamed } = await import("../src/lib.js");
  vi.spyOn(lib, "usedViaSpyOn");
  log(lib, "dead");
  // biome-ignore lint/performance/noDynamicNamespaceImportAccess: the fixture pins string-key access
  // biome-ignore lint/complexity/useLiteralKeys: the fixture pins string-key access
  const viaKey = lib["usedViaElementAccess"];
  return viaKey + testOnly() + dynamicOnly + renamed + forwardedTestOnly() + consume();
}
