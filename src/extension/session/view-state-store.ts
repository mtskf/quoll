// Host-side store for per-document view state (folds, scroll anchor, primary
// selection), kept in `ExtensionContext.workspaceState` under one key as a map
// keyed by document URI.
//
// Why host-side (and not the webview state bag): close → reopen creates a new
// WebviewPanel for a new editor input, so the state bag on the disposed input
// is not carried; workspaceState survives close → reopen AND a window reload,
// so one store serves both paths. The outline width keeps its state-bag key —
// this store never touches it.
//
// Pure side channel: `view-state-save` lands here and never enters the
// host-session reducer or the write lock. Two Quoll panels on one URI share the
// key; last writer wins.
import type { Memento } from "vscode";

import { isViewStateWire, type ViewStateWire } from "../../shared/protocol.js";

// Exported for tests.
export const VIEW_STATE_STORE_KEY = "quoll.viewState.v1";

/** At most this many URIs are kept; the least recently saved is evicted.
 *  Worst case ≈ 100 × 500 folds × ~20 B ≈ 1 MB, rewritten on a debounced
 *  save only. */
// Exported for tests.
export const MAX_VIEW_STATE_ENTRIES = 100;

type StoredEntry = { state: ViewStateWire; savedAt: number };

export type ViewStateStore = {
  read(uriKey: string): ViewStateWire | null;
  save(uriKey: string, state: ViewStateWire): void;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A copy with only the seven declared fields (fold tuples copied too).
 *  `isViewStateWire` deliberately accepts extra properties — the shared
 *  validators check what a message must carry, not what it may not — so the
 *  store, which persists and re-sends the object, drops the rest itself: extra
 *  data from a webview (or an old/edited storage entry) can neither grow the
 *  workspaceState map past its bounds nor be rewritten on every later save. */
function canonicalState(state: ViewStateWire): ViewStateWire {
  return {
    docLength: state.docLength,
    docHash: state.docHash,
    anchor: state.anchor,
    head: state.head,
    scrollAnchor: state.scrollAnchor,
    scrollOffset: state.scrollOffset,
    folds: state.folds.map(([from, to]): [number, number] => [from, to]),
  };
}

function isStoredEntry(value: unknown): value is StoredEntry {
  return (
    isPlainRecord(value) &&
    typeof value.savedAt === "number" &&
    Number.isFinite(value.savedAt) &&
    isViewStateWire(value.state)
  );
}

export function createViewStateStore(
  memento: Pick<Memento, "get" | "update">,
  now: () => number
): ViewStateStore {
  // Everything read back from storage is untrusted (older format, manual edit,
  // corruption): a malformed map reads as empty and a malformed entry as absent.
  const readMap = (): Record<string, StoredEntry> => {
    const raw: unknown = memento.get(VIEW_STATE_STORE_KEY);
    if (!isPlainRecord(raw)) {
      return {};
    }
    const map: Record<string, StoredEntry> = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (isStoredEntry(entry)) {
        map[key] = { state: canonicalState(entry.state), savedAt: entry.savedAt };
      }
    }
    return map;
  };

  return {
    read(uriKey) {
      const raw: unknown = memento.get(VIEW_STATE_STORE_KEY);
      if (!isPlainRecord(raw) || !Object.hasOwn(raw, uriKey)) {
        return null;
      }
      const entry = raw[uriKey];
      return isStoredEntry(entry) ? canonicalState(entry.state) : null;
    },
    save(uriKey, state) {
      const map = readMap();
      map[uriKey] = { state: canonicalState(state), savedAt: now() };
      const keys = Object.keys(map);
      if (keys.length > MAX_VIEW_STATE_ENTRIES) {
        keys.sort((a, b) => map[a].savedAt - map[b].savedAt);
        for (const key of keys.slice(0, keys.length - MAX_VIEW_STATE_ENTRIES)) {
          delete map[key];
        }
      }
      try {
        Promise.resolve(memento.update(VIEW_STATE_STORE_KEY, map)).catch((err: unknown) => {
          console.warn("[quoll] view-state save failed", err);
        });
      } catch (err) {
        console.warn("[quoll] view-state save failed", err);
      }
    },
  };
}
