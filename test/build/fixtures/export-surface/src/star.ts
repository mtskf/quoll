// Fixture: star re-exports, which the census rejects (see the gate header).
// Nothing imports through this module; each statement is reported on its own.

export type * as libTypes from "./lib.js";
export * from "./lib.js";
export * from "./upstream.js";
export * as upstreamNamespace from "./upstream.js";
