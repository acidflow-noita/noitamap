import type { GenerationResult, PixelScene } from './telescope-adapter';
import type { ScenePixels, TerrainSceneSource } from './terrain-scenes';
import { WORLD_TOP } from './terrain-policy';

export const MINE_ENTRANCE_SUFFIX = '#mine-entrance';
type Grid = Pick<GenerationResult, 'worldSize' | 'worldCenter' | 'biomeData' | 'parallelWorlds'>;
type Stamp = readonly [name: string, dx: number, dy: number, width: number, height: number];
const leftBottom: Stamp = ['left_bottom', 0, 512, 192, 192];
const rightBottom: Stamp = ['right_bottom', 320, 512, 250, 250];
// The parts of data/scripts/biomes/mountain/*.lua that extend outside their
// own cell. Keep the game's LoadPixelScene order where the footprints overlap.
const materials = new Map<number, Stamp[]>([
  [0x008080, [leftBottom]], [0x018080, [leftBottom]],
  [0x608080, [['left_entrance_below', 512, 0, 512, 512]]],
  [0x208080, [['left_entrance_bottom', 0, 512, 512, 28], ['left_stub_edge', 0, 512, 192, 192]]],
  [0x204060, [['hall_b', 0, 512, 512, 160], ['hall_br', 512, 512, 88, 160],
    ['hall_r', 512, 0, 88, 512], ['hall_bottom', -512, 512, 512, 64], ['hall_bottom_2', 552, 512, 481, 34]]],
  [0x408080, [rightBottom]], [0x438080, [rightBottom]],
  [0x418080, [['right_entrance_bottom', 0, 512, 512, 28], rightBottom]],
  [0xe08080, [['right_stub', -38, 0, 550, 240]]],
]);
const rightBackground: Stamp = ['right_background', 0, 0, 562, 513];
const backgrounds = new Map<number, Stamp[]>([
  [0x608080, [['left_stub_background', 0, 0, 550, 512], ['left_entrance_below_background', 512, 0, 512, 512]]],
  [0x408080, [rightBackground]], [0x438080, [rightBackground]],
  [0xe08080, [['right_stub_background', -38, 0, 550, 512]]],
]);
const mineBiomes = new Map([[0xd57917, 'coalmine'], [0xd56517, 'coalmine_alt']]);
const empty = new Uint8Array(0);

/** The capture retains the mountain but clears its stamps in adjacent Mines
 * cells. Resolve both owners from the actual grid, even with legacy metadata. */
export function minesEntranceScenes({ biomeData, worldSize, worldCenter, parallelWorlds }: Grid, backdrop = false): PixelScene[] {
  const pixels = biomeData?.pixels;
  if (!pixels?.length || !worldSize) return [];
  const stamps = backdrop ? backgrounds : materials;
  const pieces: PixelScene[] = [];
  for (let col = 0; col < worldSize; col++) for (let row = 0; row < pixels.length / worldSize; row++) {
    const parts = stamps.get(pixels[row * worldSize + col] & 0xffffff);
    if (!parts) continue;
    for (const [name, dx, dy, width, height] of parts) {
      const left = (col - worldCenter) * 512 + dx, top = WORLD_TOP + row * 512 + dy;
      for (let y = top; y < top + height;) {
        const cy = Math.floor((y - WORLD_TOP) / 512);
        const bottom = Math.min(top + height, WORLD_TOP + (cy + 1) * 512);
        for (let x = left; x < left + width;) {
          const cx = Math.floor(x / 512);
          const right = Math.min(left + width, (cx + 1) * 512);
          const dest = ((cx + worldCenter) % worldSize + worldSize) % worldSize;
          const biome = mineBiomes.get(pixels[cy * worldSize + dest] & 0xffffff);
          if (biome) for (const pw of parallelWorlds) {
            const offset = pw * worldSize * 512;
            pieces.push({ name, key: 'mountain/' + name + (backdrop ? '' : MINE_ENTRANCE_SUFFIX),
              variantKey: 'biome=' + biome, imgElement: empty, x: x + offset, y,
              width: right - x, height: bottom - y, entranceOrigin: { x: left + offset, y: top } });
          }
          x = right;
        }
        y = bottom;
      }
    }
  }
  return pieces;
}

