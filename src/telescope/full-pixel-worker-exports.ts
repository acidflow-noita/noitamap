/** Worker-safe entry: do not export UI, eye-message images, or terrain drawers. */
// Load the wrapper with the scanner. A dynamic import at the end of each
// world's scan can otherwise stall all three inventories on a cold visit.
export { compileRegularWorld } from './compile-regular-world';
// @ts-ignore — Vite resolves the selected JavaScript fork.
export * as poiScannerMod from "noita-telescope-full-pixels/poi_scanner.js";
// @ts-ignore
export * as staticSpawnsMod from "noita-telescope-full-pixels/static_spawns.js";
// @ts-ignore
export * as settingsMod from "noita-telescope-full-pixels/settings.js";
// @ts-ignore
export * as pixelSceneMod from "noita-telescope-full-pixels/pixel_scene_generation.js";
// @ts-ignore
export * as unlocksMod from "noita-telescope-full-pixels/unlocks.js";
// @ts-ignore — Vite resolves the selected JavaScript fork.
export * as tileGenMod from "noita-telescope-full-pixels/tile_generator.js";
// @ts-ignore — Vite resolves the selected JavaScript fork.
export * as genConfigMod from "noita-telescope-full-pixels/generator_config.js";
// @ts-ignore — Vite resolves the selected JavaScript fork.
export * as pngSanitizerMod from "noita-telescope-full-pixels/png_sanitizer.js";
// @ts-ignore — Vite resolves the selected JavaScript fork.
export * as appMod from "noita-telescope-full-pixels/app.js";
// Shared by the scanner and the desktop world compiler.
// @ts-ignore — Vite resolves the full-pixel fork.
export * as nollaPrngMod from "noita-telescope-full-pixels/nolla_prng.js";
// @ts-ignore
export * as wandConfigMod from "noita-telescope-full-pixels/wand_config.js";
// @ts-ignore
export * as miscGenMod from "noita-telescope-full-pixels/misc_generation.js";
// @ts-ignore
export * as perksMod from "noita-telescope-full-pixels/perks.js";
