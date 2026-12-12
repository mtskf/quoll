import { describe, expect, it } from "vitest";
import { sanitizeForLog } from "../../../src/extension/links/sanitize-for-log.js";

describe("sanitizeForLog", () => {
  it("replaces C0 and DEL and keeps the first 64 UTF-16 code units", () => {
    const c0 = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("");
    const printable = " \u0080😀";
    expect(sanitizeForLog(`${c0}\u007f${printable}`)).toBe(`${"?".repeat(33)}${printable}`);

    const atLimit = `${"a".repeat(62)}😀`;
    expect(sanitizeForLog(atLimit)).toBe(atLimit);
    expect(sanitizeForLog(`${atLimit}b`)).toBe(atLimit);

    const prefix = "a".repeat(63);
    expect(sanitizeForLog(`${prefix}\nb`)).toBe(`${prefix}?`);
  });
});
