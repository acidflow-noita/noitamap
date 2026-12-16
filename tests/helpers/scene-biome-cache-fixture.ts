import { pixelSceneConfig } from '../../src/telescope/scene-options';
import { checkOrbRoomFloors } from './orb-room-floor-fixture';
import { checkBiomeShops } from './biome-shop-fixture';
import { checkVerticalRooms } from './vertical-room-fixture';
import { minesEntranceTiles } from '../../src/telescope/mines-entrance';
import { generateDynamicMap, releaseParallelWorlds } from '../../src/telescope/telescope-adapter';
// @ts-ignore -- the test build exposes the real compositor/cache orchestration.
import { sceneRenderKey, compositeSceneBitmap, getScenePngIndex, __warmSceneBuild, __clearSceneMemory, worldEdgesFor, prepareTerrainSceneData, capturedSceneMasks } from '../../src/telescope/telescope-osd-bridge';
import { createWorldEdgeDetail } from '../../src/telescope/world-edge-detail';
import { createStaticTerrainMask } from '../../src/telescope/static-terrain-mask';
import { createTerrainEdges } from '../../src/telescope/terrain-edges';
import { getDataZip } from '../../src/data-archive';
import { decodePngToRgba } from '../../src/telescope/png-decode';
import type { GenerationResult } from '../../src/telescope/telescope-adapter';
import { loadSceneMaterialPainter, type TerrainSceneData } from '../../src/telescope/terrain-scenes';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
const pixels = (bitmap: any): Uint8ClampedArray => bitmap.getContext('2d').getImageData(0, 0, bitmap.width, bitmap.height).data;
const digest = async (bitmap: any) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pixels(bitmap) as any))).map(v => v.toString(16).padStart(2, '0')).join('');

/** Keep each independently composed image as a reference across seed changes. */
async function checkMaterialReuse(generation: GenerationResult) {
  const scenes = generation.pixelScenesByPW['0,0'].filter(scene =>
    scene.key === 'snowcave/shop' || /^general\/watercave_layout_/.test(scene.key) || /^altar_(snowcave|snowcastle|vault)_capsule$/.test(scene.name));
  if (scenes.length !== 5) throw new Error('Missing material scene fixtures');
  const index = await getScenePngIndex();
  const target = { ...generation, pixelScenesByPW: { '0,0': scenes } };
  const first = await __warmSceneBuild(target, [], true);
  const next = { ...target, seed: 0 };
  const warm = await __warmSceneBuild(next, [], true);
  const shared = scenes.every(scene => first.bitmapByKey.get(first.renderKey(scene)) === warm.bitmapByKey.get(warm.renderKey(scene)));
  first.release();
  __clearSceneMemory();
  const disk = await __warmSceneBuild({ ...target, seed: 4294967295 }, [], true);
  try {
    const results = [];
    for (const scene of scenes) {
      const key = sceneRenderKey(scene, 0, true);
      const isolated = [
        { x: scene.x + 1 }, { y: scene.y - 1 }, { width: scene.width + 1 }, { height: scene.height + 1 },
        { variantKey: scene.variantKey + '&f0bbee=902F554C' },
      ].every(change => sceneRenderKey({ ...scene, ...change }, 0, true) !== key);
      const layer = scene.key === 'snowcave/shop' ? 'visual' : 'background';
      const previous = pixelSceneConfig.layers[layer];
      pixelSceneConfig.layers[layer] = !previous;
      const layerChanged = sceneRenderKey(scene, 0, true) !== key;
      pixelSceneConfig.layers[layer] = previous;
      const painted = await compositeSceneBitmap(scene.key, scene, index, next.seed);
      const expected = await digest(painted.bitmap);
      painted.bitmap.close();
      results.push({ isolated, layerChanged, seeded: sceneRenderKey(scene, 0) !== sceneRenderKey(scene, generation.seed),
        warm: await digest(warm.bitmapByKey.get(warm.renderKey(scene))) === expected,
        disk: await digest(disk.bitmapByKey.get(disk.renderKey(scene))) === expected });
    }
    return { shared, results };
  } finally { warm.release(); disk.release(); }
}

async function checkMountainHallWater() {
  const zip = (await getDataZip())!;
  const [raw, art] = await Promise.all(['hall', 'hall_visual'].map(async name =>
    decodePngToRgba(await zip.file('data/biome_impl/mountain/' + name + '.png')!.async('arraybuffer'))));
  const x = 160, y = 426;
  const cell = (image: typeof raw) => {
    const start = (y * image.width + x) * 4;
    return { width: 1, height: 1, data: image.data.slice(start, start + 4) };
  };
  const paint = await loadSceneMaterialPainter();
  const scene = { key: 'mountain/hall', name: 'hall', x, y, width: 1, height: 1 };
  const source = cell(raw), visualArt = cell(art);
  return { material: paint(scene, source).pixels[3], artwork: visualArt.data[3],
    composite: paint(scene, { ...source, visualArt }).pixels[3] };
}

