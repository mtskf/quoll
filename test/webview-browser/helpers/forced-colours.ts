import { cdp } from "vitest/browser";

/** Turn the browser's forced colours (Windows contrast themes) on or off. */
export async function emulateForcedColours(value: "active" | "none"): Promise<void> {
  // Vitest leaves the session type to the provider; this is Playwright's `send`.
  const session = cdp() as unknown as { send(method: string, params: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value }],
  });
}
