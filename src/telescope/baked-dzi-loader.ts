import { isConstrainedConnection } from '../map-connection';
import { loadRasterTile } from '../osd-pixel-rendering';
import { validGenerationPack, type GenerationPack } from './baked-generation-pack';
import { incompatiblePlacements } from './baked-placements';
import { bakedTileReader, fetchBakedTile, type BakedTileIndex } from './baked-tile-cache';
import type { BakedIndexExtras } from './baked-tile-index';
import { confirmBakedPublication } from './baked-retention-client';
import { legacyFinalCrystalGhosts, TEMPLE_CRYSTAL_VERSION, type CrystalPoint } from "./temple-crystals";
import { legacyScaleShapes, legacyStatueShape, PHYSICS_SPRITES_VERSION, SCALE_STONES_VERSION } from "./scale-stones";
import { MOON_LAYER_VERSION } from "./quest-moon";
import { bakedWorldSpan } from "./world-coverage";
import { takeInitialDailyResponse } from '../data_sources/daily_seed';
import { isGLTerrainEnabled } from "../renderer_settings";
import { TERRAIN_VERSION } from "./terrain-metadata";
import { beginDailyBakeCheck, type DailyMapPrefix } from './daily-bake-status';
import { CAPTURED_FLUID_VERSION } from '../liquids/mask-codec';
import { bakedSkyOverviewName, skyOverviewVersion } from '../sky/overview';
import type { ImageJob, TiledImage, TileInvalidatedEvent, Viewer } from 'openseadragon';
import { bakedPhysicsRegionReader, createPhysicsTileRepair, legacyChasmPatches } from './legacy-physics-tiles';
import type { MarkerItem } from './poi-spatial-index';
import type { GenerationResult } from './telescope-adapter';
import { creatureArchive, decodeCreatureTiles, loadCreatureTiles } from './legacy-creature-tiles';
import { oldBossCrop } from './legacy-boss-crops';
import { oldTempleSpellCrop } from './temple-shop-shelves';
import { oldShopWandCrop } from './wand-position';
import { oldPacifistChestCrop } from './temple-objects';
import { setBakedCutouts } from './baked-cutouts';
/**
 * baked-dzi-loader.ts
 *
 * Probes the daily-bake CF Static Assets workers for a given seed and, when
 * all three worlds (left/middle/right) respond with a matching seed, adds
 * their DZI pyramids to OSD as a drop-in replacement for the live biome
 * composite phase.
 *
 * All three worlds must match before any baked layer is attached. If NG+1
 * has no publication for this seed yet, the caller may generate it locally.
 */

const WORLDS = ['left', 'middle', 'right'] as const;
export type World = (typeof WORLDS)[number];
export type WorldRenderIds = Partial<Record<World, string>>;
export type BakedMapPrefix = DailyMapPrefix | 'nightmare';

// Remember a publication across map switches if its origin temporarily goes offline.
const publishedNGPlus = new Map<BakedMapPrefix, number>();

declare const OpenSeadragon: any;

type PixelPoint = { x: number; y: number };
type CroppableDzi = {
  getContentSize(): PixelPoint;
  setCroppingPolygons(polygons: PixelPoint[][]): void;
};
const bakedImagesByPlacement = new WeakMap<BakedDziPlacement, { item: TiledImage & CroppableDzi; osd: Viewer }>();
const oldCreatures = new WeakSet<BakedDziPlacement>();
const priorBodies = new WeakMap<BakedDziPlacement, Array<PixelPoint & { w: number; h: number }>>();

/**
 * Per-PW DZI placement read out of a world's manifest. Coordinates match the
 * OSD-coord output of build-daily-seed-images.cjs (1:1 with live render).
 */
export interface BakedDziPlacement {
  pw: number;
  /** The verified Regular bake already supplies its upper basins and portal centers. */
  basinVersion?: number;
  /** Legacy (pre-merge bakes had one DZI per heaven/main/hell slot). Merged
   *  per-world DZIs span all three slots and omit it. */
  pvt?: number;
  /** Absolute DZI URL on a CF worker, e.g.
   *  https://daily-middle.acidflow.stream/dynamic-daily-middle.dzi */
  dziUrl: string;
  /** Both quest sites are empty in the terrain. Their foreground follows the current save. */
  neutralMoons?: true;
  legacyCrystalGhosts?: CrystalPoint[];
  legacyScaleStones?: true;
  /** Older decorations can contain a 12px nugget at a statue entity's center. */
  legacyStatueCenters?: PixelPoint[];
  /** Top-left in OSD coords (seed-anchored world coords). */
  x: number;
  y: number;
  /** Width of the placed image in OSD coords. */
  width: number;
  /** Per-bake cache-bust token (manifest generatedAt, else seed). Appended as
   *  ?v= so a new daily bake on the same worker origin isn't served stale. */
  bust: string;
  publication?: string;
  tileOwner?: string;
  tileIndex?: BakedTileIndex;
  /** Optional material-derived refraction mask; absent on older bakes. */
  liquidMask?: { url: string; bytes: number; sha256: string; preservesCapturedFluids?: boolean };
}

