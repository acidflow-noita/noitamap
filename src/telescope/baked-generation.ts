import { bakedImages } from './baked-tile-cache';
import { generationPackFile, readGenerationPack, validGenerationPack } from './baked-generation-pack';
import { bakedWorldMembers } from "./world-coverage";
import { reconcileTempleCrystals } from "./temple-crystals";
import { TEMPLE_OBJECTS_VERSION } from "./temple-objects";
import { repairSnowyChasmItems } from "./snowy-chasm-items";
import { finalizeGeneration } from "./finalize-generation";
import { getAllPOIsFlat } from "./poi-inventory";
import { PHYSICS_SPRITES_VERSION, reconcileScaleStones } from './scale-stones';
import { MIMIC_SPRITES_VERSION } from './poi-mimics';
import { WAND_POSITION_VERSION } from './wand-position';
import { createReportInventorySnapshot, readReportInventorySnapshot, sliceReportInventorySnapshot, type ReportInventorySnapshot } from "../report-inventory";
import { getStartingLoadout } from "./starting-equipment/loadout.js";
/**
 * baked-generation.ts
 *
 * Bakes the full telescope generation result (POIs, pixel-scene placements,
 * biome map) into a static JSON artifact and loads it back on the live map.
 *
 * Flow:
 *   - bake page: build-daily-seed-images.cjs calls the dev hook
 *     window.noitamap.exportGenerationData() -> serializeGenerationForBake()
 *     and writes <state>/generation.json next to the region manifest.
 *   - stitch-dzis.cjs splits that file per world (left/middle/right) into each
 *     CF Static Assets deploy root, alongside the DZIs.
 *   - native baker: publishes both generation.json and a verified compact file.
 *   - live map: fetchBakedGeneration() reads the version advertised by each
 *     manifest, with the original JSON as a fallback.
 *     dynamic-map.ts then renders WITHOUT ever initializing telescope: no
 *     wasm, no generation, no data.zip on the critical path.
 *
 * The serialized shape deliberately mirrors the IndexedDB cache entry in
 * tile-cache.ts (minus tileLayers, which only the live-composite path needs),
 * so hydration is the same reconstruction getCachedGeneration performs.
 */

import type { GenerationResult } from "./telescope-adapter";
import { originFor, type World, type WorldRenderIds, type BakedMapPrefix, type BakedDziProbeOk } from "./baked-dzi-loader";
import { incompatiblePlacements } from "./baked-placements";
import { readMapAsset } from "../asset-transfer";
import priorLukki from './legacy-lukki-poses.json';
import { restoreWallPoses } from './lukki-records';

export const BAKED_GENERATION_VERSION = 1;
export const CREATURE_SPRITES_VERSION = 6;

export interface BakedGenerationFile {
  version: number;
  placementVersion?: number;
  /** Absent in legacy bakes whose decoration pixels omitted some mimics. */
  mimicSpritesVersion?: number;
  physicsSpritesVersion?: number;
  creatureSpritesVersion?: number;
  templeShelvesBaked?: boolean;
  templeCardsSettled?: boolean;
  wandPositionVersion?: number;
  templeObjectVersion?: number;
  lukkiPoses?: Record<number, string>;
  spellLandings?: Record<number, string>;
  templeCrystalVersion?: number;
  /** Optional validated-by-consumer report snapshot; older bakes omit it. */
  sage?: unknown;
  /** Selected-seed counts, scoped to this file's horizontal worlds. */
  reportInventory?: ReportInventorySnapshot;
  seed: number;
  dailySeed?: boolean;
  gameMode?: string;
  renderId?: string;
  generatedAt?: string;
  calendar?: { month: number; day: number };
  skyStartedAt?: number;
  startingLoadoutVersion?: number;
  ngPlus: number;
  isNGP: boolean;
  worldSize: number;
  worldCenter: number;
  /** pw values whose POIs/scenes are present in THIS file (per-world slice). */
  parallelWorlds: number[];
  /** base64 of the Uint32Array biome-map pixels (identical in every slice). */
  biomeDataPixels: string;
  biomeDataW: number;
  biomeDataH: number;
  /** keys "pw,pvt" e.g. "0,0", "-1,0" */
  poisByPW: Record<string, any[]>;
  pixelScenesByPW: Record<string, any[]>;
}

function bufToB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(bin);
}

