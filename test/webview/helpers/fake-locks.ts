// Web Locks for one test, not for the whole process. Only the mode Quoll uses: exclusive, held
// until the callback's promise settles, `ifAvailable` answered with null.

type LockCallback = (lock: object | null) => unknown;

export function createFakeLocks() {
  const held = new Set<string>();
  return {
    held,
    async request(
      name: string,
      optionsOrCallback: { ifAvailable: true } | LockCallback,
      callback?: LockCallback
    ): Promise<unknown> {
      await Promise.resolve(); // never granted in the same task
      const run = callback ?? (optionsOrCallback as LockCallback);
      if (held.has(name)) {
        if (callback === undefined) {
          throw new Error(`the fake never queues, and ${name} is held`);
        }
        return run(null);
      }
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

export type FakeLocks = ReturnType<typeof createFakeLocks>;

/** Put `locks` on `navigator` (undefined: a browser without them); the return
 *  value takes them off again. */
export function installFakeLocks(locks: FakeLocks | undefined): () => void {
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  return () => {
    Reflect.deleteProperty(navigator, "locks");
  };
}