export interface BakedSky {
  skyStartedAt?: number;
  skyOverviewUrl?: string;
}

export interface BakedDziProbeOk extends BakedSky {
  baked: true;
  /** "daily" or "previous-daily" — picked by the caller based on which seed
   *  we matched against. Useful for debugging. */
  prefix: BakedMapPrefix;
  placements: BakedDziPlacement[];
  renderId?: string;
  /** The origins can briefly serve different revisions during a Regular Daily deployment. */
  worldRenderIds?: WorldRenderIds;
  generationPacks?: Partial<Record<World, GenerationPack>>;
  /** Old fixed bakes cover only three native worlds; new side pages include the capture margins. */
  includesNightmareEdges?: boolean;
  /** All three pyramids baked their crystals from actual altar scenes. */
  sceneBasedTempleCrystals?: boolean;
  /** True when the bake's pixels already include scenes + POI sprites (the
   *  node compositor alpha-blended decoration cells onto each region full
   *  before stitching). The live render can skip addPixelScenes() and the
   *  marker tile source when this is set — clicks still work via the
   *  spatial index built off generation.json. False on legacy bakes that
   *  only carry biome bgs. */
  decorationsBaked: boolean;
  /** Every displayed world is already a completed full-pixel bake. */
  fullPixelsBaked: boolean;
}
export interface BakedDziProbeMiss {
  baked: false;
  /** Reason captured for logs/telemetry — never user-facing. */
  reason: string;
  unpublishedNGPlus?: true;
  /** Regenerate the whole map before attaching any incompatible pixels. */
  incompatiblePlacements?: true;
  skyStartedAt?: number;
}
export type BakedDziProbeResult = BakedDziProbeOk | BakedDziProbeMiss;

interface PerWorldManifestRegion {
  pw: number;
  /** Absent in merged per-world manifests (one DZI spans all three slots). */
  pvt?: number;
  dzi: string;
  minX: number;
  minY: number;
  fullW: number;
  fullH: number;
}
interface PerWorldManifest {
  seed: number;
  basinVersion?: number;
  placementVersion?: number;
  gameMode?: string;
  ngPlus?: number;
  generatedAt?: string;
  skyStartedAt?: number;
  skyOverviewVersion?: number;
  world: World;
  generationPack?: GenerationPack;
  tileIndex?: BakedIndexExtras & { version: number; sha256: string; generatedAt: string; tileSize: number };
  /** Set by build-daily-seed-images.cjs when the upscale step blended pixel
   *  scenes + POI sprites into the region fulls before stitch. */
  baked?: boolean;
  complete?: boolean;
  terrainVersion?: string;
  templeCrystalVersion?: number;
  physicsSpritesVersion?: number;
  moonLayerVersion?: number;
  renderId?: string;
  liquidMask?: { version: number; capturedVersion?: number; path: string; bytes: number; sha256: string; seed: number; renderId: string };
  regions: PerWorldManifestRegion[];
}

/** Explicit local inspection of a completed bake, never enabled in production. */
export function isLocalBakeView(): boolean {
  if (typeof window === 'undefined') return false;
  const { hostname, search } = window.location;
  return (import.meta.env.DEV || ['localhost', '127.0.0.1', '[::1]'].includes(hostname))
    && new URLSearchParams(search).get('bake') === 'local';
}

export function originFor(prefix: BakedMapPrefix, world: World): string {
  if (isLocalBakeView()) return `/__local-bake/${world}`;
  return `https://${prefix}-${world}.acidflow.stream`;
}

function publishedSky(prefix: BakedMapPrefix, middle: PerWorldManifest): BakedSky {
  const clock = middle.skyStartedAt;
  if (typeof clock !== 'number' || !Number.isSafeInteger(clock)) return {};
  const hasOverview = middle.skyOverviewVersion === skyOverviewVersion;
  return { skyStartedAt: clock, ...(hasOverview && {
    skyOverviewUrl: originFor(prefix, 'middle') + '/' + bakedSkyOverviewName(middle.seed, clock),
  }) };
}

type OpeningBatch = NonNullable<Window['__noitamapInitialDaily']>;

/** The document preloads today's three Regular manifests before the app
 * starts. A fast pair can expose one unresponsive connection. Stop watching
 * each fetch at headers, so even a very slow response body finishes intact. */
