// Notices that the extension host fell silent. A page outlives its host after a
// crash or "Restart Extensions", and nothing tells it so. A living host posts
// `alive` every 5 seconds, so a long silence means that it died or hangs.

const TICK_MS = 1000;
/** Ticks without any message. Other extensions can block a healthy host for
 *  seconds; one that is silent for longer comes back with its next message. */
const LOST_AFTER_TICKS = 15;

export type HostPulse = {
  /** The host has just spoken. */
  heard: () => void;
  dispose: () => void;
};

/** `onChange` is told when the host is lost, and when it is back. */
export function createHostPulse(onChange: (hostLost: boolean) => void): HostPulse {
  // Ticks, not time: the clock stands still while the computer sleeps.
  let silentTicks = 0;
  const clock = setInterval(() => {
    silentTicks++;
    if (silentTicks === LOST_AFTER_TICKS) {
      onChange(true);
    }
  }, TICK_MS);
  return {
    heard() {
      const wasLost = silentTicks >= LOST_AFTER_TICKS;
      silentTicks = 0;
      if (wasLost) {
        onChange(false);
      }
    },
    dispose: () => clearInterval(clock),
  };
}