async function checkExitCapsules(generation: GenerationResult, sceneData: TerrainSceneData) {
  const index = await getScenePngIndex();
  const zip = (await getDataZip())!;
  const background = decodePngToRgba(await zip.file('data/biome_impl/temple/altar_snowcastle_capsule_background.png')!.async('arraybuffer'));
  const scenes = generation.pixelScenesByPW['0,0'].filter(scene => /^altar_(snowcave|snowcastle|vault)_capsule$/.test(scene.name));
  const results = [];
  for (const scene of scenes) {
    const source = sceneData.sources[scene.key];
    const expected = scene.name === 'altar_snowcastle_capsule' ? background : null;
    const output = await compositeSceneBitmap(scene.key, scene, index, generation.seed);
    const rgba = pixels(output.bitmap);
    let air = 0, incorrect = 0;
    for (let i = 0; i < source.data.length; i += 4) {
      if (!source.data[i + 3] || source.data[i] || source.data[i + 1] || source.data[i + 2] !== 66) continue;
      air++;
      if (expected?.data[i + 3]) {
        if (rgba.subarray(i, i + 4).some((value, channel) => value !== expected.data[i + channel])) incorrect++;
      } else if (rgba[i + 3]) incorrect++;
    }
    output.bitmap.close();
    results.push({ name: scene.name, air, incorrect, newCacheKey: sceneRenderKey(scene, generation.seed) !== scene.key,
      bakeMatches: expected ? source.backgroundArt?.data.length === expected.data.length &&
        source.backgroundArt.data.every((value, i) => value === expected.data[i]) : !source.backgroundArt });
  }
  return results;
}