function watchManifestHeaders(batch: OpeningBatch, requests: Promise<PerWorldManifest | null>[], seed: number) {
  const { manifests, owner, started } = batch;
  // Do not start a new lookup across the UTC rollover or while data saving.
  if (!owner || !manifests || isConstrainedConnection() ||
      Math.floor(started / 86400000) !== Math.floor((started + 15000) / 86400000)) return;
  let closed = false, verified = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  requests.forEach((request, i) => {
    void request.then(m => {
      if (closed || owner.aborted || !m || m.world !== WORLDS[i] || m.seed !== seed ||
          m.gameMode !== 'normal' || m.ngPlus !== 0 || !m.complete || !m.baked || !m.renderId ||
          incompatiblePlacements(m)) return;
      if (++verified !== 2 || manifests.size !== 1) return;
      const age = Date.now() - started;
      if (age < 0 || age > 1200) return;
      const due = started + Math.max(2500, age * 5);
      timer = setTimeout(() => {
        const now = Date.now();
        if (closed || owner.aborted || manifests.size !== 1 || globalThis.document?.hidden ||
            globalThis.navigator?.onLine === false || isConstrainedConnection() || now < due - 5 || now - due > 1000) return;
        const last = manifests.values().next().value!;
        if (!last.deadline.aborted) last.controller.abort();
      }, due - Date.now());
    });
  });
  return () => { closed = true; clearTimeout(timer); };
}

