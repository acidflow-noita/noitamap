import samples from '../fixtures/terrain/vertical-rooms.json';
import { MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { generateDynamicMap } from '../../src/telescope/telescope-adapter';
import { prepareTerrainSceneData } from '../../src/telescope/telescope-osd-bridge';
import { createWorldMaterialSampler } from '../../src/telescope/world-material-sampler';
import { sceneMaterialAt, roomMaterials, SCENE_UNTOUCHED } from '../../src/telescope/scene-material-grid';
import { loadSceneMaterialPainter } from '../../src/telescope/terrain-scenes';
import { prepareWorldKernel } from '../../src/telescope/world-kernel';

// One-cell material checks on the paused January 25 2025 Noita development
// build, Regular seed 3332. Offsets are row-major within the 440x220 room.
// Black source cells retain the actual world material, which can be solid.
export async function checkVerticalRooms() {
  const gen = await generateDynamicMap({ seed: 3332, parallelWorlds: [0], unlocks: null });
  const terrain = createWorldMaterialSampler(gen);
  const { scenes, sources } = await prepareTerrainSceneData(gen);
  const paint = await loadSceneMaterialPainter();
  if (!await prepareWorldKernel()) throw Error('Expected compiled scene support');
  let samplesChecked = 0, pixelsChecked = 0, clouds = 0;
  for (const [key, { x, y, cells }] of Object.entries(samples)) {
    const scene = scenes.find(s => s.key === key && s.x === x && s.y === y);
    if (!scene || scene.width !== 440 || scene.height !== 220) throw Error('Incorrect room placement: ' + key);
    const source = sources[key], scalar = sceneMaterialAt(scene, source);
    const grid = roomMaterials(scene, source), { pixels } = paint(scene, source);
    if (!grid || grid.length !== 440 * 220) throw Error('Missing room grid: ' + key);
    for (let p = 0; p < grid.length; p++) {
      if (grid[p] !== scalar(p)) throw Error('Native room differs at ' + key + '/' + p);
      const color = pixels[p * 4] << 16 | pixels[p * 4 + 1] << 8 | pixels[p * 4 + 2];
      if (pixels[p * 4 + 3] && [0xa07864, 0xc8c800, 0xc8001a, 0xffabab, 0xd3e6f0].includes(color))
        throw Error('Spawn or biome color in ' + key + '/' + p);
      pixelsChecked++;
    }
    for (const [expected, positions] of Object.entries(cells)) for (const p of positions) {
      const wx: number = x + p % scene.width;
      const wy: number = y + Math.floor(p / scene.width);
      const id = grid[p] === SCENE_UNTOUCHED ? terrain(wx, wy) : grid[p];
      if (MATERIAL_NAMES_BY_ID[id] !== expected)
        throw Error(`${key} at ${wx},${wy}: ${MATERIAL_NAMES_BY_ID[id]} instead of ${expected}`);
      if (grid[p] >= 0 && (expected === 'cloud' || expected === 'cloud_lighter')) {
        if (pixels[4 * p + 3] !== 127) throw Error('Opaque sky fill: ' + key);
        clouds++;
      }
      samplesChecked++;
    }
  }
  return { samplesChecked, pixelsChecked, clouds };
}
