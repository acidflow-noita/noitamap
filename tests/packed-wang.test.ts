import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeAssetInputs, dataArchivesPlugin } from '../build_scripts/vite-data-archives';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { telescopeInputsPlugin, telescopeTemplateIndex } from '../build_scripts/vite-telescope-inputs';
import type { RuntimeAssetIndex } from '../build_scripts/runtime-assets';

const state = vi.hoisted(() => ({ packedTemplates: {}, default: {} as RuntimeAssetIndex, wangPage: {} as RuntimeAssetIndex }));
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

it('decodes every Wang channel exactly and keeps one packed receipt instead of duplicate original pages', async () => {
  const { preparedWang, requests, loaders } = await fixture();
  const { wang } = await inputs.read();
  const names = Object.keys(state.wangPage.entries);
  expect(names).toContain('data/wang_tiles/coalmine.png');
  expect(names).toContain('data/wang_tiles/static/watchtower_fg.png');
  expect(names).not.toContain('data/wang_tiles/winter_caves.png');
  const images = await Promise.all(names.map(name => preparedWang('../' + name)));
  expect(requests).toEqual([state.wangPage.pages[0].file]);
  vi.stubGlobal('DecompressionStream', undefined);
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
