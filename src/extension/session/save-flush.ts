// Save-flush waiter: lets a will-save listener hold the save until the webview
// has flushed its debounced Edit into the document.
//
// WHY a timeout well under 1500 ms: the extension host gives each
// onWillSaveTextDocument listener a 1500 ms budget and permanently ignores one
// that overruns it 3 times. We must finish inside it, timeout included, and we
// never block a save on a webview that cannot answer (best effort).
//
// WHY a side channel: nothing here enters the host-session reducer or the write
// lock — the Edit still rides the normal `edit` arm; this only waits for it.

// Exported for tests.
export const SAVE_FLUSH_TIMEOUT_MS = 1000;

export interface SaveFlush {
  /** Post a save-flush and resolve on its ack, the timeout, an undelivered post
   *  or dispose. Never rejects. */
  request(): Promise<void>;
  /** Resolve the waiter for `requestId`; unknown / late ids are ignored. */
  acknowledge(requestId: string): void;
  /** Resolve every pending waiter now. Later requests resolve without posting. */
  dispose(): void;
}

export function createSaveFlush(deps: {
  /** Deliver the save-flush; call `onUndelivered` if it cannot reach the webview. */
  post: (requestId: string, onUndelivered: () => void) => void;
  timeoutMs?: number;
}): SaveFlush {
  const timeoutMs = deps.timeoutMs ?? SAVE_FLUSH_TIMEOUT_MS;
  const waiters = new Map<string, () => void>();
  let nextId = 0;
  let disposed = false;

  return {
    request() {
      if (disposed) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const requestId = String(++nextId);
        const done = (): void => {
          if (waiters.delete(requestId)) {
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(done, timeoutMs);
        waiters.set(requestId, done);
        try {
          deps.post(requestId, done);
        } catch {
          done();
        }
      });
    },
    acknowledge(requestId) {
      waiters.get(requestId)?.();
    },
    dispose() {
      disposed = true;
      for (const done of [...waiters.values()]) {
        done();
      }
    },
  };
}
