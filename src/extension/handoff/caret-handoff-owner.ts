// Per-uri "which Quoll panel did the user last activate" registry for the
// Quoll→text-editor caret handoff (caret-handoff-wiring.ts's activeEditorSub).
//
// VS Code 1.94 ignores `supportsMultipleEditorsPerDocument: false` for a
// CustomTextEditorProvider, so Split Editor opens a second Quoll panel on the
// same uri. Every panel's activeEditorSub matches the same text editor, so
// without arbitration each panel applies ITS caret and the last listener to run
// wins — not necessarily the panel the user just left. The panel that most
// recently became active is the one the user left (a text editor activating
// means focus moved away from it), so only that panel applies.
//
// Module-level Map (not per-panel) precisely because the arbitration spans
// panels. Each uri keeps its claimed panels in activation order (oldest first;
// owner = last), so closing the owner hands ownership to the most recently
// activated survivor instead of falling back to listener order. Owners are
// opaque per-panel tokens. With no claim recorded for a uri (no live panel of
// it has been active yet) every panel may apply — the pre-registry single-panel
// behaviour.

const claims = new Map<string, object[]>();

/** Record `token` as the last-activated panel for `uriKey` (a `Uri.toString()`). */
export function claimCaretHandoff(uriKey: string, token: object): void {
  const order = (claims.get(uriKey) ?? []).filter((t) => t !== token);
  order.push(token);
  claims.set(uriKey, order);
}

/** True when `token` may apply its caret for `uriKey`: it is the most recently
 *  activated live panel, or no panel of the uri has claimed yet. */
export function mayApplyCaretHandoff(uriKey: string, token: object): boolean {
  const order = claims.get(uriKey);
  return order === undefined || order[order.length - 1] === token;
}

/** Drop `token`'s claim on dispose. When it was the owner, the next most
 *  recently activated panel becomes the owner. */
export function releaseCaretHandoff(uriKey: string, token: object): void {
  const order = claims.get(uriKey)?.filter((t) => t !== token);
  if (order === undefined || order.length === 0) {
    claims.delete(uriKey);
  } else {
    claims.set(uriKey, order);
  }
}
