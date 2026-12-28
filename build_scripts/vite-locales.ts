import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

const PUBLIC_ID = "virtual:noitamap-locales";
const RESOLVED_ID = "\0noitamap-locales";

/** English is already in the page. For flat, matching game dictionaries,
 * send just the values in a deterministic order. A null means an identical
 * English value. Leave partial dictionaries and nested sections untouched. */
function compactGameLabels(source: string, english?: Record<string, Record<string, string>>) {
  const dictionary = JSON.parse(source);
  if (english && dictionary.gameContent) {
    for (const [section, original] of Object.entries(english)) {
      const values = dictionary.gameContent[section];
      if (!values || Array.isArray(values) || typeof values !== 'object') continue;
      const keys = Object.keys(original).sort();
      if (!keys.length || keys.length !== Object.keys(values).length ||
          !keys.every(key => Object.hasOwn(values, key) && typeof values[key] === 'string')) continue;
      dictionary.gameContent[section] = keys.map(key => values[key] === original[key] ? null : values[key]);
    }
  }
  return JSON.stringify(dictionary);
}

/** Emit complete, compact dictionaries with content hashes. Only the active
 * language and its fallback are requested; source dictionaries stay readable. */
export function localeAssetsPlugin(root: string) {
  const directory = resolve(root, "src/locales");
  let production = false;
  let base = "/";
  return {
    name: "locale-assets",
    configResolved(this: void, config: { command: 'build' | 'serve'; base: string }) {
      production = config.command === "build";
      base = config.base;
    },
    resolveId(this: void, id: string) {
      if (id === PUBLIC_ID) return RESOLVED_ID;
    },
    load(this: {
      addWatchFile(path: string): void;
      emitFile(asset: { type: 'asset'; name: string; source: string }): string;
    }, id: string) {
      if (id !== RESOLVED_ID) return null;
      const entries = readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const english = production
        ? JSON.parse(readFileSync(resolve(directory, 'en/translation.json'), 'utf8')).gameContent
        : undefined;
      const urls = entries.map(({ name: language }) => {
        const path = resolve(directory, language, "translation.json");
        this.addWatchFile(path);
        if (!production) {
          // Vite serves a plain JSON request directly from its source file.
          return `${JSON.stringify(language)}:${JSON.stringify(`${base}src/locales/${language}/translation.json`)}`;
        }
        const reference = this.emitFile({
          type: "asset",
          name: `locale-${language}.json`,
          source: compactGameLabels(readFileSync(path, "utf8"), language === 'en' ? undefined : english),
        });
        return `${JSON.stringify(language)}:import.meta.ROLLUP_FILE_URL_${reference}`;
      });
      return `export default {${urls.join(",")}};`;
    },
  } satisfies Plugin;
}
