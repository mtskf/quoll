// Host-side handler for the webview's "reset-config" request (the settings
// popover's "Reset to defaults"). The request carries nothing: which settings
// are reset, their defaults and the scope written are decided here. Same
// override rules as handle-update-config.ts, applied to each preset in turn.

import { l10n } from "vscode";
import { EDITOR_PREF_DEFAULTS, type EditorPrefKey } from "../../shared/protocol.js";
import type { HandleUpdateConfigDeps } from "./handle-update-config.js";

const OVERRIDE_MESSAGE = l10n.t(
  "Quoll: some settings are overridden by your workspace settings, so they were not reset."
);
const FAILURE_MESSAGE = l10n.t(
  "Quoll: couldn't reset some settings. See the extension host log for details."
);

const PREF_KEYS = Object.keys(EDITOR_PREF_DEFAULTS) as EditorPrefKey[];

export type HandleResetConfigDeps = HandleUpdateConfigDeps & {
  /** The preset id now in effect for this document (what the popover shows). */
  readPref: (key: EditorPrefKey) => string;
};

/** Settles once every write has settled; one failure does not stop the rest. */
export async function handleResetConfig(deps: HandleResetConfigDeps): Promise<void> {
  let overridden = false;
  let failed = false;
  for (const key of PREF_KEYS) {
    try {
      if (deps.readPref(key) === EDITOR_PREF_DEFAULTS[key]) {
        continue;
      }
      const override = deps.inspectOverride(key);
      if (override.workspace || override.folder) {
        overridden = true;
        continue;
      }
      await deps.updateConfig(key, undefined);
    } catch (err) {
      console.error("[quoll] reset-config failed", key, err);
      failed = true;
    }
  }
  // Each write already re-pushes through onDidChangeConfiguration; this one
  // covers the settings that were skipped or failed.
  deps.repush();
  if (overridden) {
    deps.showInfo(OVERRIDE_MESSAGE);
  }
  if (failed) {
    deps.showError?.(FAILURE_MESSAGE);
  }
}
