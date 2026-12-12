import { clearCache } from "./tile-cache";

export const TELESCOPE_VERSION = "2026-12-12-telescope-70b9007-render-perf-229a7eb-enemy-placement-v2";
let pending: Promise<void> | undefined;

/** Share this barrier between asset initialization and generation-cache reads.
 * A failed/blocked optional cache never marks the new revision as invalidated. */
export function ensureTelescopeCacheVersion(): Promise<void> {
  return (pending ??= (async () => {
    try {
      if (localStorage.getItem("noitamap-telescope-version") === TELESCOPE_VERSION)
        return;
    } catch {
      /* Privacy settings can deny optional localStorage. */
    }
    console.log(
      "[Telescope] Library version updated, clearing generation cache...",
    );
    if (typeof indexedDB !== "undefined" && (await clearCache())) {
      try {
        localStorage.setItem("noitamap-telescope-version", TELESCOPE_VERSION);
      } catch {
        /* Generation works without a persistent cache-version marker. */
      }
    }
  })());
}
