// Runs one panel's settings requests ("update-config" / "reset-config") one at a
// time, in the order the host accepted them. Config writes are async, so without
// this a reset still working through its settings could undo a change the user
// made after it, or a reset could read a setting before the earlier change landed.

import type { EditorPrefKey } from "../../shared/protocol.js";

export type ConfigRequestQueueDeps = {
  /** Apply one change; settles when its write has settled. */
  update: (key: EditorPrefKey, value: string) => Promise<void>;
  /** Reset every preset; settles when all its writes have settled. */
  reset: () => Promise<void>;
};

export type ConfigRequestQueue = {
  update(key: EditorPrefKey, value: string): void;
  reset(): void;
};

export function createConfigRequestQueue(deps: ConfigRequestQueueDeps): ConfigRequestQueue {
  let tail: Promise<void> = Promise.resolve();
  let openReset: Promise<void> | null = null; // the latest reset, until it settles

  const enqueue = (request: () => Promise<void>): Promise<void> => {
    tail = tail.then(request).catch((err: unknown) => {
      // The handlers report their own failures; this keeps the queue moving.
      console.error("[quoll] settings request threw", err);
    });
    return tail;
  };

  return {
    update(key, value) {
      void enqueue(() => deps.update(key, value));
    },
    reset() {
      if (openReset === tail) {
        return; // nothing was accepted since that reset, so it covers this one
      }
      const run = enqueue(deps.reset);
      openReset = run;
      void run.then(() => {
        if (openReset === run) {
          openReset = null;
        }
      });
    },
  };
}
