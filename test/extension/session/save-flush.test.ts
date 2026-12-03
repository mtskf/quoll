import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSaveFlush,
  SAVE_FLUSH_TIMEOUT_MS,
} from "../../../src/extension/session/save-flush.js";

type Post = (requestId: string, onUndelivered: () => void) => void;

// Tracks whether a request() promise has settled, without awaiting it.
const track = (p: Promise<void>): { settled: boolean } => {
  const box = { settled: false };
  void p.then(() => {
    box.settled = true;
  });
  return box;
};

describe("createSaveFlush", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves on the matching acknowledge", async () => {
    const ids: string[] = [];
    const flush = createSaveFlush({ post: (id) => ids.push(id) });
    const box = track(flush.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(box.settled).toBe(false);
    flush.acknowledge(ids[0] as string);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.settled).toBe(true);
  });

  it("ignores an acknowledge for an unknown id", async () => {
    const flush = createSaveFlush({ post: () => {} });
    const box = track(flush.request());
    flush.acknowledge("not-an-id");
    await vi.advanceTimersByTimeAsync(SAVE_FLUSH_TIMEOUT_MS - 1);
    expect(box.settled).toBe(false);
  });

  it("resolves at the timeout without an ack, and ignores the late ack", async () => {
    const ids: string[] = [];
    const flush = createSaveFlush({ post: (id) => ids.push(id) });
    const box = track(flush.request());
    await vi.advanceTimersByTimeAsync(SAVE_FLUSH_TIMEOUT_MS - 1);
    expect(box.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(box.settled).toBe(true);
    expect(() => flush.acknowledge(ids[0] as string)).not.toThrow();
  });

  it("honours a custom timeoutMs", async () => {
    const flush = createSaveFlush({ post: () => {}, timeoutMs: 50 });
    const box = track(flush.request());
    await vi.advanceTimersByTimeAsync(50);
    expect(box.settled).toBe(true);
  });

  it("dispose resolves every pending waiter and later requests resolve without posting", async () => {
    const post = vi.fn<Post>();
    const flush = createSaveFlush({ post });
    const a = track(flush.request());
    const b = track(flush.request());
    flush.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.settled && b.settled).toBe(true);
    post.mockClear();
    const c = track(flush.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(c.settled).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("an undelivered post resolves immediately", async () => {
    const flush = createSaveFlush({ post: (_id, onUndelivered) => onUndelivered() });
    const box = track(flush.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(box.settled).toBe(true);
  });

  it("a throwing post resolves immediately and never rejects", async () => {
    const flush = createSaveFlush({
      post: () => {
        throw new Error("transport gone");
      },
    });
    const box = track(flush.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(box.settled).toBe(true);
  });

  it("uses distinct ids, and an ack resolves only its own waiter", async () => {
    const ids: string[] = [];
    const flush = createSaveFlush({ post: (id) => ids.push(id) });
    const a = track(flush.request());
    const b = track(flush.request());
    expect(new Set(ids).size).toBe(2);
    flush.acknowledge(ids[1] as string);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.settled).toBe(false);
    expect(b.settled).toBe(true);
  });
});
