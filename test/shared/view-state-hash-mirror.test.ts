import { describe, expect, it } from "vitest";
import { fnv1aChunks as prod } from "../../src/shared/view-state-hash";
import { fnv1aChunks as mirror } from "../extension/e2e/view-state-hash";

describe("fnv1aChunks E2E mirror", () => {
  it.each(["", "a", "# First\n\nalpha\n\n# Second", "日本語 😀\r\n", "x".repeat(5000)])(
    "matches production for %j",
    (text) => {
      expect(mirror([text])).toBe(prod([text]));
      expect(mirror([text.slice(0, 3), text.slice(3)])).toBe(prod([text]));
    }
  );
});
