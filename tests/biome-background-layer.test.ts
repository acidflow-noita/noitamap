import { readFileSync } from 'node:fs';
import { createCanvas, Path2D } from '@napi-rs/canvas';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decode } from 'fast-png';
import JSZip from 'jszip';
import { BIOME_BACKGROUND_MAP, NG_PLUS_ORB_BACKGROUNDS, NG_PLUS_WALL_TEXTURE, changedNGPlusWalls, createBackgroundOwnership, createPlaneOwnership, createTerrainOwnership, WORLD_HEIGHT, WORLD_TOP } from '../src/telescope/terrain-policy';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';

const state = vi.hoisted(() => ({
  revisions: { 'background_coalmine.png': 'coal-revision', 'background_wandcave.png': 'wand-revision' },
  cache: vi.fn(),
  pack: vi.fn(),
  tiles: vi.fn(),
}));
vi.mock('virtual:noitamap-data-archives', () => ({ biomeBackgroundRevisions: state.revisions }));
vi.mock('../src/data-archive', () => ({ getZip: state.pack }));
vi.mock('../src/data/biome_boundries_py.tailwind.json', () => ({ default: { biomes: [
  { filename: 'coalmine', svg_map_path: 'M 0 0 L 2 0 L 2 2 L 0 2 Z M 0.5 0.5 L 0.5 1 L 1 1 L 1 0.5 Z' },
  { filename: 'wandcave', svg_map_path: 'M 3 0 L 4 0 L 4 1 L 3 1 Z' },
] } }));
vi.mock('../src/telescope/biome-background-tile-source', () => ({ createBiomeBackgroundTiles: state.tiles }));
vi.mock('../src/telescope/immutable-assets', async () => {
  const actual = await vi.importActual<any>('../src/telescope/immutable-assets');
  return { ...actual, immutableTelescopeAssets: { fetch: state.cache } };
});
beforeEach(() => {
  vi.resetModules();
  state.pack.mockReset().mockResolvedValue(null);
  state.cache.mockReset().mockImplementation((_key, _revision, download) => download(new AbortController().signal));
  state.tiles.mockReset().mockReturnValue({ createSource: vi.fn(() => ({ destroy: vi.fn() })) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('png')));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 512, height: 512, close: vi.fn() })));
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('uses exactly the same ordered filenames and background paths as the unstyled game map', () => {
  const paths = (file: string) => JSON.parse(readFileSync(file, 'utf8')).biomes
    .map(({ filename, svg_map_path }: { filename: string; svg_map_path: string }) => [filename, svg_map_path]);
  expect(paths('src/data/biome_boundries_py.tailwind.json')).toEqual(paths('src/data/biome_boundries_py.json'));
});

