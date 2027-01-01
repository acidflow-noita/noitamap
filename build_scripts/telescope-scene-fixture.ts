import { prepareSceneArt } from './prepare-scene-art';
import type { FlatSceneArt } from '../src/telescope/scene-art-pack';
import { roomMaterialPixels } from '../src/telescope/scene-colors';
import { getDataZip } from "../src/data-archive";
import { loadWorldArt } from '../src/worldgen/art';
import { snapshotWorkerScenes } from "../src/telescope/worker-scenes";
import { encodeScenePack, decodeScenePack } from "../src/telescope/scene-pack";
import { encodeScenePixelRuns, decodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import { loadTempleMaskPixels, templeExitMask } from '../src/telescope/temple-mask-placements';

export async function bakeScenePack(fullPixels: boolean, provenance: string,
  encodeFlat: (flat: FlatSceneArt) => Promise<FlatSceneArt>) {
  if (!(await getDataZip()))
    throw new Error("Cannot prepare scenes without data.zip");
  const modules = await loadWorldArt(fullPixels);
  modules.updateSettings({
    clearSpawnPixels: true,
    recolorMaterials: true,
    enableEdgeNoise: true,
    fixHolyMountainEdgeNoise: true,
    enableStaticPixelScenes: "all",
    skipCosmeticScenes: false,
    excludeTaikasauva: false,
    excludeEdgeCases: false,
    showEnemies: true,
  });
  for (const cfg of Object.values(
    modules.GENERATOR_CONFIG,
  ) as any[])
    cfg.enabled = true;
  await modules.loadPixelSceneData();
  await modules.initPixelSceneTextures?.();
  const snapshot = snapshotWorkerScenes(modules, fullPixels);
  const bytes = encodeScenePack(snapshot, provenance),
    decoded = decodeScenePack(bytes.buffer as ArrayBuffer, provenance);
  let sourceBytes = 0;
  const buffers = new Set<ArrayBufferLike>();
  function compare(original: any, restored: any, path: string) {
    if (
      original instanceof Uint8Array ||
      original instanceof Uint8ClampedArray
    ) {
      sourceBytes += original.byteLength;
      if (
        original.constructor !== restored?.constructor ||
        original.length !== restored.length ||
        original.some((byte, i) => byte !== restored[i])
      )
        throw new Error(`Prepared scene pixels differ: ${path}`);
      buffers.add(restored.buffer);
    } else if (original && typeof original === "object") {
      const keys = Object.keys(original).filter(
        (key) => original[key] !== undefined,
      );
      if (keys.length !== Object.keys(restored ?? {}).length)
        throw new Error(`Prepared scene metadata differs: ${path}`);
      for (const key of keys)
        compare(original[key], restored[key], `${path}.${key}`);
    } else if (original !== restored)
      throw new Error(`Prepared scene value differs: ${path}`);
  }
  compare(snapshot, decoded, "scenes");
  const snapshotSourceBytes = sourceBytes;
  const snapshotRestoredBytes = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
  let pixelPack: Uint8Array | undefined;
  let pixelBytes = 0;
  let pixelScenes = 0;
  const texturePeriods: Record<string, number[]> = {};
  if (fullPixels) {
    const { prepareStaticSceneBits } = await import('../src/telescope/static-terrain-mask');
    const { mountainStampWrites } = await import('../src/telescope/mountain-stamp-materials');
    const artFor = await prepareSceneArt(modules.MATERIAL_COLOR_CONVERSION, modules.recolorPixelSceneForBiome, texturePeriods);
    const data: Record<string, any> = {}, spawns: Record<string, any[]> = {};
    for (const [key, scene] of Object.entries(modules.PIXEL_SCENE_DATA) as [string, any][]) {
      await modules.ensureScenePixels(scene, { art: false });
      const input = roomMaterialPixels(key, scene.imgElement);
      const record = encodeScenePixelRuns(input, scene.width, scene.height);
      const restored = decodeScenePixelRuns(record);
      if (restored.constructor !== input.constructor
        || restored.some((value, i) => value !== input[i]))
        throw new Error(`Prepared scene material pixels differ: ${key}`);
      // Coverage is invariant across placements. Crop copies at runtime for
      // the seed-specific entrance instead of expanding every source to RGBA.
      const writes = key.startsWith('mountain/') ? mountainStampWrites : undefined;
      const pixels = new Uint8Array(restored.buffer, restored.byteOffset, restored.byteLength);
      const art = await artFor(key, scene);
      if (art?.flat) art.flat = await encodeFlat(art.flat);
      data[key] = { ...record, ...await prepareStaticSceneBits(pixels, writes, () => undefined), ...(art && { art }) };
      spawns[key] = [];
      pixelBytes += restored.byteLength;
    }
    // Noita stamps this additional FORCE AIR strip below the right exit.
    // It isn't a Telescope spawn scene. Only the pixel pack needs its mask.
    const extra = await loadTempleMaskPixels(templeExitMask.key);
    if (!extra) throw new Error('Missing Holy Mountain exit mask');
    const { imgElement, width, height } = extra;
    data[templeExitMask.key] = {
      ...encodeScenePixelRuns(imgElement, width, height),
      ...await prepareStaticSceneBits(new Uint8Array(imgElement.buffer, imgElement.byteOffset, imgElement.byteLength),
        undefined, () => undefined),
    };
    spawns[templeExitMask.key] = [];
    pixelBytes += imgElement.byteLength;
    const source = { version: 1 as const, fullPixels: true, data, spawns };
    pixelPack = encodeScenePack(source, provenance);
    const roundtrip = decodeScenePack(pixelPack.buffer as ArrayBuffer, provenance);
    compare(source, roundtrip, 'pixel-runs');
    pixelScenes = Object.keys(roundtrip.data).length;
    const records = Object.values(data);
    if (!records.some(r => r.art?.flat) || !records.some(r => r.art?.visual || r.art?.background))
      throw new Error('No prepared scene art');
  }
  return {
    bytes,
    scenes: Object.keys(snapshot.data).length,
    sourceBytes: snapshotSourceBytes,
    restoredBytes: snapshotRestoredBytes,
    pixelPack,
    texturePeriods,
    pixelScenes,
    pixelBytes,
  };
}