function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** Browser-side (bake page): serialize the full generation result. */
export function serializeGenerationForBake(result: GenerationResult): BakedGenerationFile | null {
  if (!result || !result.biomeData?.pixels) return null;
  const completed = finalizeGeneration(result);
  result = result.gameMode === "nightmare" ? completed : reconcileScaleStones(reconcileTempleCrystals(result));
  // Serializing old cached POIs is not evidence that their DZI pixels were
  // rebaked. Only preserve a revision already known for every included world.
  const knownMimicSprites = (result.parallelWorlds || [-1, 0, 1]).every(pw => {
    const version = result.bakedMimicSpritesVersionByPW?.[pw];
    return Number.isSafeInteger(version) && version! >= MIMIC_SPRITES_VERSION;
  });
  const physicsVersions = (result.parallelWorlds || [-1, 0, 1]).map(pw => {
    const version = result.bakedPhysicsSpritesVersionByPW?.[pw];
    return Number.isSafeInteger(version) ? version! : 0;
  });
  const physicsVersion = Math.min(PHYSICS_SPRITES_VERSION, ...physicsVersions);
  const creatureVersions = (result.parallelWorlds || [-1, 0, 1]).map(pw => {
    const version = result.bakedCreatureSpritesVersionByPW?.[pw];
    return Number.isSafeInteger(version) ? version! : 0;
  });
  const creatureVersion = Math.min(CREATURE_SPRITES_VERSION, ...creatureVersions);
  const positionedWands = (result.parallelWorlds || [-1, 0, 1]).every(pw => {
    const version = result.bakedWandPositionVersionByPW?.[pw];
    return Number.isSafeInteger(version) && version! >= WAND_POSITION_VERSION;
  });
  const pixelScenesByPW: Record<string, any[]> = {};
  for (const [pw, scenes] of Object.entries(result.pixelScenesByPW || {})) {
    pixelScenesByPW[pw] = (scenes as any[]).map((s) => ({
      x: s.x,
      y: s.y,
      width: s.width,
      height: s.height,
      name: s.name,
      key: s.key,
      variantKey: s.variantKey || "",
      imgData: null,
    }));
  }
  return {
    version: BAKED_GENERATION_VERSION,
    mimicSpritesVersion: knownMimicSprites ? MIMIC_SPRITES_VERSION : undefined,
    lukkiPoses: result.lukkiPoses,
    spellLandings: result.spellLandings,
    creatureSpritesVersion: creatureVersion > 0 ? creatureVersion : undefined,
    templeShelvesBaked: result.parallelWorlds?.every(pw => result.bakedTempleShelves?.includes(pw)) || undefined,
    templeCardsSettled: result.parallelWorlds?.every(pw => result.bakedSettledCards?.includes(pw)) || undefined,
    wandPositionVersion: positionedWands ? WAND_POSITION_VERSION : undefined,
    templeObjectVersion: Math.min(TEMPLE_OBJECTS_VERSION, ...(result.parallelWorlds ?? [-1, 0, 1])
      .map(pw => result.bakedTempleObjectVersionByPW?.[pw] ?? 0)) || undefined,
    physicsSpritesVersion: physicsVersions.length && physicsVersion > 0 ? physicsVersion : undefined,
    reportInventory: createReportInventorySnapshot(result.seed,
      getAllPOIsFlat(completed), result.parallelWorlds),
    seed: result.seed,
    dailySeed: result.dailySeed,
    gameMode: result.gameMode,
    calendar: result.calendar,
    skyStartedAt: result.skyStartedAt,
    startingLoadoutVersion: result.startingLoadoutVersion,
    ngPlus: result.ngPlus,
    isNGP: result.isNGP,
    worldSize: result.worldSize,
    worldCenter: result.worldCenter,
    parallelWorlds: result.parallelWorlds || [-1, 0, 1],
    biomeDataPixels: bufToB64(new Uint32Array(result.biomeData.pixels).buffer),
    biomeDataW: result.worldSize,
    biomeDataH: 48,
    poisByPW: result.poisByPW,
    pixelScenesByPW,
  };
}