it('retains native world coordinates, compound holes, and static-biome exclusions', async () => {
  const { biomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const { default: boundaries } = await import('../src/data/biome_boundries_py.tailwind.json');
  const result = biomeBackgroundGeometry([...boundaries.biomes,
    { filename: 'temple_altar', svg_map_path: 'M -100 -100 L 100 -100 L 100 100 Z' },
    ...Array.from({ length: 6 }, (_, i) => ({ filename: `friend_${i + 1}`, svg_map_path: 'M -100 -100 L 100 -100 L 100 100 Z' })),
    { filename: 'solid_wall_hidden_cavern', svg_map_path: 'M -100 -100 L 100 -100 L 100 100 Z' },
    { filename: 'unknown', svg_map_path: 'M -100 -100 L 100 -100 L 100 100 Z' }]);
  expect(result).toMatchObject({ originX: -17920, originY: -7168, width: 2048, height: 1024, phaseX: -17920, phaseY: -7168 });
  expect(result.regions).toHaveLength(2);
  expect(result.regions[0].rings).toEqual([
    [{ x: -17920, y: -7168 }, { x: -16896, y: -7168 }, { x: -16896, y: -6144 }, { x: -17920, y: -6144 }],
    [{ x: -17664, y: -6912 }, { x: -17664, y: -6656 }, { x: -17408, y: -6656 }, { x: -17408, y: -6912 }],
  ]);
});

it('leaves the reported EDR chunk at -2842,8492 uncovered by biome backdrops', async () => {
  const { biomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const { biomes } = JSON.parse(readFileSync('src/data/biome_boundries_py.json', 'utf8'));
  const cavern = biomes.find((biome: { filename: string }) => biome.filename === 'solid_wall_hidden_cavern');
  const context = createCanvas(1, 1).getContext('2d');
  const x = -2842, y = 8492;
  expect(context.isPointInPath(new Path2D(cavern.svg_map_path), (x + 17920) / 512, (y + 7168) / 512)).toBe(true);
  for (const region of biomeBackgroundGeometry(biomes).regions) {
    const path = new Path2D();
    for (const ring of region.rings) {
      path.moveTo(ring[0].x, ring[0].y);
      for (const point of ring.slice(1)) path.lineTo(point.x, point.y);
      path.closePath();
    }
    expect(context.isPointInPath(path, x, y), region.textureKey).toBe(false);
  }
});

it('matches the baker background footprint throughout hell, including gaps without generated terrain', async () => {
  const { biomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const { biomes } = JSON.parse(readFileSync('src/data/biome_boundries_py.json', 'utf8'));
  const map = decode(readFileSync('lib/noita-telescope-vm/data/biome_maps/biome_map.png'));
  expect([map.width, map.height, map.channels]).toEqual([70, 48, 3]);
  const pixels = new Uint32Array(map.width * map.height);
  for (let y = 0; y < map.height; y++) for (let x = 0; x < map.width; x++) {
    const i = ((map.height - 1) * map.width + x) * 3;
    pixels[y * map.width + x] = (map.data[i] << 16) | (map.data[i + 1] << 8) | map.data[i + 2];
  }
  const terrain = createTerrainOwnership([], pixels, {}, map.width);
  const baked = createBackgroundOwnership(terrain, pixels, GENERATOR_CONFIG, 1);
  const geometry = biomeBackgroundGeometry(biomes);
  const paths = geometry.regions.map(region => {
    const path = new Path2D();
    for (const ring of region.rings) {
      path.moveTo(ring[0].x, ring[0].y);
      for (const point of ring.slice(1)) path.lineTo(point.x, point.y);
      path.closePath();
    }
    return { path, key: region.textureKey };
  });
  const context = createCanvas(1, 1).getContext('2d');
  for (let y = 0; y < 48; y++) for (let x = 0; x < 70; x++) {
    const wx = (x - 35) * 512 + 256, localY = WORLD_TOP + y * 512 + 256;
    const owner = baked.at(wx, localY);
    const expected = owner < 0 ? [] : [BIOME_BACKGROUND_MAP[baked.names[owner]]];
    expect(paths.filter(({ path }) => context.isPointInPath(path, wx, localY + WORLD_HEIGHT))
      .map(({ key }) => key), `hell cell ${x},${y}`).toEqual(expected);
    expect(terrain.at(wx, localY)).toBe(-1);
  }
  expect(geometry.originY + geometry.height).toBe(WORLD_TOP + 2 * WORLD_HEIGHT);
  for (const { path } of paths) {
    expect(context.isPointInPath(path, -160, WORLD_TOP + 2 * WORLD_HEIGHT + .5)).toBe(false);
    expect(context.isPointInPath(path, -160, WORLD_TOP - .5)).toBe(false);
  }
});

it('extends only the bottom-row coverage while preserving holes and winding', async () => {
  const { biomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const geometry = biomeBackgroundGeometry([
    { filename: 'the_end', svg_map_path: 'M 27 46 L 42 46 L 42 48 L 27 48 Z M 30 46 L 30 48 L 32 48 L 32 46 Z M 35 46 L 37 46 L 37 48 L 35 48 Z' },
    { filename: 'coalmine', svg_map_path: 'M 0 45 L 5 45 L 5 47 L 0 47 Z' },
  ]);
  const region = geometry.regions[0], path = new Path2D();
  for (const ring of region.rings) {
    path.moveTo(ring[0].x, ring[0].y);
    for (const point of ring.slice(1)) path.lineTo(point.x, point.y);
    path.closePath();
  }
  const context = createCanvas(1, 1).getContext('2d');
  for (let x = 26; x < 43; x++) {
    expect(context.isPointInPath(path, (x - 35) * 512 + 256, 20116))
      .toBe(x >= 27 && x < 42 && !(x >= 30 && x < 32));
  }
  expect(geometry.regions[1].rings).toHaveLength(1);
});

it('shares native artwork preparation and requests only revisioned local PNGs', async () => {
  const { prepareBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const [first, second] = await Promise.all([prepareBiomeBackgroundLayer(), prepareBiomeBackgroundLayer()]);
  expect(first).toBe(second);
  expect(await prepareBiomeBackgroundLayer()).toBe(first);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith('./biome_bg/background_coalmine.png?noitamap_revision=coal-revision', { cache: 'force-cache', signal: expect.any(AbortSignal) });
  expect(fetch).toHaveBeenCalledWith('./biome_bg/background_wandcave.png?noitamap_revision=wand-revision', { cache: 'force-cache', signal: expect.any(AbortSignal) });
  expect(state.cache.mock.calls.map(call => call.slice(0, 2))).toEqual([
    ['biome-background/background_coalmine.png', 'coal-revision'],
    ['biome-background/background_wandcave.png', 'wand-revision'],
  ]);
  expect(state.tiles).toHaveBeenCalledOnce();
  expect(state.tiles.mock.calls[0][0].textures.size).toBe(2);
});

it('decodes each original PNG from the shared page on a warm reload', async () => {
  const coal = new Blob(['coal']), wand = new Blob(['wand']);
  const file = vi.fn((name: string) => ({ async: async () => name === 'background_coalmine.png' ? coal : wand }));
  state.pack.mockResolvedValue({ file });
  const { prepareBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  await Promise.all([prepareBiomeBackgroundLayer(), prepareBiomeBackgroundLayer()]);
  expect(state.pack).toHaveBeenCalledExactlyOnceWith('biome_backgrounds', true);
  expect(createImageBitmap).toHaveBeenCalledWith(coal);
  expect(createImageBitmap).toHaveBeenCalledWith(wand);
  expect(fetch).not.toHaveBeenCalled();
});

it('closes partial artwork after a download failure and permits a clean retry', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response('missing', { status: 404 }));
  const { prepareBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  await expect(prepareBiomeBackgroundLayer()).rejects.toThrow('404');
  expect(state.tiles).not.toHaveBeenCalled();
  const bitmap = await vi.mocked(createImageBitmap).mock.results[0].value;
  expect(bitmap.close).toHaveBeenCalledOnce();
  await prepareBiomeBackgroundLayer();
  expect(state.tiles).toHaveBeenCalledOnce();
});

it('uses the generated Nightmare mask and center independently of regular biome boundaries', async () => {
  const { generatedBiomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const pixels = new Uint32Array(64 * 48);
  pixels.fill(GENERATOR_CONFIG.coalmine.color, 17 * 64 + 30, 17 * 64 + 33);
  const layer = generatedBiomeBackgroundGeometry(pixels, 64, 32, GENERATOR_CONFIG);
  expect(layer.originX).toBe(-16384);
  expect(layer.width).toBe(32768);
  const coal = layer.regions.find(region => region.textureKey === BIOME_BACKGROUND_MAP.coalmine)!;
  expect(coal.rings).toEqual([[{ x: -1024, y: 1536 }, { x: 512, y: 1536 }, { x: 512, y: 2048 }, { x: -1024, y: 2048 }]]);
});

it('paints only changed NG+ wall cells in the main vertical plane, including the western and eastern worlds', async () => {
  const { generatedBiomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const width = 64, rock = GENERATOR_CONFIG.solid_wall.color;
  const pixels = new Uint32Array(width * 48).fill(rock);
  const base = new Uint8Array(pixels.length * 4).fill(0x3d);
  // Seed 1244794027, NG+5 replaces jungle in world chunk (1, 15).
  const target = 29 * width + 33;
  base.set([0x80, 0x80, 0x00, 0xff], target * 4);
  const cells = changedNGPlusWalls(5, pixels, base);
  expect(cells).toEqual(Uint16Array.of(target));
  for (const level of [1, 4, 6, 28]) expect(changedNGPlusWalls(level, pixels, base)).toBeUndefined();
  for (const level of [10, 15, 20, 25]) expect(changedNGPlusWalls(level, pixels, base)).toEqual(cells);

  const owners = createPlaneOwnership([], pixels, pixels, GENERATOR_CONFIG, width, cells);
  for (const offset of [-32768, 0, 32768]) {
    expect(owners.names[owners.at(959 + offset, 8004)]).toBe('solid_wall');
    expect(owners.at(959 + 512 + offset, 8004)).toBe(-1);
  }
  expect(createPlaneOwnership([], pixels, pixels.slice(), GENERATOR_CONFIG, width, cells).at(959, 8004)).toBe(-1);
  const { regions } = generatedBiomeBackgroundGeometry(pixels, width, 32, GENERATOR_CONFIG, true, cells);
  expect(regions).toEqual([{ textureKey: NG_PLUS_WALL_TEXTURE, phaseX: 0, phaseY: 0,
    rings: [[{ x: 512, y: 7680 }, { x: 1024, y: 7680 }, { x: 1024, y: 8192 }, { x: 512, y: 8192 }]] }]);
});

it('paints each NG+ orb biome with its own game texture on both renderers', async () => {
  const { generatedBiomeBackgroundGeometry } = await import('../src/telescope/biome-background-layer');
  const archive = await JSZip.loadAsync(readFileSync('public/data.zip'));
  const pixels = new Uint32Array(64 * 48);
  const rooms = Object.entries(NG_PLUS_ORB_BACKGROUNDS);
  const config: Record<string, { color: number }> = GENERATOR_CONFIG;
  rooms.forEach(([name], i) => { pixels[47 * 64 + i] = config[name].color; });
  const terrain = createTerrainOwnership([], pixels, GENERATOR_CONFIG, 64);
  const baked = createBackgroundOwnership(terrain, pixels, GENERATOR_CONFIG, 0, true);
  const live = generatedBiomeBackgroundGeometry(pixels, 64, 32, GENERATOR_CONFIG, true);
  const hellPixels = new Uint32Array(pixels.length);
  for (let y = 0; y < 48; y++) hellPixels.set(pixels.subarray(47 * 64), y * 64);
  const hell = createBackgroundOwnership(terrain, hellPixels, GENERATOR_CONFIG, 1, true);
  for (const [i, [name, path]] of rooms.entries()) {
    const xml = await archive.file(`data/biome/orbrooms/${name}.xml`)!.async('text');
    expect(xml).toContain(`background_image="${path}"`);
    expect(readFileSync('public/biome_bg/' + path.split('/').pop())).toEqual(await archive.file(path)!.async('nodebuffer'));
    const x = (i - 32) * 512, y = 33 * 512;
    expect(baked.names[baked.at(x, y)]).toBe(name);
    expect(hell.names[hell.at(x, WORLD_TOP)]).toBe(name);
    expect(terrain.at(x, y)).toBe(-1);
    const region = live.regions.find(r => r.textureKey === path)!;
    expect(region.rings.some(ring => ring[0].x <= x && x < ring[1].x && ring[0].y === y && ring[2].y === y + 512 + WORLD_HEIGHT)).toBe(true);
  }
  expect(generatedBiomeBackgroundGeometry(pixels, 64, 32, GENERATOR_CONFIG).regions).toHaveLength(0);
  expect(createBackgroundOwnership(terrain, pixels, GENERATOR_CONFIG, 0)).toBe(terrain);
});

it('places a queued biome layer above the captures when both sky sources arrive first', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const capture = { source: { __staticBackground: true } }, sky = { source: { __seededSkyOverview: true } };
  const detail = { source: { __seededSkyOverview: true, __seededSkyDetail: true } };
  const terrain = { source: { __instantViewport: true } };
  const items: any[] = [capture];
  const viewer = { world: { getItemCount: () => items.length, getItemAt: (i: number) => items[i],
    getIndexOfItem: (item: any) => items.indexOf(item),
    setItemIndex: (item: any, index: number) => {
      items.splice(items.indexOf(item), 1); items.splice(index, 0, item);
    } }, addTiledImage: vi.fn() };
  const order = vi.fn();
  attachBiomeBackgroundLayer(viewer, layer, [0], () => true, () => order(items.slice()));
  const job = viewer.addTiledImage.mock.calls[0][0], biome = { source: job.tileSource };
  items.unshift(sky);
  items.push(detail, terrain);
  items.splice(job.index, 0, biome);
  expect(items).toEqual([sky, biome, capture, detail, terrain]);
  job.success({ item: biome });
  expect(order).toHaveBeenCalledExactlyOnceWith([sky, capture, detail, biome, terrain]);
});

it('places independently phased PW sources below subsequent terrain layers', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 5, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const attached = vi.fn();
  attachBiomeBackgroundLayer(viewer, layer, [-35840, 0, 35840], () => true, attached);
  expect(vi.mocked(layer.tiles.createSource).mock.calls).toEqual([[-35840], [0], [35840]]);
  expect(viewer.addTiledImage.mock.calls.map(([options]) => [options.x, options.y, options.width, options.index])).toEqual([
    [-53760, -7168, 2048, 5], [-17920, -7168, 2048, 5], [17920, -7168, 2048, 5],
  ]);
  const item = {};
  viewer.addTiledImage.mock.calls[0][0].success({ item });
  expect(attached).toHaveBeenCalledWith(item);
});

it('removes late attachments after reseeding and disposes failed attachments', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 0, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const destroy = vi.fn();
  vi.mocked(layer.tiles.createSource).mockReturnValueOnce({ destroy });
  let current = true;
  const attached = vi.fn();
  attachBiomeBackgroundLayer(viewer, layer, [0], () => current, attached);
  current = false;
  const options = viewer.addTiledImage.mock.calls[0][0], item = {};
  options.success({ item });
  expect(viewer.world.removeItem).toHaveBeenCalledWith(item);
  expect(attached).not.toHaveBeenCalled();
  options.error();
  expect(destroy).toHaveBeenCalledOnce();
  attachBiomeBackgroundLayer(viewer, layer, [0], () => current, attached);
  expect(viewer.addTiledImage).toHaveBeenCalledOnce();
});

it('shares pending and attached backgrounds across seeds without keeping an obsolete callback', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 4, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const first = vi.fn(), next = vi.fn();
  let current = true;
  attachBiomeBackgroundLayer(viewer, layer, [0], () => current, first);
  current = false;
  attachBiomeBackgroundLayer(viewer, layer, [0], () => true, next);
  const item = {};
  viewer.addTiledImage.mock.calls[0][0].success({ item });
  expect(first).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledExactlyOnceWith(item);
  expect(viewer.world.removeItem).not.toHaveBeenCalled();
  for (let i = 0; i < 5; i++) attachBiomeBackgroundLayer(viewer, layer, [0], () => true, next);
  expect(layer.tiles.createSource).toHaveBeenCalledOnce();
  expect(viewer.addTiledImage).toHaveBeenCalledOnce();
});

it('clears attached and pending backgrounds on baked/static navigation and rejects late callbacks', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer, clearBiomeBackgroundLayers } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 0, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const attached = vi.fn();
  const disposals: ReturnType<typeof vi.fn>[] = [];
  vi.mocked(layer.tiles.createSource).mockImplementation(() => {
    const destroy = vi.fn(); disposals.push(destroy); return { destroy };
  });
  attachBiomeBackgroundLayer(viewer, layer, [-35840, 0, 35840], () => true, attached);
  const options = viewer.addTiledImage.mock.calls.map(([options]) => options);
  const first = {}, late = {};
  options[0].success({ item: first });
  clearBiomeBackgroundLayers(viewer);
  clearBiomeBackgroundLayers(viewer);
  options[1].success({ item: late });
  expect(viewer.world.removeItem.mock.calls).toEqual([[first], [late]]);
  expect(attached).toHaveBeenCalledExactlyOnceWith(first);
  for (const destroy of disposals) expect(destroy).toHaveBeenCalledOnce();
  attachBiomeBackgroundLayer(viewer, layer, [0], () => true, attached);
  expect(layer.tiles.createSource).toHaveBeenCalledTimes(4);
});

it('keeps the middle background when light mode changes and rebuilds removed sources only', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 0, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const attached = vi.fn();
  attachBiomeBackgroundLayer(viewer, layer, [-35840, 0, 35840], () => true, attached);
  const items = viewer.addTiledImage.mock.calls.map(([options]) => {
    const item = { source: options.tileSource }; options.success({ item }); return item;
  });
  attachBiomeBackgroundLayer(viewer, layer, [0], () => true, attached);
  expect(viewer.world.removeItem.mock.calls).toEqual([[items[0]], [items[2]]]);
  expect(attached).toHaveBeenLastCalledWith(items[1]);
  attachBiomeBackgroundLayer(viewer, layer, [-35840, 0, 35840], () => true, attached);
  expect(layer.tiles.createSource).toHaveBeenCalledTimes(5);
  items[1].source.destroy();
  attachBiomeBackgroundLayer(viewer, layer, [-35840, 0, 35840], () => true, attached);
  expect(layer.tiles.createSource).toHaveBeenCalledTimes(6);
});

