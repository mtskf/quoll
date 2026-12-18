// Fixture: the src consumer of lib.ts and upstream.ts.
import * as lib from "./lib.js";
import { staleMarker, usedBySrc } from "./lib.js";
import { upstream } from "./upstream.js";

export function consume(): number {
  return usedBySrc() + lib.usedViaNamespace() + staleMarker() + upstream();
}
