// Fixture for test/build/export-surface.test.ts. Each export is one case; the
// test pins the census verdict for every name, so a case cannot drift silently.

export function usedBySrc(): number {
  return 1;
}

export function usedViaNamespace(): number {
  return 2;
}

// Exported for tests.
export function testOnly(): number {
  return 3;
}

// Exported for tests.
export const dynamicOnly = 4;

// Exported for tests.
export const renamedDynamicOnly = 5;

// Exported for tests.
export const usedViaElementAccess = 8;

// Exported for tests.
export function usedViaSpyOn(): number {
  return 9;
}

export function dead(): number {
  return 6;
}

// A value-bearing class exported type-only emits no runtime export: exempt.
class Options {}

export type { Options };

// An inline `type` specifier in a mixed list (the formatter keeps it inline).
class Inline {}
const inlineSibling = 10;

export { type Inline, inlineSibling };

export type Shape = { kind: string };

// Exported for tests.
export function staleMarker(): number {
  return 7;
}