it('allows retry after both asynchronous and synchronous attachment failures', async () => {
  const { prepareBiomeBackgroundLayer, attachBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  const layer = await prepareBiomeBackgroundLayer();
  const viewer = { world: { getItemCount: () => 0, removeItem: vi.fn() }, addTiledImage: vi.fn() };
  const attach = () => attachBiomeBackgroundLayer(viewer, layer, [0], () => true, () => {});
  attach(); viewer.addTiledImage.mock.calls[0][0].error();
  viewer.addTiledImage.mockImplementationOnce(() => { throw new Error('OSD stopped'); });
  expect(attach).toThrow('OSD stopped');
  attach();
  expect(layer.tiles.createSource).toHaveBeenCalledTimes(3);
});

it.each([true, false])('keeps the original PNG available with WebP support set to %s', async supported => {
  const webp = new Blob(['coal'], { type: 'image/webp' }), png = new Blob(['wand'], { type: 'image/png' });
  const file = vi.fn((name: string) => {
    if (name === 'background_coalmine.webp') return { async: async () => webp };
    if (name === 'background_wandcave.png') return { async: async () => png };
    return null;
  });
  state.pack.mockResolvedValue({ file });
  if (!supported) vi.mocked(createImageBitmap).mockRejectedValueOnce(new Error('Unsupported WebP'));
  const { prepareBiomeBackgroundLayer } = await import('../src/telescope/biome-background-layer');
  await prepareBiomeBackgroundLayer();
  expect(createImageBitmap).toHaveBeenCalledWith(webp);
  expect(createImageBitmap).toHaveBeenCalledWith(png);
  expect(fetch).toHaveBeenCalledTimes(supported ? 0 : 1);
  if (!supported) expect(fetch).toHaveBeenCalledWith('./biome_bg/background_coalmine.png?noitamap_revision=coal-revision',
    expect.objectContaining({ cache: 'force-cache' }));
});
