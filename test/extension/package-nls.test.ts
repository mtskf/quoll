import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readJson = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"));

const pkg = readJson("package.json");

// vsce's own pattern (out/nls.js). A key outside it, such as one with a hyphen,
// is not replaced when packaging, so the Marketplace would show the raw `%key%`.
const PLACEHOLDER = /^%([\w.]+)%$/;

// Every manifest property VS Code shows to the user as text.
const DISPLAY_FIELDS = new Set([
  "title",
  "shortTitle",
  "category",
  "displayName",
  "name",
  "label",
  "description",
  "markdownDescription",
  "enumDescriptions",
  "markdownEnumDescriptions",
  "enumItemLabels",
  "deprecationMessage",
  "markdownDeprecationMessage",
  "contents",
]);

const UNTRANSLATED = new Set([
  // The product name on its own: the same in every language.
  "contributes.configuration.title",
]);

/** Every string under `value`; `field` is the nearest property name, so an array item has its array's. */
function strings(
  value: unknown,
  path: string,
  field = ""
): { path: string; field: string; value: string }[] {
  if (typeof value === "string") {
    return [{ path, field, value }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => strings(item, `${path}[${i}]`, field));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, v]) => strings(v, `${path}.${key}`, key));
  }
  return [];
}

describe("package.json localisation", () => {
  it("takes every contributed display string from package.nls.json", () => {
    const hardCoded = strings(pkg.contributes, "contributes")
      .filter((s) => DISPLAY_FIELDS.has(s.field) && !UNTRANSLATED.has(s.path))
      .filter((s) => !PLACEHOLDER.test(s.value))
      .map((s) => `${s.path}: ${s.value}`);
    expect(hardCoded).toEqual([]);
  });

  it.each(["package.nls.json", "package.nls.ja.json"])(
    "uses exactly the keys that %s defines",
    (file) => {
      const used = strings(pkg, "package").flatMap((s) => PLACEHOLDER.exec(s.value)?.[1] ?? []);
      expect(Object.keys(readJson(file)).sort()).toEqual([...new Set(used)].sort());
    }
  );
});
