import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeAssetInputs, dataArchivesPlugin } from '../build_scripts/vite-data-archives';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { telescopeInputsPlugin, telescopeTemplateIndex } from '../build_scripts/vite-telescope-inputs';
import type { RuntimeAssetIndex } from '../build_scripts/runtime-assets';
import type { WangPage } from '../src/telescope/wang-page';

const state = vi.hoisted(() => ({ packedTemplates: {}, default: {} as RuntimeAssetIndex, wangPage: {} as WangPage }));
vi.mock('virtual:noitamap-telescope-templates', () => state);
vi.mock('virtual:noitamap-asset-pages', () => ({ assetManifests: {} }));
const root = resolve(import.meta.dirname, '..');
const inputs = createRuntimeAssetInputs(root);
const forks = ['noita-telescope', 'noita-telescope-vm'].map(name => resolve(root, 'lib', name, 'js'));
const compressed = globalThis.DecompressionStream;

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function fixture(failure?: string) {
  vi.resetModules();
  const { wang, assets, manifests } = await inputs.read();
  const index = (key: string) => JSON.parse(assets.get(manifests[key].file)!.toString());
  state.default = telescopeTemplateIndex(index('main'), index('wang_tiles'));
  state.wangPage = wang!.index;
  const requests: string[] = [];
  vi.stubGlobal('location', new URL('https://map.test/'));
  vi.stubGlobal('caches', undefined);
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname.slice(1);
    requests.push(path);
    const compact = path === state.wangPage.pages[0].file;
    if (compact && failure === 'missing') return new Response('gone', { status: 404 });
    const bytes = Uint8Array.from(assets.get(path)!);
    if (compact && failure === 'damaged') bytes[bytes.length - 1] ^= 1;
    return new Response(bytes);
  });
  const { preparedWang, getFromZipFirst } = await import('../src/telescope/template-inputs');
  const build = telescopeInputsPlugin(root, forks, inputs);
  const loaders = await Promise.all(forks.map(async dir => {
    const path = resolve(dir, 'png_sanitizer.js');
    const source = await readFile(path, 'utf8');
    const transformed = (build.transform as any).handler(source, path).code;
    const { code } = await browserTelescopeSource(transformed, path);
    return new Function('loadUpng', 'getFromZipFirst', 'preparedTemplate', 'preparedWang',
      code.slice(code.indexOf('async function loadPNG('), code.indexOf('\nexport {')) + '\nreturn loadPNG;')(
      async () => createRequire(import.meta.url)('upng-js'), getFromZipFirst, () => undefined, preparedWang);
  }));
  return { preparedWang, requests, loaders };
}

it('shares one bounded inflate across a whole layout batch and releases it afterwards', async () => {
  const { preparedWang, requests } = await fixture();
  const { loadWangTemplates } = await import('../src/telescope/wang-templates');
  let streams = 0;
  vi.stubGlobal('DecompressionStream', class extends compressed {
    constructor(format: CompressionFormat) { super(format); streams++; }
  });
  const configs = Object.keys(state.wangPage.entries).map(name => ({
    wangFile: '../' + name, wangData: undefined as Awaited<ReturnType<typeof preparedWang>>,
  }));
  const config = Object.fromEntries(configs.map((cfg, i) => [i, cfg]));
  const duplicate = { ...configs[0] };
  await loadWangTemplates({ ...config, duplicate }, preparedWang);
  expect(streams).toBe(1);
  expect(configs.every(item => item.wangData)).toBe(true);
  expect(duplicate.wangData).toBe(configs[0].wangData);
  const next = await preparedWang(configs[0].wangFile);
  expect(streams).toBe(2);
  expect(next!.data.buffer).not.toBe(configs[0].wangData!.data.buffer);
  expect(Buffer.from(next!.data).equals(Buffer.from(configs[0].wangData!.data))).toBe(true);
  expect(requests).toEqual([state.wangPage.pages[0].file]);
});

