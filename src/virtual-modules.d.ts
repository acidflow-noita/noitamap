/// <reference path="./worldgen/biome-flags-input.d.ts" />
/// <reference path="./worldgen/materials/input.d.ts" />
/// <reference path="./worldgen/upng-js.d.ts" />

declare module 'virtual:noitamap-ng-landmarks' {
  const masks: { x: number; y: number; width: number; height: number; bits: string; densityBits?: string }[] | null;
  export default masks;
}

declare module "virtual:noitamap-pro" {
  export function init(hooks: NoitamapProHooks): Promise<void>;
}

declare module "virtual:noitamap-public-report" {
  export function init(hooks: NoitamapProHooks): Promise<void>;
}

// The two reference libraries are JavaScript. Vite checks each named export.
declare module "noita-telescope/*";
declare module "noita-telescope-full-pixels/*";

declare module "virtual:noitamap-sky-strips" {
  const indices: Partial<Record<import('./sky/modes').SkyMode, import('./sky/matte-strips').SkyStripIndex>>;
  export default indices;
}

declare module "virtual:noitamap-scene-assets" {
  export const provenance: string;
  export const packs: Record<"full" | "approx" | "pixels", {
    url: string; scenes: number; bytes: number;
    texturePeriods?: Record<string, [number, number]>;
    loadPlacement?: () => Promise<import('./telescope/worker-scenes').WorkerScenes | undefined>;
  }>;
}
declare module "virtual:noitamap-telescope-asset-identity" {
  export const wrapsCaveTexture: boolean;
  export const provenance: string;
}
declare module 'virtual:instant-terrain-shaders' {
  export const TERRAIN_FS: string;
  export const TERRAIN_VS: string;
}
declare module 'virtual:noitamap-cavern-edges' {
  const sheet: Awaited<ReturnType<typeof import('../build_scripts/cavern-edges').buildCavernEdges>>;
  export default sheet;
}
declare module "virtual:noitamap-data-archives" {
  export const archiveRevisions: Record<string, string>;
  export const biomeBackgroundRevisions: Record<string, string>;
}
declare module "virtual:noitamap-telescope-templates" {
  const templates: import('../build_scripts/runtime-assets').RuntimeAssetIndex;
  export const wangPage: import('./telescope/wang-page').WangPage | null;
  export const packedTemplates: Record<string, [width: number, height: number, colors: number, encoded: string]>;
  export default templates;
}
declare module "virtual:noitamap-asset-pages" {
  export const templeShelfPng: string;
  export const openingAssets: {
    main: import('../build_scripts/runtime-assets').RuntimeAssetIndex;
    missing: string[];
    backgrounds: import('../build_scripts/runtime-assets').RuntimeAssetIndex;
  };
  export const assetManifests: Record<string, { file: string; revision: string; bytes: number }>;
  export const warmPages: { file: string; revision: string; bytes: number }[];
}
declare module "virtual:noitamap-eye-art" {
  export const glyphs: number[][];
  export const messages: Record<string, string[]>;
}
declare module "virtual:noitamap-marker-atlas" {
  export function startupIcon(path: string): string;
  export const filterIcons: Record<string, string>;
  export const collectedOrbIcon: string;
  export const sheetUrl: string;
  export const fallbackSheetUrl: string | undefined;
  export const sheetRevision: string;
  export const revision: string;
  export const url: string;
}
declare module "virtual:noitamap-packed-textures" {
  const textures: Record<string, { url: string; bytes: number; palette?: number; means?: number[] }>;
  export default textures;
}
declare module "virtual:noitamap-packed-effects" {
  const effects: Record<string, { url: string; bytes: number }>;
  export default effects;
}
