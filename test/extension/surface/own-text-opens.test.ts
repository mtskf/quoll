import { describe, expect, it } from "vitest";
import { isOwnTextOpen, openOwnText } from "../../../src/extension/surface/own-text-opens.js";

const A = "file:///a.md";

function deferred(): { promise: Promise<string>; resolve: () => void; reject: () => void } {
  let resolve = (): void => {};
  let reject = (): void => {};
  const promise = new Promise<string>((res, rej) => {
    resolve = () => res("opened");
    reject = () => rej(new Error("open failed"));
  });
  return { promise, resolve, reject };
}

describe("openOwnText", () => {
  it("marks only that file, from the call until the open settles, and returns its result", async () => {
    const open = deferred();
    const result = openOwnText(A, () => {
      expect(isOwnTextOpen(A)).toBe(true);
      return open.promise;
    });
    expect(isOwnTextOpen(A)).toBe(true);
    expect(isOwnTextOpen("file:///b.md")).toBe(false);
    open.resolve();
    expect(await result).toBe("opened");
    expect(isOwnTextOpen(A)).toBe(false);
  });

  it("drops the mark when the open fails, and passes the failure on", async () => {
    const open = deferred();
    const result = openOwnText(A, () => open.promise);
    open.reject();
    await expect(result).rejects.toThrow("open failed");
    expect(isOwnTextOpen(A)).toBe(false);
  });

  it("drops the mark when the open throws synchronously", async () => {
    await expect(
      openOwnText(A, () => {
        throw new Error("sync");
      })
    ).rejects.toThrow("sync");
    expect(isOwnTextOpen(A)).toBe(false);
  });

  it("keeps the mark until the last of two overlapping opens settles", async () => {
    const first = deferred();
    const second = deferred();
    const a = openOwnText(A, () => first.promise);
    const b = openOwnText(A, () => second.promise);
    first.resolve();
    await a;
    expect(isOwnTextOpen(A)).toBe(true);
    second.resolve();
    await b;
    expect(isOwnTextOpen(A)).toBe(false);
  });
});
