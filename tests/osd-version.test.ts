import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('serves the same pinned OpenSeadragon build used by the tile-loading tests', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const version = manifest.devDependencies.openseadragon;

  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const asset = `/vendor/openseadragon-${version}/openseadragon.min.js`;
  expect(html).toContain(`src="${asset}"`);
  const shipped = readFileSync(new URL('../public' + asset, import.meta.url));
  const installed = readFileSync(new URL('../node_modules/openseadragon/build/openseadragon/openseadragon.min.js', import.meta.url));
  expect(shipped.equals(installed)).toBe(true);
  expect(lock.packages[''].devDependencies.openseadragon).toBe(version);
  expect(lock.packages['node_modules/openseadragon'].version).toBe(version);
});
