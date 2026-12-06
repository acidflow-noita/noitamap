import { generateBiomeData } from 'noita-telescope/biome_generator.js';
import { shortToMap } from './data_sources/param-mappings';
import { intQueryValue, readMapCamera } from './data_sources/url';
import { isDynamicMap, ngPlusForMap, NG_PLUS_MAP, NIGHTMARE_DEFAULT_SEED, type DynamicMapName } from './data_sources/tile_data';
import type { OpeningMap, WorldBounds } from './opening-map-view';
import { skyOverviewRect } from './sky/overview';

type Layout = { width: number; height: number; cells: string; worlds: [number, number, number, number][]; sky: string };
declare const __OPENING_LAYOUTS__: Record<DynamicMapName, Layout>;
declare const __OPENING_IDS__: number[];
declare const __OPENING_COLORS__: Record<number, number>;
const chunk = 512;

function biomeImage(layout: Layout, map: DynamicMapName, seed: number | undefined, ngPlus: number) {
  const { width, height } = layout;
  const cells = atob(layout.cells);
  const base = new Uint8ClampedArray(cells.length * 4);
  for (let i = 0; i < cells.length; i++) {
    const id = __OPENING_IDS__[cells.charCodeAt(i)];
    base[i * 4] = id >>> 16;
    base[i * 4 + 1] = (id >>> 8) & 255;
    base[i * 4 + 2] = id & 255;
  }
  // Before the Daily seed arrives, draw the authored base geography. A pinned
  // Nightmare or NG+ route can already run the exact seed's biome generator.
  const mode = seed !== undefined && map === 'nightmare-dynamic-main-branch' ? 'nightmare' : 'normal';
  const planes = generateBiomeData(seed ?? 0, seed === undefined ? 0 : ngPlus, mode, base, width, height);
  const image = document.createElement('canvas');
  image.width = width;
  image.height = 3 * height;
  const ctx = image.getContext('2d')!;
  const rgb = ctx.createImageData(width, image.height);
  let at = 0;
  for (const plane of [planes.heavenPixels, planes.pixels, planes.hellPixels]) {
    for (const id of plane) {
      const color = __OPENING_COLORS__[id & 0xffffff] ?? 0x2b1914;
      rgb.data[at++] = color >>> 16;
      rgb.data[at++] = (color >>> 8) & 255;
      rgb.data[at++] = color & 255;
      rgb.data[at++] = 255;
    }
  }
  ctx.putImageData(rgb, 0, 0);
  return image;
}

function install(frame: OpeningMap) {
  const url = new URL(location.href);
  const params = url.searchParams;
  const camera = readMapCamera(url);
  let image: HTMLCanvasElement | undefined;
  let sky: HTMLImageElement;
  const skies = new Map<DynamicMapName, HTMLImageElement>();
  let home: WorldBounds;
  let bounds: WorldBounds | undefined;
  let centralOnly = false;
  let key = '';
  const paint = () => {
    if (!image) return;
    const w = frame.clientWidth, h = frame.clientHeight;
    if (!w || !h) return;
    // One sample per biome chunk is sufficient. Bound the backing store on 4K displays.
    const resolution = Math.min(1, 1024 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * resolution)), height = Math.max(1, Math.round(h * resolution));
    if (frame.width !== width || frame.height !== height) { frame.width = width; frame.height = height; }
    const ctx = frame.getContext('2d')!;
    const homeScale = Math.min(width / home.width, height / home.height);
    const scale = bounds ? width / bounds.width : Math.max(homeScale, (camera?.zoom ?? 0) * width);
    const cx = bounds ? bounds.x + bounds.width / 2 : camera?.x ?? home.x + home.width / 2;
    const cy = bounds ? bounds.y + bounds.height / 2 : camera?.y ?? home.y + home.height / 2;
    ctx.clearRect(0, 0, width, height);
    if (!Number.isFinite(scale)) return;
    ctx.imageSmoothingEnabled = false;
    const worldWidth = image.width * chunk;
    for (let pw = centralOnly ? 0 : -1; pw <= (centralOnly ? 0 : 1); pw++) {
      const left = (pw - 0.5) * worldWidth;
      const top = -(14 + image.height / 3) * chunk;
      ctx.drawImage(image, width / 2 + (left - cx) * scale, height / 2 + (top - cy) * scale,
        worldWidth * scale, image.height * chunk * scale);
    }
    // The upper biome row identifies generators. Its colors are not the sky
    // silhouette. Paint the neutral capture until the seeded sky is ready.
    ctx.save();
    ctx.beginPath();
    ctx.rect(width / 2 + (home.x - cx) * scale, height / 2 + (home.y - cy) * scale,
      home.width * scale, home.height * scale);
    ctx.clip();
    const rect = skyOverviewRect;
    const sx = width / 2 + (rect.x - cx) * scale, sy = height / 2 + (rect.y - cy) * scale;
    const sw = rect.width * rect.step * scale, sh = rect.height * rect.step * scale;
    if (sky.complete && sky.naturalWidth) ctx.drawImage(sky, sx, sy, sw, sh);
    else ctx.clearRect(sx, sy, sw, sh);
    ctx.restore();
  };
  const resize = new ResizeObserver(paint);
  frame.align = view => {
    if (view && bounds && view.x === bounds.x && view.y === bounds.y &&
      view.width === bounds.width && view.height === bounds.height) return;
    bounds = view;
    paint();
  };
  frame.finish = () => {
    resize.disconnect();
    frame.hidden = true;
    image = undefined;
    key = '';
    frame.width = frame.height = 1;
  };
  frame.showBiomes = (map, seed, level, light) => {
    const background = new URLSearchParams(location.search);
    if (['b', 'black', 'w', 'white'].includes(background.get('c') ?? background.get('canvas') ?? '') ||
      frame.parentElement?.querySelector('#canvas-bg-overlay')) { frame.finish(); return; }
    const next = [map, seed, level, light].join('/');
    if (key === next) return;
    const layout = __OPENING_LAYOUTS__[map];
    const worlds = light ? layout.worlds.slice(0, 1) : layout.worlds;
    const x = Math.min(...worlds.map(w => w[0])), y = Math.min(...worlds.map(w => w[1]));
    home = { x, y, width: Math.max(...worlds.map(w => w[0] + w[2])) - x,
      height: Math.max(...worlds.map(w => w[1] + w[3])) - y };
    sky = skies.get(map) ?? new Image();
    if (!skies.has(map)) { skies.set(map, sky); sky.onload = paint; sky.src = layout.sky; }
    image = biomeImage(layout, map, seed, level);
    centralOnly = light;
    key = next;
    frame.hidden = false;
    paint();
    resize.observe(frame);
  };
  const name = params.get('m') ?? params.get('map') ?? 'dy';
  const map = shortToMap(name) ?? name;
  if (!isDynamicMap(map)) return;
  let light = matchMedia('(max-width: 768px)').matches;
  try { const saved = localStorage.getItem('noitamap-light-mode'); if (saved !== null) light = saved === '1'; } catch {}
  const seed = intQueryValue(params.get('se')) ?? (map === 'nightmare-dynamic-main-branch' ? NIGHTMARE_DEFAULT_SEED : undefined);
  frame.showBiomes(map, seed, map === NG_PLUS_MAP ? ngPlusForMap(map, params.get('ng')) : 0, light);
}

const frame = document.getElementById('opening-map') as OpeningMap;
if (frame && frame.getContext('2d')) install(frame);