/** Merge per-world slices and rebuild a render-ready GenerationResult. */
export function hydrateBakedGeneration(files: BakedGenerationFile[], daily = false): GenerationResult {
  const base = files[0];
  const poisByPW: Record<string, any[]> = {};
  const pixelScenesByPW: Record<string, any[]> = {};
  const pws = new Set<number>();
  const bakedMimicSpritesVersionByPW: Record<number, number> = {};
  const bakedCreatureSpritesVersionByPW: Record<number, number> = {};
  const bakedTempleShelves: number[] = [];
  const bakedSettledCards: number[] = [];
  const bakedWandPositionVersionByPW: Record<number, number> = {};
  const bakedTempleObjectVersionByPW: Record<number, number> = {};
  const lukkiPoses: Record<number, string> = {};
  const spellLandings: Record<number, string> = {};
  const bakedSpellRenderIds: Record<number, string> = {};
  const bakedPhysicsSpritesVersionByPW: Record<number, number> = {};
  const reportInventory: ReportInventorySnapshot = { version: 3, seed: base.seed, worlds: {} };
  let inventoryComplete = true;
  let repairedLoadout = false;
  let repairedChasm = false;
  for (const f of files) {
    for (const [key, pois] of Object.entries(f.poisByPW)) {
      // Older daily bakes hardcoded isDaily=false for static spawns. Repair
      // only the loadout metadata; terrain/scenes/other loot remain reusable.
      // Legacy artifacts do not record their calendar. In that case the helper
      // deliberately follows today's local date, just like a live request;
      // this does not reconstruct historical seasonal overrides. New bakes
      // retain their exact generation calendar and already-correct loadout.
      poisByPW[key] = daily && !(f.startingLoadoutVersion! >= 1) && f.ngPlus === 0
        ? pois.map(poi => {
            if (poi.type !== "starting_loadout") return poi;
            repairedLoadout = true;
            return { ...poi, items: getStartingLoadout(f.seed, true, "normal", f.calendar).items };
          })
        : pois;
      if (f.gameMode === 'nightmare' || f.ngPlus > 0) {
        const cleaned = repairSnowyChasmItems(poisByPW[key], f.pixelScenesByPW?.[key] ?? []);
        if (cleaned !== poisByPW[key]) {
          poisByPW[key] = cleaned;
          repairedChasm = true;
        }
      }
    }
    for (const [k, scenes] of Object.entries(f.pixelScenesByPW || {})) {
      pixelScenesByPW[k] = (scenes as any[]).map((s) => ({ ...s, imgElement: null }));
    }
    for (const pw of f.parallelWorlds || []) {
      pws.add(pw);
      bakedPhysicsSpritesVersionByPW[pw] = Number.isSafeInteger(f.physicsSpritesVersion) ? f.physicsSpritesVersion! : 0;
      bakedMimicSpritesVersionByPW[pw] = Number.isSafeInteger(f.mimicSpritesVersion) ? f.mimicSpritesVersion! : 0;
      bakedCreatureSpritesVersionByPW[pw] = Number.isSafeInteger(f.creatureSpritesVersion) ? f.creatureSpritesVersion! : 0;
      if (f.templeShelvesBaked === true) bakedTempleShelves.push(pw);
      if (f.templeCardsSettled === true) bakedSettledCards.push(pw);
      bakedWandPositionVersionByPW[pw] = Number.isSafeInteger(f.wandPositionVersion) ? f.wandPositionVersion! : 0;
      bakedTempleObjectVersionByPW[pw] = Number.isSafeInteger(f.templeObjectVersion) ? f.templeObjectVersion! : 0;
      // Pre-multipart publications contain only bodies. Their archived
      // placements were generated by the same solver on the original seed
      // and calendar. Never apply a repair to a different render or mode.
      const archived = !bakedCreatureSpritesVersionByPW[pw] && f.renderId && Object.hasOwn(priorLukki, f.renderId)
        ? priorLukki[f.renderId as keyof typeof priorLukki] as Record<number, string> : undefined;
      const poses = f.lukkiPoses?.[pw] ?? archived?.[pw];
      if (typeof poses === 'string') lukkiPoses[pw] = restoreWallPoses(poses, f.renderId, pw);
      if (typeof f.spellLandings?.[pw] === 'string') spellLandings[pw] = f.spellLandings[pw];
      else if (f.renderId && !f.spellLandings) bakedSpellRenderIds[pw] = f.renderId;
    }
    const inventory = readReportInventorySnapshot(f.reportInventory, base.seed, f.parallelWorlds || []);
    if (inventory) Object.assign(reportInventory.worlds, sliceReportInventorySnapshot(inventory, f.parallelWorlds || []).worlds);
    else inventoryComplete = false;
  }

  // Same biomeData reconstruction as getCachedGeneration in tile-cache.ts.
  const pixels = new Uint32Array(b64ToBuf(base.biomeDataPixels));
  const w = base.biomeDataW > 0 ? base.biomeDataW : base.worldSize;
  const h = base.biomeDataH > 0 ? base.biomeDataH : 48;
  const heavenPixels = new Uint32Array(pixels.length);
  const hellPixels = new Uint32Array(pixels.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      heavenPixels[y * w + x] = pixels[x % w];
      hellPixels[y * w + x] = pixels[(h - 1) * w + (x % w)];
    }
  }

  const result = finalizeGeneration({
    seed: base.seed,
    dailySeed: daily || base.dailySeed,
    calendar: base.calendar,
    skyStartedAt: base.skyStartedAt,
    startingLoadoutVersion: repairedLoadout ? 1 : base.startingLoadoutVersion,
    sage: files.find(file => (file.sage as any)?.seed === base.seed)?.sage,
    reportInventory: inventoryComplete ? reportInventory : undefined,
    bakedMimicSpritesVersionByPW,
    bakedCreatureSpritesVersionByPW,
    bakedTempleShelves,
    bakedSettledCards,
    bakedWandPositionVersionByPW,
    bakedTempleObjectVersionByPW,
    bakedTrapRenderIds: [...new Set(files.flatMap(f => f.renderId && (f.creatureSpritesVersion ?? 0) < 5 ? [f.renderId] : []))],
    lukkiPoses: Object.keys(lukkiPoses).length ? lukkiPoses : undefined,
    spellLandings: Object.keys(spellLandings).length ? spellLandings : undefined,
    bakedSpellRenderIds: Object.keys(bakedSpellRenderIds).length ? bakedSpellRenderIds : undefined,
    bakedPhysicsSpritesVersionByPW,
    ngPlus: base.ngPlus,
    gameMode: base.gameMode ?? "normal",
    isNGP: base.isNGP,
    worldSize: base.worldSize,
    worldCenter: base.worldCenter,
    parallelWorlds: [...pws].sort((a, b) => a - b),
    biomeData: { pixels, heavenPixels, hellPixels, w, h },
    // Only the live-composite path reads tileLayers; the baked-DZI render
    // path never touches them (biomes come from the CF DZI pyramids).
    tileLayers: [],
    poisByPW,
    pixelScenesByPW,
    eyes: undefined,
  }) as GenerationResult;
  if (repairedLoadout || repairedChasm) result.reportInventory = createReportInventorySnapshot(result.seed,
    getAllPOIsFlat(result), result.parallelWorlds);
  return result;
}