async function fetchWorldManifest(
  prefix: BakedMapPrefix,
  world: World,
  stop: AbortSignal,
  signal?: AbortSignal,
  opening?: OpeningBatch,
): Promise<PerWorldManifest | null> {
  try {
    const origin = originFor(prefix, world);
    const url = `${origin}/manifest.json`;
    const initial = signal || prefix === 'nightmare' ? undefined : takeInitialDailyResponse(url);
    const held = initial && opening?.manifests?.get(url);
    let resp: Response;
    if (initial && held && opening?.owner) {
      try { resp = await initial; }
      catch {
        if (!held.controller.signal.aborted || held.deadline.aborted || stop.aborted || opening.owner.aborted)
          return null;
        // Revalidate the same URL, within the original parser deadline.
        // Never derive the missing publication or sky clock from its peers.
        resp = await fetch(url, { cache: 'no-cache',
          signal: AbortSignal.any([stop, opening.owner, held.deadline]) });
      } finally { opening.manifests?.delete(url); }
    } else if (initial) resp = await initial;
    else {
      const deadline = signal ?? AbortSignal.timeout(prefix === 'nightmare' || prefix.startsWith('ng-plus-') ? 2500 : 15000);
      resp = await fetch(url, {
        cache: signal ? 'no-cache' : 'default',
        signal: typeof AbortSignal.any === 'function' ? AbortSignal.any([stop, deadline]) : deadline,
      });
    }
    if (!resp.ok) return null;
    const m = (await resp.json()) as PerWorldManifest;
    if (held?.controller.signal.aborted && (m?.world !== world || !m.baked || !m.complete ||
        !m.renderId || opening?.owner?.aborted || held.deadline.aborted)) return null;
    if (!m || typeof m.seed !== 'number' || !Array.isArray(m.regions) || m.regions.length === 0) {
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

/**
 * Probe all three worlds for the given seed. Resolves with `baked: true`
 * iff all three manifests load AND every one reports the requested seed.
 *
 * `prefix` is either "daily" (today's bake) or "previous-daily" (yesterday's).
 * The caller picks based on what `fetchDailySeed`/`fetchPreviousDailySeed`
 * returned for the seed being rendered.
 */
export async function probeBakedDZIs(
  prefix: BakedMapPrefix,
  requestedSeed: number | Promise<number>,
  signal?: AbortSignal,
  onSky?: (seed: number, sky: BakedSky, generatedAt?: string) => void,
  manageRetention = true
): Promise<BakedDziProbeResult> {
  const checked = Date.now();
  const stop = new AbortController();
  const opening = prefix === 'daily' && !signal && manageRetention && !isLocalBakeView() &&
    typeof window !== 'undefined' ? window.__noitamapInitialDaily : undefined;
  const requests = WORLDS.map(w => fetchWorldManifest(prefix, w, stop.signal, signal, opening));
  const middleIndex = WORLDS.indexOf('middle');
  const seed = typeof requestedSeed === 'number' ? requestedSeed : await requestedSeed;
  const unwatch = opening && watchManifestHeaders(opening, requests, seed);
  const report = prefix === 'nightmare' || isLocalBakeView() ? undefined : beginDailyBakeCheck(prefix, seed);
  const finish = (result: BakedDziProbeResult): BakedDziProbeResult => {
    unwatch?.();
    report?.(signal?.aborted ? 'unknown' : result.baked ? 'ready' : 'unavailable');
    return result;
  };
  const ngPlus = prefix.startsWith('ng-plus-');
  const middle = await requests[middleIndex];
  const matches = middle?.world === 'middle' && middle.seed === seed &&
    (middle.gameMode ?? 'normal') === (prefix === 'nightmare' ? 'nightmare' : 'normal') &&
    (middle.ngPlus ?? 0) === (ngPlus ? 1 : 0);
  const incompatible = () => finish({ baked: false, incompatiblePlacements: true,
    skyStartedAt: matches && Number.isSafeInteger(middle.skyStartedAt) ? middle.skyStartedAt : undefined,
    reason: `Incompatible spawn placements for ${prefix} seed ${seed}` });
  if (matches && !signal?.aborted) {
    // Only the middle world supplies the sky clock. If its pixels are
    // obsolete, neither side can make this a coherent publication.
    if (incompatiblePlacements(middle)) {
      stop.abort();
      return incompatible();
    }
    onSky?.(seed, publishedSky(prefix, middle), middle.generatedAt);
  }
  const manifests = await Promise.all(requests);
  if (manifests.some(m => m?.seed === seed && incompatiblePlacements(m))) return incompatible();
  const publicationKey = `noitamap-published-seed:${prefix}`;
  if (ngPlus && !publishedNGPlus.has(prefix)) {
    try {
      const stored = localStorage.getItem(publicationKey);
      if (stored !== null) publishedNGPlus.set(prefix, Number(stored));
    } catch { /* Storage is optional. */ }
  }
  if (ngPlus && !signal?.aborted && publishedNGPlus.get(prefix) !== seed &&
    !manifests.some(m => m?.seed === seed && m.gameMode === 'normal' && m.ngPlus === 1)) {
    return finish({ baked: false, unpublishedNGPlus: true, reason: `No NG+1 publication for ${prefix} seed ${seed}` });
  }
  const includesNightmareEdges = prefix === 'nightmare'
    ? manifests[0]?.regions[0]?.fullW === bakedWorldSpan(-1, 64 * 512, 'nightmare').width
    : undefined;

  for (let i = 0; i < WORLDS.length; i++) {
    const m = manifests[i];
    if (!m) return finish({ baked: false, reason: `manifest missing/invalid for ${prefix}-${WORLDS[i]}` });
    if (isGLTerrainEnabled() && (m.terrainVersion !== TERRAIN_VERSION || m.complete !== true)) {
      return finish({ baked: false, reason: `${prefix}-${WORLDS[i]} is not a completed ${TERRAIN_VERSION} bake` });
    }
    if (prefix === 'nightmare' || ngPlus) {
      const pw = { left: -1, middle: 0, right: 1 }[WORLDS[i]];
      const region = m.regions[0];
      const span = bakedWorldSpan(pw, 64 * 512, includesNightmareEdges ? "nightmare" : "normal", ngPlus);
      if (m.gameMode !== (ngPlus ? 'normal' : 'nightmare') || m.ngPlus !== (ngPlus ? 1 : 0) || !m.complete || !m.baked ||
        m.terrainVersion !== TERRAIN_VERSION || !m.renderId || m.renderId !== manifests[0]?.renderId ||
        m.world !== WORLDS[i] || m.regions.length !== 1 || region.pw !== pw || region.dzi !== 'map.dzi' ||
        region.minX !== span.minX || region.minY !== -62 * 512 ||
        region.fullW !== span.width || region.fullH !== 144 * 512)
        return finish({ baked: false, reason: `Incomplete or mismatched ${ngPlus ? 'NG+1' : 'Nightmare'} bake` });
    } else if ((m.gameMode ?? 'normal') !== 'normal' || (m.ngPlus ?? 0) !== 0) {
      return finish({ baked: false, reason: 'Incorrect Daily game mode' });
    }
    if (m.seed !== seed) {
      return finish({
        baked: false,
        reason: `${prefix}-${WORLDS[i]} manifest seed ${m.seed} != requested ${seed}`,
      });
    }
  }

  const placements: BakedDziPlacement[] = [];
  // Decorations are considered baked only when ALL three world manifests
  // report it. A mixed set means a stale prev-daily worker still serves a
  // legacy bake without baked sprites; falling back to the live decor layer
  // for the whole map keeps rendering consistent.
  let decorationsBaked = true;
  for (let i = 0; i < WORLDS.length; i++) {
    const m = manifests[i]!;
    if (!m.baked) decorationsBaked = false;
    // The early stitcher emitted baked:false (or omitted it before it
    // supported decorations). Those tiles contain only biome artwork.
    // Native full-pixel bakes already contain their Moons until version 1.
    const backgroundOnly = !m.baked && m.complete === undefined && m.terrainVersion === undefined;
    const neutralMoons = m.moonLayerVersion === undefined ? backgroundOnly : m.moonLayerVersion === MOON_LAYER_VERSION;
    const origin = originFor(prefix, WORLDS[i]);
    // Per-bake token: prefer the manifest timestamp, fall back to the seed.
    // Stable within a bake (tiles stay browser-cached all day) but changes on
    // every re-bake, so a new daily isn't served stale from the HTTP cache.
    const bust = (m.generatedAt && String(m.generatedAt)) || String(m.seed);
    const mask = m.liquidMask;
    const liquidMask = mask?.version === 1 && mask.path === 'liquid-mask.bin' && mask.seed === seed &&
      typeof m.renderId === 'string' && mask.renderId === m.renderId &&
      Number.isSafeInteger(mask.bytes) && mask.bytes >= 12 && mask.bytes <= 25 * 1024 * 1024 &&
      /^[a-f0-9]{64}$/.test(mask.sha256)
      ? { url: `${origin}/${mask.path}?v=${mask.sha256}`, bytes: mask.bytes, sha256: mask.sha256,
        preservesCapturedFluids: mask.capturedVersion === CAPTURED_FLUID_VERSION }
      : undefined;
    for (const r of m.regions) {
      placements.push({
        pw: r.pw,
        ...(!ngPlus && prefix !== 'nightmare' && m.baked && m.basinVersion != null &&
          { basinVersion: m.basinVersion }),
        ...(neutralMoons ? { neutralMoons: true as const } : {}),
        pvt: r.pvt,
        dziUrl: `${origin}/${r.dzi}`,
        x: r.minX,
        y: r.minY,
        width: r.fullW,
        bust,
        ...(m.complete && m.renderId && m.generatedAt && { tileOwner: prefix === 'nightmare' ? 'nightmare' :
          (ngPlus ? 'ng1:' : 'regular:') + seed, publication: JSON.stringify(
          [m.gameMode ?? 'normal', m.ngPlus ?? 0, seed, m.world, r.dzi, m.renderId, bust]),
          ...(m.tileIndex?.version === 1 && m.tileIndex.generatedAt === bust && m.regions.length === 1 &&
            Number.isSafeInteger(r.fullW) && r.fullW > 0 && r.fullW <= 262144 &&
            Number.isSafeInteger(r.fullH) && r.fullH > 0 && r.fullH <= 262144 &&
            m.tileIndex.tileSize === 512 && /^[a-f0-9]{64}$/.test(m.tileIndex.sha256) && {
            tileIndex: { url: origin + '/tile-hashes-' + m.tileIndex.sha256 + '.bin',
              ...(m.tileIndex.overview && { overview: m.tileIndex.overview }),
              ...(m.tileIndex.gzip === true && { gzip: true as const }),
              sha256: m.tileIndex.sha256, width: r.fullW, height: r.fullH, tileSize: m.tileIndex.tileSize },
          }),
        }),
        ...(!ngPlus && prefix !== 'nightmare' && m.baked && (m.templeCrystalVersion ?? 0) < TEMPLE_CRYSTAL_VERSION && !r.pvt
          ? { legacyCrystalGhosts: legacyFinalCrystalGhosts(r.pw, 70) } : {}),
        ...(!ngPlus && prefix !== 'nightmare' && m.baked && !r.pw && !r.pvt && (m.physicsSpritesVersion ?? 0) < SCALE_STONES_VERSION
          ? { legacyScaleStones: true as const } : {}),
        ...(m.baked && (m.physicsSpritesVersion ?? 0) < PHYSICS_SPRITES_VERSION ? { legacyStatueCenters: [] } : {}),
        ...(liquidMask ? { liquidMask } : {}),
      });
    }
  }
  const fullPixelsBaked = manifests.every(m => m?.terrainVersion === TERRAIN_VERSION && m.complete === true);
  const sceneBasedTempleCrystals = manifests.every(m => (m?.templeCrystalVersion ?? 0) >= TEMPLE_CRYSTAL_VERSION);
  if (ngPlus) {
    publishedNGPlus.set(prefix, seed);
    try { localStorage.setItem(publicationKey, String(seed)); } catch { /* Storage is optional. */ }
  }
  const worldRenderIds = Object.fromEntries(WORLDS.map((world, i) => [world, manifests[i]?.renderId]));
  const generationPacks: BakedDziProbeOk['generationPacks'] = {};
  for (const [i, world] of WORLDS.entries()) {
    const file = manifests[i]!;
    if (file.world === world && file.complete && file.renderId && file.generatedAt && validGenerationPack(file.generationPack))
      generationPacks[world] = file.generationPack;
  }
  const renderId = worldRenderIds.left;
  if (manageRetention && !signal?.aborted) confirmBakedPublication(prefix, seed, placements, checked);
  return finish({ baked: true, prefix, placements, decorationsBaked, fullPixelsBaked,
    ...publishedSky(prefix, middle!),
    ...(Object.keys(generationPacks).length && { generationPacks }),
    ...(WORLDS.every(world => worldRenderIds[world] === renderId) ? { renderId } : { worldRenderIds }),
    includesNightmareEdges, sceneBasedTempleCrystals });
}

// The public tile endpoint revalidates even when its URL names an exact bake.
// OSD's normal <img> loader cannot ask the HTTP cache for that stored response.
async function readVersionedTile(src: string, query: string | undefined, read: typeof fetchBakedTile, signal: AbortSignal, retry = false) {
  const mode = retry ? 'reload' : query && src.endsWith(query) ? 'force-cache' : 'default';
  try { return await read(src, mode, signal); }
  catch (error) {
    if (mode !== 'force-cache' || signal.aborted) throw error;
    return read(src, 'reload', signal);
  }
}


// The first Daily tiles can paint before the marker index is ready, or vice versa.
const updateStatueTiles = new WeakMap<BakedDziPlacement, () => void>();
const tileRepairs = new WeakMap<TiledImage, ReturnType<typeof createPhysicsTileRepair>>();
const creatureRepairs = new WeakMap<TiledImage, ReturnType<typeof decodeCreatureTiles>>();
const repairViewers = new WeakSet<Viewer>();

function observeRepairs(osd: Viewer) {
  if (repairViewers.has(osd)) return;
  osd.addHandler('tile-invalidated', repairLoadedTile);
  repairViewers.add(osd);
}

function installCreatureRepair(p: BakedDziPlacement) {
  const image = bakedImagesByPlacement.get(p);
  if (!image || !oldCreatures.has(p)) return;
  const { item, osd } = image;
  const task = loadCreatureTiles(item.source, p);
  if (!task) return;
  void task.then(repair => {
    if (bakedImagesByPlacement.get(p) !== image || creatureRepairs.has(item)) return;
    creatureRepairs.set(item, repair);
    observeRepairs(osd);
    const tiles = osd.tileCache.getLoadedTilesFor(item).filter(t => repair.affected(t.level, t.x, t.y));
    if (tiles.length) return osd.world.requestTileInvalidateEvent(tiles, Date.now(), true);
  }).catch(error => console.warn('[Daily] Creature restoration unavailable', error));
}

async function repairLoadedTile(event: TileInvalidatedEvent) {
  const { tile, tiledImage } = event;
  let repair = tileRepairs.get(tiledImage);
  const { level, x, y } = tile;
  if (!repair?.affected(level, x, y) && !creatureRepairs.get(tiledImage)?.affected(level, x, y)) return;
  const ctx = await event.getData('context2d');
  while (repair?.affected(level, x, y)) {
    await repair.apply(level, x, y, ctx);
    if (await event.outdated()) return;
    const latest = tileRepairs.get(tiledImage);
    if (latest === repair) break;
    repair = latest;
  }
  if (await event.outdated()) return;
  await creatureRepairs.get(tiledImage)?.apply(level, x, y, ctx);
  if (await event.outdated()) return;
  await event.setData(ctx, 'context2d');
}

function installPhysicsRepair(osd: Viewer, item: TiledImage, p: BakedDziPlacement, query: string | undefined, read = fetchBakedTile) {
  const colors = legacyChasmPatches(item.source, p);
  if (!colors && !p.legacyScaleStones && !p.legacyStatueCenters) return;
  const reader = bakedPhysicsRegionReader(item.source, url => readVersionedTile(url, query, read, AbortSignal.timeout(30000)));
  const refresh = (invalidate: boolean) => {
    const shapes = [...(p.legacyScaleStones ? legacyScaleShapes : []), ...(p.legacyStatueCenters ?? []).map(legacyStatueShape)];
    if (!shapes.length && !colors) return;
    const repair = createPhysicsTileRepair(item.source, p, shapes, reader, colors);
    tileRepairs.set(item, repair);
    observeRepairs(osd);
    if (invalidate) {
      const tiles = osd.tileCache.getLoadedTilesFor(item).filter(t => repair.affected(t.level, t.x, t.y));
      if (tiles.length) void osd.world.requestTileInvalidateEvent(tiles, Date.now(), true);
    }
  };
  if (p.legacyStatueCenters) updateStatueTiles.set(p, () => refresh(true));
  refresh(false);
}

export function clipLegacyStatueNuggets(placements: BakedDziPlacement[], markers: MarkerItem[]): void {
  const statues = markers.filter(marker => marker.spriteKey === 'enemy:goldnugget_x' || marker.spriteKey === 'enemy:bloodmoney_x');
  if (!statues.length) return;
  for (const p of placements) {
    if (!p.legacyStatueCenters) continue;
    const centers = new Map<string, PixelPoint>();
    for (const { pw, osdX: x, osdY: y } of statues) {
      if (pw === p.pw) centers.set(`${x},${y}`, { x, y });
    }
    p.legacyStatueCenters = [...centers.values()];
    if (centers.size) updateStatueTiles.get(p)?.();
  }
}

// These rooms use the captured background under a transparent decoration
// layer. Before adding the posed boss, let the old body reveal that background.
// Only markers selected for repair on the matching world reach this function.
export function clipPriorBosses(placements: BakedDziPlacement[], repairs: MarkerItem[], groups?: GenerationResult['poisByPW']) {
  const crops = repairs.map(item => oldBossCrop(item) ?? oldTempleSpellCrop(item.poi) ??
    oldShopWandCrop(item) ?? oldPacifistChestCrop(item))
    .filter(crop => crop !== undefined);
  for (const p of placements) {
    // A world wand moves entirely inside the raster, even if the viewer
    // has no foreground markers to repaint in this publication.
    if (repairs.length || creatureArchive(p)?.exact) {
      oldCreatures.add(p);
      installCreatureRepair(p);
    }
    const here = crops.filter(crop => crop.x >= p.x && crop.x < p.x + p.width);
    // Old Daily decorations include a loose Saha as well as the boss
    // reward. Clear only the loose copy, leaving the good pixels in place.
    // The 6×14 sprite had a (6,3) hotspot and a 5px lift. Pad for lower levels.
    const loose = groups?.[`${p.pw},0`]?.find(poi => poi.bakedLooseWand);
    if (loose) here.push({ x: loose.x - 3, y: loose.y - 1, w: 12, h: 20 });
    if (!here.length) continue;
    priorBodies.set(p, here);
    const image = bakedImagesByPlacement.get(p);
    if (image) cropLegacyDecorations(image.item, p);
  }
}

function cropLegacyDecorations(image: CroppableDzi, p: BakedDziPlacement): void {
  if (!p.legacyCrystalGhosts?.length && !priorBodies.has(p)) return;
  const size = image.getContentSize(), scale = size.x / p.width;
  const polygons = [[{ x: 0, y: 0 }, { x: size.x, y: 0 }, { x: size.x, y: size.y }, { x: 0, y: size.y }]];
  function cut(x: number, y: number, w: number, h: number) {
    const left = (x - p.x - w / 2) * scale, top = (y - p.y - h / 2) * scale;
    const right = left + w * scale, bottom = top + h * scale;
    if (left >= 0 && top >= 0 && right <= size.x && bottom <= size.y)
      polygons.push([{ x: left, y: top }, { x: left, y: bottom }, { x: right, y: bottom }, { x: right, y: top }]);
  }
  for (const { x, y } of p.legacyCrystalGhosts ?? []) cut(x, y, 8, 14);
  for (const { x, y, w, h } of priorBodies.get(p) ?? []) cut(x, y, w, h);
  if (polygons.length > 1) setBakedCutouts(image, polygons);
}

/**
 * Add every baked DZI to the OSD viewer at its recorded (x, y, width). Caller
 * is responsible for first removing any stale dynamic biome composites; this
 * function never touches the viewer state beyond addTiledImage.
 *
 * Returns once every DZI is queued (not loaded) — OSD streams tiles as the
 * user zooms. The optional `onAdded` callback fires per-DZI as OSD reports the
 * tiled-image item ready, so the caller can track items for later cleanup
 * (matching the existing dynamic-composite tracking in telescope-osd-bridge).
 */
export function addBakedDZIsToOSD(
  viewer: any,
  placements: BakedDziPlacement[],
  onAdded?: (item: any, placement: BakedDziPlacement) => void
): void {
  // Middle world (pw 0) must paint first: it's the main visible area on a
  // fresh daily load. placements arrive in left/middle/right order, so OSD
  // would otherwise stream left, then middle, then right. Sort by |pw| so the
  // center loads first and the closest parallel worlds follow it outward.
  const ordered = [...placements].sort((a, b) => Math.abs(a.pw) - Math.abs(b.pw));
  for (const p of ordered) {
    const versionQuery = `?v=${encodeURIComponent(p.bust)}`;
    const exactBake = /^\d{4}-\d\d-\d\dT/.test(p.bust) && Number.isFinite(Date.parse(p.bust));
    const descriptorKey = 'noitamap-dzi:' + p.dziUrl;
    let tileSource: any = exactBake ? p.dziUrl + versionQuery : p.dziUrl;
    if (exactBake && p.tileIndex) {
      // Indexed bakes pass the publisher's 512px WebP / two-pixel overlap
      // checks. The manifest already supplies the full size and position.
      const { width, height, tileSize } = p.tileIndex;
      const descriptor = { Image: {
        xmlns: 'http://schemas.microsoft.com/deepzoom/2008', Format: 'webp', TileSize: tileSize, Overlap: 2,
        Size: { Width: width, Height: height }, TopLeft: { X: p.x, Y: p.y },
      } };
      const options = OpenSeadragon.DziTileSource.prototype.configure(descriptor, p.dziUrl);
      tileSource = new OpenSeadragon.DziTileSource(options);
    } else if (exactBake) {
      try {
        const stored = JSON.parse(localStorage.getItem(descriptorKey) ?? 'null');
        if (stored?.revision === p.bust && Number(stored.image?.Size?.Width) === p.width) {
          const options = OpenSeadragon.DziTileSource.prototype.configure({ Image: stored.image }, p.dziUrl);
          tileSource = new OpenSeadragon.DziTileSource(options);
        }
      } catch { /* A miss or unavailable storage uses the real descriptor. */ }
    }
    viewer.addTiledImage({
      tileSource,
      x: p.x,
      y: p.y,
      width: p.width,
      success: (event: any) => {
        if (exactBake && typeof tileSource === 'string' && event.item.source.Image) {
          try {
            localStorage.setItem(descriptorKey, JSON.stringify({ revision: p.bust, image: event.item.source.Image }));
          } catch { /* The next visit can fetch the descriptor again. */ }
        }
        // Tag the source so clearDynamicOverlays / renderGenerationResult can
        // tell baked biome DZIs apart from the static base map's DZIs (both
        // have a string tilesUrl, which is what the base-layer heuristic
        // keys on). Without the tag, baked tiles survive every seed switch.
        try {
          event.item.source.__bakedDzi = true;
        } catch {}
        // Tell OSD these tiles have an alpha channel. This is NOT cosmetic:
        // OSD only clears a tile's destination rect before drawing when
        // `tile.hasTransparency` is set (openseadragon.js:24513,
        // `if (opacity === 1 && tile.hasTransparency)`). Without the clear, the
        // previous contents of that rect survive underneath, so during a fast
        // zoom the coarser level you were just looking at stays visible through
        // every transparent pixel of the level that replaces it.
        //
        // OSD's default is `hasTransparency: (ctx, url) => url.match('.png')`
        // (openseadragon.js:14903). Our baked tiles are .webp, so the default
        // returns null and the overlay is treated as OPAQUE. Every other
        // transparent layer here already overrides this — pixel scenes
        // (telescope-osd-bridge), GL terrain (gl-terrain-tile-source), markers
        // (marker-tile-source) — and none of them exhibit the artifact.
        //
        // It shows up worst in heaven/hell because those tiers have no biome
        // backgrounds (biome_boundries_py.json's polygons all lie inside the
        // main slot), leaving them ~80% transparent — i.e. almost the whole
        // area is a window onto whatever was not cleared.
        try {
          event.item.source.hasTransparency = () => true;
        } catch {}
        const { item } = event;
        const reader = exactBake && p.publication ? bakedTileReader(p.publication, p.tileIndex, p.tileOwner,
          (level, x, y) => {
            // A pan can move a pending job outside the camera before its deadline.
            const world = (viewer.viewer ?? viewer).world;
            if (!world || world.getIndexOfItem(item) < 0) return false;
            const area = item.getDrawArea?.();
            return !!area && !!area.intersection(item.source.getTileBounds(level, x, y));
          }) : undefined;
        installPhysicsRepair(viewer.viewer ?? viewer, event.item, p, exactBake ? versionQuery : undefined, reader);
        bakedImagesByPlacement.set(p, { item: event.item, osd: viewer.viewer ?? viewer });
        // The powder repair belongs to the terrain. It also works if the
        // inventory is still loading or the viewer has no visible markers.
        if (creatureArchive(p)?.powders) oldCreatures.add(p);
        installCreatureRepair(p);
        cropLegacyDecorations(event.item, p);
        // The clear above happens at the tile's exact (fractional) screen
        // position. Chrome anti-aliases both the clearRect and the drawImage
        // edge, so the boundary pixel column ends up ~80% covered, and the
        // black underneath shows through as a 1px dark seam on every 512px
        // tile edge. The viewer-wide rule only rounds once the springs are
        // at rest, which is why the seam appears while zooming and vanishes
        // a moment later. Round this layer's tiles to whole pixels on every
        // frame instead; the snap is at most half a screen pixel.
        try {
          event.item.subPixelRoundingForTransparency = OpenSeadragon.SUBPIXEL_ROUNDING_OCCURRENCES.ALWAYS;
        } catch {}
        // Per-bake cache-bust. The global add-item handler (app_osd) only knows
        // versions for the static map origins, so without this baked tiles get
        // a constant "?v=undefined" and a new daily is served stale until a
        // hard refresh. __bakedBust tells that handler to leave us alone.
        try {
          event.item.source.__bakedBust = true;
          event.item.source.queryParams = versionQuery;
          // Older archives can supply only a seed. A second bake of that seed
          // can change its pixels without changing its URL, so revalidate it.
          if (exactBake)
            event.item.source.downloadTileStart = (job: ImageJob) => loadRasterTile(job,
              signal => readVersionedTile(job.src, versionQuery, reader ?? fetchBakedTile, signal, job.tries > 1));
        } catch {}
        try {
          onAdded?.(event.item, p);
        } catch (e) {
          console.warn('[baked-dzi] onAdded threw:', e);
        }
      },
    });
  }
}
