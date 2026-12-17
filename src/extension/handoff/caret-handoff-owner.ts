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
// panels. Owners are opaque per-panel tokens. With no owner recorded for a uri
// (no panel of it has been active yet) every panel may apply — the pre-registry
// single-panel behaviour.

const owners = new Map<string, object>();

/** Record `token` as the last-activated panel for `uriKey` (a `Uri.toString()`). */
export function claimCaretHandoff(uriKey: string, token: object): void {
  owners.set(uriKey, token);
}

/** True when `token` may apply its caret for `uriKey`: it is the recorded owner,
 *  or no panel of the uri has claimed yet. */
export function mayApplyCaretHandoff(uriKey: string, token: object): boolean {
  const owner = owners.get(uriKey);
  return owner === undefined || owner === token;
}

/** Drop `token`'s claim on dispose. A no-op when another panel owns the uri, so
 *  closing a non-owner never strips the owner's claim. */
export function releaseCaretHandoff(uriKey: string, token: object): void {
  if (owners.get(uriKey) === token) {
    owners.delete(uriKey);
  }
}