export async function run() {
  window.location.search = (globalThis as any).__watercaveFullPixels ? '?terrain=gpu' : '?terrain=approx';
  const leases: any[] = [];
  try {
    const generation = await generateDynamicMap({ seed: 786433191, parallelWorlds: [-1, 0, 1], unlocks: null });
    const sceneKey = 'general/the_end_shop';
    const scenes = Object.values(generation.pixelScenesByPW).flat().filter(scene => scene.key === sceneKey);
    const sky = scenes.find(scene => scene.variantKey === 'biome=the_sky');
    const hell = scenes.find(scene => scene.variantKey === 'biome=the_end');
    if (!sky || !hell) throw new Error('Generated sky/hell shop fixtures missing');
    const index = await getScenePngIndex(), references: Record<string, string> = {};
    let skyPixels: Uint8ClampedArray | undefined, differentPixels = 0;
    for (const scene of [sky, hell]) {
      const composed = await compositeSceneBitmap(scene.key, scene, index, generation.seed);
      if (!composed?.blob) throw new Error('Shop artwork not available');
      references[scene.variantKey!] = await digest(composed.bitmap);
      if (scene === sky) {
        skyPixels = pixels(composed.bitmap).slice();
        // A valid PNG under the old shared key must not override either variant.
        (globalThis as any).__warmSceneStore.set(sceneKey, { blob: composed.blob, width: composed.width, height: composed.height });
      } else {
        const actual = pixels(composed.bitmap);
        for (let i = 0; i < actual.length; i += 4)
          if (actual.slice(i, i + 4).some((value, channel) => value !== skyPixels![i + channel])) differentPixels++;
      }
      composed.bitmap.close();
    }
    const selected = { ...generation, pixelScenesByPW: Object.fromEntries(Object.entries(generation.pixelScenesByPW)
      .map(([world, items]) => [world, items.filter(scene => scene.key === sceneKey)])) };
    const inspect = async (built: any) => {
      let matching = 0;
      for (const scene of scenes) if (await digest(built.bitmapByKey.get(sceneRenderKey(scene, generation.seed))) === references[scene.variantKey!]) matching++;
      return { entries: built.bitmapByKey.size, matching, total: scenes.length };
    };
    (globalThis as any).__sceneComposites = 0;
    const first = await __warmSceneBuild(selected); leases.push(first);
    const cold = await inspect(first), coldComposites = (globalThis as any).__sceneComposites;
    const second = await __warmSceneBuild({ ...selected, seed: 2 }); leases.push(second);
    const warm = await inspect(second), warmComposites = (globalThis as any).__sceneComposites - coldComposites;
    const shared = [...first.bitmapByKey].every(([key, image]: any) => second.bitmapByKey.get(key) === image);
    first.release(); second.release(); leases.length = 0;
    __clearSceneMemory();
    const third = await __warmSceneBuild(selected); leases.push(third);
    const disk = await inspect(third), diskComposites = (globalThis as any).__sceneComposites - coldComposites;
    const entrance = minesEntranceTiles(generation).find(s => s.x === 0 && s.y === 0)!;
    const built = await __warmSceneBuild({ ...generation, pixelScenesByPW: {} }, [entrance]); leases.push(built);
    const data = pixels(built.bitmapByKey.get(built.renderKey(entrance)));
    const roofIndex = (65 * entrance.width + 50) * 4;
    const roof = Array.from(data.subarray(roofIndex, roofIndex + 4)), opening = data[data.length - 1];
    function highlights(data: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number, rgb: number) {
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        if (data[i + 3] === 255 && (data[i] << 16 | data[i + 1] << 8 | data[i + 2]) === rgb) n++;
      }
      return n;
    }
    const band = (p: Uint8ClampedArray, w: number) => ({
      buriedSoil: highlights(p, w, 0, 0, 29, 40, 0x5b657d), buriedOchre: highlights(p, w, 62, 8, 125, 27, 0x5b657d),
      caveRock: highlights(p, w, 165, 2, 240, 23, 0x5b657d), caveBrown: highlights(p, w, 246, 8, 316, 33, 0x7b4a3f),
    });
    const edges = band(data, entrance.width);
    // Run the actual detail layer in seed space, and the full-lattice baker
    // independently over multi-tile rectangles in both directions.
    const world = await worldEdgesFor(generation, () => true);
    let firstRedraw!: () => void, worldLoads = 0;
    const rendered = new Promise<void>(resolve => { firstRedraw = resolve; });
    const detailLayer = createWorldEdgeDetail(generation, async () => { worldLoads++; return world; }, () => capturedSceneMasks(generation), firstRedraw);
    const actual = async (x: number, y: number, width: number) => {
      const ctx = new OffscreenCanvas(width, 128).getContext('2d')!;
      await detailLayer.tile(ctx as any, {left:x, top:y, right:x+width, bottom:y+128}, x, y, () => true);
      return ctx.getImageData(0, 0, width, 128).data;
    };
    let detail, capsules;
    try {
      const view = new OffscreenCanvas(128, 128).getContext('2d')!;
      const area = { left: -512, top: 512, right: -384, bottom: 640 };
      const show = (scale: number) => detailLayer.viewport(view as any, area, scale, area.left, area.top);
      const preparingEdges = !detailLayer.ready(area, 128, 128);
      show(0.5);
      await rendered;
      const nativeEdgesReady = preparingEdges && detailLayer.ready(area, 128, 128);
      const readyLoads = worldLoads;
      show(1);
      const visible = view.getImageData(0, 0, 128, 128).data;
      const tile = await actual(area.left, area.top, 128);
      const viewportMatchesTile = tile.some(v => v !== 0) && visible.every((v, i) => v === tile[i]);
      const reduced = new OffscreenCanvas(64, 64).getContext('2d')!;
      const reference = new OffscreenCanvas(64, 64).getContext('2d')!;
      reference.drawImage(view.canvas, 0, 0, 64, 64);
      reduced.scale(.5, .5);
      detailLayer.viewport(reduced as any, area, .5, area.left, area.top);
      const rgba = reference.getImageData(0, 0, 64, 64).data;
      const down = reduced.getImageData(0, 0, 64, 64).data;
      const minifiedMatchesTile = down.some(v => v !== 0) && down.every((v, i) => v === rgba[i]);
      view.clearRect(0, 0, 128, 128); show(1);
      const returned = view.getImageData(0, 0, 128, 128).data;
      const reusedAcrossZoom = readyLoads > 0 && worldLoads === readyLoads && returned.every((v, i) => v === visible[i]);
      const main = band(await actual(0, 0, 384), 384);
      const sceneData = await prepareTerrainSceneData(generation);
      capsules = await checkExitCapsules(generation, sceneData);
      const protect = createStaticTerrainMask(sceneData.staticMasks);
      const native = await createTerrainEdges({...generation, sceneData}, GENERATOR_CONFIG, generation.worldSize);
      const tileChecks = [];
      for (const [x,y] of [[0, 0], [256, 0], [-512, 512], [-generation.worldSize*512-512, 512], [generation.worldSize*512-1792, 3840]]) {
        const width=256, painted=await actual(x,y,width);
        const reference = new Uint8ClampedArray(width*128*4);
        native.paint(reference,x,y,width,128,()=>true);
        protect.clear(reference,x,y,width,128,true);
        protect.clear(reference,x,y,width,128);
        let differences=0, changed=0;
        for (let j=0; j<128; j++) for(let i=0; i<width; i++) {
          const off=(j*width+i)*4;
          if (reference[off+3]) changed++;
          if (reference[off+3] !== painted[off+3] || [0,1,2].some(c=>Math.abs(reference[off+c]-painted[off+c])>1)) differences++;
        }
        tileChecks.push({x,y,changed,differences});
      }
      detail = {main, tileChecks, viewportMatchesTile, minifiedMatchesTile, reusedAcrossZoom, nativeEdgesReady};
    } finally { detailLayer.dispose(); }
    return { references, differentPixels, cold, coldComposites, warm, warmComposites, shared, disk, diskComposites,
      roof, opening, edges, detail, capsules, hallWater: await checkMountainHallWater(),
      legacyEntryKept: (globalThis as any).__warmSceneStore.has(sceneKey), orbFloors: await checkOrbRoomFloors(),
      materialReuse: await checkMaterialReuse(generation), biomeShops: await checkBiomeShops(),
      vertical: (globalThis as any).__watercaveFullPixels ? await checkVerticalRooms() : undefined };
  } finally { for (const lease of leases) lease.release(); releaseParallelWorlds(); }
}
