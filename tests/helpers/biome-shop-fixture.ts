import { getDataZip } from '../../src/data-archive';
import { ensurePixelSceneData, generateDynamicMap } from '../../src/telescope/telescope-adapter';
import { decodePngToRgba } from '../../src/telescope/png-decode';
import { loadSceneMaterialPainter } from '../../src/telescope/terrain-scenes';
// @ts-ignore -- this fixture exposes the production compositor and cache.
import { compositeSceneBitmap, getScenePngIndex, __warmSceneBuild, __clearSceneMemory } from '../../src/telescope/telescope-osd-bridge';

export async function checkBiomeShops() {
  const generation = await generateDynamicMap({seed: 64778, parallelWorlds: [0], unlocks: null});
  const shop = generation.pixelScenesByPW['0,0'].find(s => s.key === 'coalmine/shop' && s.x === 125 && s.y === 77);
  if (!shop) throw new Error('Missing the reported Mines shop');
  const index = await getScenePngIndex(), paint = await loadSceneMaterialPainter(), zip = (await getDataZip())!;
  const keys = ['coalmine/shop', 'coalmine_alt/shop_alt', 'excavationsite/shop', 'excavationsite/shop_alt',
    'snowcave/shop', 'crypt/shop', 'crypt/shop_b', 'vault/shop'];
  const samples = [];
  for (const key of keys) {
    const [biome, name] = key.split('/');
    const raw = await ensurePixelSceneData(key);
    const folder = biome === 'coalmine_alt' ? 'coalmine' : biome;
    const art = decodePngToRgba(await zip.file(`data/biome_impl/${folder}/shop_visual.png`)!.async('arraybuffer'));
    const scene = { ...shop, key, name, width: raw.width, height: raw.height, variantKey: 'biome=' + biome };
    // Compare through the same premultiplied canvas format, including translucent ice.
    const reference = new OffscreenCanvas(raw.width, raw.height).getContext('2d')!;
    const image = reference.createImageData(raw.width, raw.height);
    image.data.set(paint(scene, {width: raw.width, height: raw.height, data: raw.imgElement, visualArt: art}).pixels);
    reference.putImageData(image, 0, 0);
    const expected = reference.getImageData(0, 0, raw.width, raw.height).data;
    const output = await compositeSceneBitmap(key, scene, index, generation.seed);
    const rgba = output.bitmap.getContext('2d').getImageData(0, 0, scene.width, scene.height).data;
    let different = 0, shelves = 0, clear = 0;
    const wallColors = new Set<number>();
    for (let i = 0; i < rgba.length; i += 4) {
      if (expected[i + 3] !== rgba[i + 3] || (rgba[i + 3] && rgba.subarray(i, i + 3).some((v: number, c: number) => v !== expected[i + c]))) different++;
      if (art.data[i + 3] && rgba[i + 3]) shelves++;
      if (!rgba[i + 3]) clear++;
      if (raw.imgElement[i] === 255 && raw.imgElement[i+1] === 255 && raw.imgElement[i+2] === 255 && raw.imgElement[i+3])
        wallColors.add(rgba[i] << 16 | rgba[i+1] << 8 | rgba[i+2]);
    }
    samples.push({key, different, shelves, clear, wallColors: wallColors.size});
    if (key === shop.key) (globalThis as any).__warmSceneStore.set(key, {blob: output.blob, width: scene.width, height: scene.height});
    output.bitmap.close();
  }
  const moved = { ...shop, x: shop.x + 4096 };
  const selected = { ...generation, pixelScenesByPW: {'0,0': [shop, moved]} };
  let hashes: string[] = [];
  const passes = [];
  for (const phase of ['cold', 'warm', 'disk']) {
    if (phase === 'disk') __clearSceneMemory();
    (globalThis as any).__sceneComposites = 0;
    const built = await __warmSceneBuild(selected, [], true);
    try {
      const current = await Promise.all([shop, moved].map(async s => {
        const bmp = built.bitmapByKey.get(built.renderKey(s));
        const pixels = bmp.getContext('2d').getImageData(0, 0, s.width, s.height).data;
        return new Uint8Array(await crypto.subtle.digest('SHA-256', pixels)).toString();
      }));
      if (phase === 'cold') hashes = current;
      passes.push({ composites: (globalThis as any).__sceneComposites, distinct: current[0] !== current[1],
        stable: current.every((value, i) => value === hashes[i]) });
    } finally { built.release(); }
  }
  return { samples, passes };
}
