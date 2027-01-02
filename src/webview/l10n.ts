// Translations for the webview. The host puts VS Code's own table
// (`vscode.l10n.bundle`) on `#root` (webview-html.ts), so the whole extension has one
// table, l10n/bundle.l10n.<language>.json, with the English text as the key.

type Translate = (message: string, ...args: (string | number)[]) => string;

/** Null for a missing or broken table: the English is the fallback for both. */
function parseTable(json: string | undefined): ReadonlyMap<string, string> | null {
  if (json === undefined) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed);
      if (entries.every(([, text]) => typeof text === "string")) {
        return new Map(entries);
      }
    }
    console.warn("[quoll] the translations are not a table of texts");
  } catch (err) {
    console.warn("[quoll] could not read the translations", err);
  }
  return null;
}

// Exported for tests.
export function createL10n(json: string | undefined): { t: Translate; translated: boolean } {
  const table = parseTable(json);
  return {
    t: (message, ...args) =>
      // One pass with a function: an argument can be document text, and neither a `{0}`
      // nor a `$&` in it may act as a pattern.
      (table?.get(message) ?? message).replace(/\{(\d+)\}/g, (match, n) =>
        String(args[Number(n)] ?? match)
      ),
    translated: table !== null,
  };
}

// Read at load, so that module constants can use `t` too: the script stands after
// `#root`, and VS Code restarts to change its language. Unit tests have no document.
const json =
  typeof document === "undefined" ? undefined : document.getElementById("root")?.dataset.l10n;

/** `t`: the text in VS Code's display language. The first argument must be a literal
 *  (test/build/l10n.test.ts reads it).
 *  `translated`: whether there is a table, for a text that the browser makes in English. */
export const { t, translated } = createL10n(json);

/** Attributes for an element that shows the document's own text. A translated page is
 *  marked with the language of the controls, and nobody knows that of the document. */
export const documentTextAttrs: Readonly<Record<string, string>> =
  json === undefined ? {} : { lang: "" };