const art = new Map<string, Promise<ScenePixels>>();
function gameArt(name: string): Promise<ScenePixels> {
  let ready = art.get(name);
  if (!ready) {
    ready = (async () => {
      const [{ readTelescopeAsset }, { decodePngToRgba }] = await Promise.all([import('./telescope-assets'), import('./png-decode')]);
      const file = await readTelescopeAsset('data/biome_impl/mountain/' + name + '.png');
      if (!file) throw new Error('Missing Mines entrance artwork: ' + name);
      return decodePngToRgba(await file.arrayBuffer());
    })().catch(error => { art.delete(name); throw error; });
    art.set(name, ready);
  }
  return ready;
}

type Piece = Pick<PixelScene, 'width' | 'height' | 'entranceOrigin' | 'name' | 'key' | 'variantKey'> & { x?: number; y?: number };
function cropPiece(scene: Piece, source: ScenePixels): ScenePixels {
  if (!scene.entranceOrigin || scene.x === undefined || scene.y === undefined)
    throw new Error('Missing Mines entrance placement: ' + scene.name);
  const dx = scene.x - scene.entranceOrigin.x, dy = scene.y - scene.entranceOrigin.y;
  const { width, height } = scene;
  if (dx < 0 || dy < 0 || dx + width > source.width || dy + height > source.height)
    throw new Error('Mines entrance artwork does not cover placement: ' + scene.name);
  if (!dx && !dy && width === source.width && height === source.height) return source;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((dy + row) * source.width + dx) * 4;
    data.set(source.data.subarray(start, start + width * 4), row * width * 4);
  }
  return { data, width, height };
}

export async function entranceBackdrop(scene: PixelScene) {
  return cropPiece(scene, await gameArt(scene.name));
}
export function backdropCropKey(scene: PixelScene) {
  const { x, y } = scene.entranceOrigin!;
  return scene.key + '/' + [scene.x - x, scene.y - y, scene.width, scene.height].join(',');
}

const colorArt = new Set(['hall_b', 'hall_br', 'hall_r']);
const materialSources = new Map<string, Promise<TerrainSceneSource>>();
function materialSource(name: string): Promise<TerrainSceneSource> {
  let ready = materialSources.get(name);
  if (!ready) {
    ready = Promise.all([gameArt(name), colorArt.has(name) ? gameArt(name + '_visual') : null]).then(([raw, visualArt]) => {
      const data = raw.data;
      // Black in the material template is a no-op. #000042 is FORCE AIR.
      let hasMaterial = false;
      for (let i = 0; i < data.length; i += 4) {
        if (!(data[i] || data[i + 1] || data[i + 2])) data[i + 3] = 0;
        else if (data[i + 3]) hasMaterial = true;
      }
      if (!hasMaterial) throw new Error('Empty Mines entrance material: ' + name);
      return { ...raw, data, visualArt };
    }).catch(error => { materialSources.delete(name); throw error; });
    materialSources.set(name, ready);
  }
  return ready;
}

export async function renderMinesEntrance(scene: Piece, seed: number, layers: { mid: boolean; visual: boolean }) {
  const origin = scene.entranceOrigin!;
  const [raw, { loadSceneMaterialPainter }, { paintSceneEdges }] = await Promise.all([
    materialSource(scene.name), import('./terrain-scenes'), import('./scene-material-edges'),
  ]);
  const source = { ...raw, visualArt: layers.visual ? raw.visualArt : null };
  if (!layers.mid) source.data = new Uint8Array(raw.data.length);
  const placed = { ...scene, ...origin, key: 'mountain/' + scene.name, width: raw.width, height: raw.height };
  const { pixels } = (await loadSceneMaterialPainter())(placed, source);
  const rgba = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  if (layers.mid) await paintSceneEdges(rgba, placed, source, seed);
  const cut = cropPiece(scene, { ...raw, data: rgba });
  const canvas = new OffscreenCanvas(cut.width, cut.height);
  try {
    const ctx = canvas.getContext('2d')!;
    const image = ctx.createImageData(cut.width, cut.height);
    image.data.set(cut.data);
    ctx.putImageData(image, 0, 0);
    const bitmap = await createImageBitmap(canvas);
    const blob = await canvas.convertToBlob({ type: 'image/png' }).catch(() => null);
    return { bitmap, blob, width: cut.width, height: cut.height, kind: 'composite' as const };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
