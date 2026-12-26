import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostPulse, type HostPulse } from "../../src/webview/host-pulse.js";

let pulse: HostPulse;
let changes: boolean[];

beforeEach(() => {
  vi.useFakeTimers();
  changes = [];
  pulse = createHostPulse((hostLost) => changes.push(hostLost));
});
afterEach(() => {
  pulse.dispose();
  vi.useRealTimers();
});

const ticks = (n: number) => vi.advanceTimersByTime(n * 1000);

describe("the pulse of the host", () => {
  it("is lost at the 15th tick from the start without a message, and said once", () => {
    ticks(14);
    expect(changes).toEqual([]);
    ticks(1);
    expect(changes).toEqual([true]);
    ticks(60);
    expect(changes).toEqual([true]);
  });

  it("counts anew after every message", () => {
    for (let i = 0; i < 5; i++) {
      ticks(14);
      pulse.heard();
    }
    expect(changes).toEqual([]);
    ticks(15);
    expect(changes).toEqual([true]);
  });

  it("is back at the next message, and can be lost again", () => {
    ticks(40);
    pulse.heard();
    pulse.heard();
    expect(changes).toEqual([true, false]);
    ticks(14);
    expect(changes).toEqual([true, false]);
    ticks(1);
    expect(changes).toEqual([true, false, true]);
  });

  it("counts ticks, not time: a sleep is one late tick at most", () => {
    ticks(10);
    vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
    ticks(4);
    expect(changes).toEqual([]);
  });

  it("stops with the page", () => {
    pulse.dispose();
    ticks(60);
    expect(changes).toEqual([]);
  });
});