/**
 * Fetch + validate generation.json from each world worker. All-or-nothing,
 * mirroring the DZI probe: a partial POI set would render a half-empty map.
 * Return null on a miss so the caller can retry the published revision.
 */
export async function fetchBakedGeneration(
  prefix: BakedMapPrefix,
  worlds: World[],
  seed: number,
  revision?: string | WorldRenderIds,
  { includesCaptureEdges = false, publicationTimes, packs, signal }: {
    includesCaptureEdges?: boolean;
    publicationTimes?: WorldRenderIds;
    packs?: BakedDziProbeOk['generationPacks'];
    signal?: AbortSignal;
  } = {},
): Promise<(GenerationResult & {
  worldRenderIds?: WorldRenderIds;
  worldPublishedAt?: WorldRenderIds;
  verifiedDaily?: boolean;
}) | null> {
  if (signal?.aborted) return null;
  const download = (url: string, idleMs: number) => readMapAsset(
    transfer => fetch(url, { signal: transfer, priority: 'high' }),
    async response => response.ok ? response.blob() : null,
    { signal, idleMs },
  );
  try {
    const verified = new Set<World>();
    const files = await Promise.all(
      worlds.map(async (w) => {
        const url = originFor(prefix, w) + "/generation.json";
        const renderId = typeof revision === "object" ? revision[w] ?? String(seed) : revision;
        const expectedTime = publicationTimes?.[w];
        const ngPlus = prefix.startsWith("ng-plus-");
        const owner = prefix === 'nightmare' ? 'nightmare' : (ngPlus ? 'ng1:' : 'regular:') + seed;
        const key = 'generation/' + owner + '/' + w;
        function validated(j: BakedGenerationFile | null) {
          if (!j || j.version !== BAKED_GENERATION_VERSION || j.seed !== seed || !j.biomeDataPixels ||
              incompatiblePlacements(j)) return null;
          if (expectedTime && j.generatedAt && expectedTime !== j.generatedAt) return null;
          if (prefix === "nightmare" || ngPlus) {
            const pw = { left: -1, middle: 0, right: 1 }[w];
            const expected = bakedWorldMembers(pw, includesCaptureEdges ? "nightmare" : "normal", ngPlus);
            if (!renderId || j.renderId !== renderId || j.gameMode !== (ngPlus ? "normal" : "nightmare") || j.ngPlus !== (ngPlus ? 1 : 0) ||
              !!j.isNGP !== ngPlus || !!j.dailySeed !== ngPlus || j.worldSize !== 64 || j.worldCenter !== 32 || j.biomeDataW !== 64 || j.biomeDataH !== 48 ||
              j.parallelWorlds?.length !== expected.length || !expected.every(id => j.parallelWorlds.includes(id) &&
                Array.isArray(j.poisByPW?.[id + ",0"]) && Array.isArray(j.pixelScenesByPW?.[id + ",0"]))) return null;
            if (!j.poisByPW?.[pw + ",0"]?.length) return null;
          } else if ((j.gameMode ?? "normal") !== "normal" || (j.ngPlus ?? 0) !== 0) return null;
          return j;
        }
        const info = packs?.[w];
        if (renderId && expectedTime && validGenerationPack(info) &&
            typeof DecompressionStream === 'function' && globalThis.crypto?.subtle) {
          // Old browsers, stale publications and unsupported compressors keep
          // using generation.json. Never reuse a pack from another manifest.
          const part = 'packed-' + key;
          const read = async (blob: Blob) => {
            const file = validated(await readGenerationPack(blob, info));
            const pw = { left: -1, middle: 0, right: 1 }[w];
            if (!file || file.renderId !== renderId || file.generatedAt !== expectedTime ||
                !file.parallelWorlds?.includes(pw) || !Array.isArray(file.poisByPW?.[pw + ',0']) ||
                !Array.isArray(file.pixelScenesByPW?.[pw + ',0'])) return null;
            // Marker records point into ordered POI arrays. Only modern, verified
            // one-world packs can share them. JSON and calendar repairs stay uncached.
            if (prefix === 'daily' && file.startingLoadoutVersion === 1 && file.placementVersion === 1 &&
                file.dailySeed === true && file.gameMode === 'normal' && file.ngPlus === 0 &&
                !file.isNGP && file.worldSize === 70 && file.worldCenter === 35 &&
                file.biomeDataW === 70 && file.biomeDataH === 48 && file.parallelWorlds.length === 1 &&
                Object.keys(file.poisByPW).length === 1 && Object.keys(file.pixelScenesByPW).length === 1)
              verified.add(w);
            return file;
          };
          const hit = await bakedImages.get(part, owner);
          if (signal?.aborted) return null;
          if (hit) {
            const file = await read(hit.blob).catch(() => null);
            if (file) return file;
          }
          try {
            const blob = await download(originFor(prefix, w) + '/' + generationPackFile + '?v=' + info.sha256, 10_000);
            if (blob && !signal?.aborted) {
              const file = await read(blob);
              if (file) {
                void bakedImages.put(part, blob, null, undefined, owner);
                return file;
              }
            }
          } catch { /* The original metadata remains independently readable. */ }
        }
        // A superseded seed cannot start the much larger JSON fallback.
        if (signal?.aborted) return null;
        const saved = await bakedImages.get(key, owner);
        if (signal?.aborted) return null;
        if (saved) {
          try {
            const file = validated(JSON.parse(await saved.blob.text()));
            if (file?.renderId && file.generatedAt && (file.renderId === renderId || renderId === String(seed) || !renderId)) return file;
          } catch { /* An invalid cache entry can be replaced by the publication. */ }
        }
        const query = new URLSearchParams();
        if (renderId) query.set('v', renderId);
        if (expectedTime) query.set('published', expectedTime);
        const blob = await download(query.size ? url + '?' + query : url, prefix === 'nightmare' ? 10_000 : 30_000);
        if (!blob || signal?.aborted) return null;
        const file = validated(JSON.parse(await blob.text()));
        if (file?.renderId && file.generatedAt && (!renderId || renderId === String(seed) || renderId === file.renderId))
          void bakedImages.put(key, blob, null, undefined, owner);
        return file;
      }),
    );
    const slices = files.filter((file): file is BakedGenerationFile => file !== null);
    if (signal?.aborted || !slices.length || slices.length !== worlds.length) return null;
    const worldRenderIds = Object.fromEntries(slices.map((file, i) => [worlds[i], file.renderId]));
    const worldPublishedAt = Object.fromEntries(slices.map((file, i) => [worlds[i], file.generatedAt]));
    const verifiedDaily = verified.size === 3 && worlds.length === 3;
    return { ...hydrateBakedGeneration(slices, prefix !== "nightmare"), worldRenderIds, worldPublishedAt, verifiedDaily };
  } catch (e) {
    if (!signal?.aborted) console.warn("[baked-generation] fetch failed:", e);
    return null;
  }
}
