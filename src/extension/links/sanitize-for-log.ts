/**
 * Replace C0 and DEL characters in untrusted webview-supplied text with "?"
 * so they cannot corrupt the Output channel, then keep the first 64 UTF-16 code units.
 */
export function sanitizeForLog(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — sanitising untrusted control bytes for logging.
  return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 64);
}