it.each(['short', 'long', 'offset', 'truncated', 'oversize', 'dimensions'])('rejects a %s Wang page and retries the original PNG', async fault => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { loaders, requests } = await fixture();
  const name = 'data/wang_tiles/coalmine.png';
  const index = state.wangPage = structuredClone(state.wangPage);
  if (fault === 'short') index.bytes--;
  if (fault === 'long') index.bytes++;
  if (fault === 'oversize') index.bytes = Number.MAX_SAFE_INTEGER;
  if (fault === 'offset') index.entries[name][0]++;
  if (fault === 'truncated') index.entries[name][1] -= 3;
  if (fault === 'dimensions') index.entries[name][2]++;
  const loaded = await loaders[0]('../' + name, { bitmap: false });
  expect(loaded.data.length).toBe(loaded.width * loaded.height * 4);
  expect(requests.at(-1)).toBe(state.default.pages[state.default.entries[name][0]].file);
});

it('decodes Wang and Mines pixels exactly and warms only the chosen pages', async () => {
  const { preparedWang, requests, loaders } = await fixture();
  const { wang, assets, manifests } = await inputs.read();
  const names = Object.keys(state.wangPage.entries);
  expect(names).toContain('data/wang_tiles/coalmine.png');
  expect(names).toContain('data/wang_tiles/static/watchtower_fg.png');
  expect(names).not.toContain('data/wang_tiles/winter_caves.png');
  const images = await Promise.all(names.map(name => preparedWang('../' + name)));
  expect(requests).toEqual([state.wangPage.pages[0].file]);
  const { AssetCatalog } = await import('../src/data-archive');
  const { decodePngToRgba } = await import('../src/telescope/png-decode');
  const index: RuntimeAssetIndex = JSON.parse(assets.get(manifests.render.file)!.toString());
  const path = 'data/weather_gfx/background_coalmine.png';
  const original = index.pages[index.entries[path][0]], packed = original.indexed!.page;
  const file = new AssetCatalog(index).file(path)!;
  const mine = await file.indexedPixels();
  expect(requests.at(-1)).toBe(packed.file);
  expect(packed.bytes).toBeLessThan(original.bytes);
  const expected = decodePngToRgba(await file.async('arraybuffer'));
  expect(Buffer.from(mine!.data).equals(Buffer.from(expected.data))).toBe(true);
  vi.stubGlobal('DecompressionStream', undefined);
  expect(await file.indexedPixels()).toBeUndefined();
  for (const loader of loaders) for (const [i, name] of names.entries()) {
    const original = await loader('../' + name, { bitmap: false });
    expect([images[i]?.width, images[i]?.height]).toEqual([original.width, original.height]);
    expect(Buffer.from(images[i]!.data).equals(Buffer.from(original.data)), name).toBe(true);
  }
  const plugin = dataArchivesPlugin(root, inputs);
  const code = await (plugin.load as any).call({ addWatchFile() {} }, '\0virtual:noitamap-asset-pages');
  const warm = new Function('DecompressionStream', code.replaceAll('export const', 'const') +
    '\nreturn warmPages.map(page => page.file);');
  const compact = warm(compressed), fallback = warm(undefined);
  expect(compact).toContain(packed.file);
  expect(compact).not.toContain(original.file);
  expect(fallback).toContain(original.file);
  expect(fallback).not.toContain(packed.file);
  expect(compact).toContain(state.wangPage.pages[0].file);
  expect(fallback).not.toContain(state.wangPage.pages[0].file);
  for (const file of wang!.replaced) {
    expect(compact).not.toContain(file);
    expect(fallback).toContain(file);
  }
});

it.each(['missing', 'damaged', 'unsupported'])('keeps original PNG decoding available for %s compact inputs', async failure => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { loaders, requests } = await fixture(failure);
  if (failure === 'unsupported') vi.stubGlobal('DecompressionStream', undefined);
  const name = 'data/wang_tiles/coalmine.png';
  const loaded = await loaders[0]('../' + name, { bitmap: false });
  expect(loaded.data.length).toBe(loaded.width * loaded.height * 4);
  const [i] = state.default.entries[name];
  expect(requests.at(-1)).toBe(state.default.pages[i].file);
  expect(requests).toHaveLength(failure === 'unsupported' ? 1 : 2);
});
