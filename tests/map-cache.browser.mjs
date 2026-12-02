import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright';
import sharp from 'sharp';
import { createServer } from 'vite';

// Count requests at the HTTP server. Each visit opens a new document; no JS
// objects survive tab closure. The fixtures disable the browser's HTTP cache.
const root = fileURLToPath(new URL('../', import.meta.url));
const digest = data => createHash('sha256').update(data).digest();
const pixel = color => sharp({ create: { width: 1, height: 1, channels: 3, background: color } }).webp({ lossless: true }).toBuffer();
const blue = await pixel('#3366aa'), green = await pixel('#119955'), red = await pixel('#aa3333');
const files = new Map(), requests = new Map(), slots = {};
const atlas = '/__map_cache/artwork.webp';
files.set(atlas, blue);
for (const [name, visible, detail] of [
  ['daily', blue, blue], ['yesterday', blue, blue], ['next', green, green],
  ['third', blue, green], ['corrected', red, green],
]) {
  const index = Buffer.concat([digest(visible), digest(detail)]);
  const sha256 = digest(index).toString('hex'), base = '/__map_cache/' + name;
  const url = base + '/tile-hashes-' + sha256 + '.bin', tile = base + '/map_files/0/0_0.webp';
  files.set(url, index);
  files.set(tile, visible);
  slots[name] = { index: { url, sha256, tileSize: 512, width: 2, height: 1 }, tile, hash: digest(visible).toString('hex') };
}

const server = await createServer({
  root, configFile: false, publicDir: false, logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{ name: 'cache-fixture', configureServer(vite) {
    vite.middlewares.use((req, res, next) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (!path.startsWith('/__map_cache/')) return next();
      res.setHeader('Cache-Control', 'no-store');
      if (path === '/__map_cache/page') {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<!doctype html><title>Map cache test</title>');
      }
      if (!files.has(path)) { res.writeHead(404); return res.end(); }
      requests.set(path, (requests.get(path) ?? 0) + 1);
      res.setHeader('Content-Type', path.endsWith('.webp') ? 'image/webp' : 'application/octet-stream');
      res.end(files.get(path));
    });
  } }],
});
let browser;
try {
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  const useFirefox = process.env.PROBE_BROWSER === 'firefox';
  browser = await (useFirefox ? firefox : chromium).launch({
    executablePath: process.env.BROWSER_EXECUTABLE || undefined,
    ...(useFirefox && process.env.BROWSER_EXECUTABLE ? { channel: 'moz-firefox' } : {}),
  });
  const context = await browser.newContext();

  async function visit(name, seed, expectedTransfers, rotate = false) {
    const slot = slots[name], before = requests.get(slot.tile) ?? 0;
    const page = await context.newPage();
    try {
      await page.goto(origin + '/__map_cache/page');
      if (rotate) {
        const active = [{ seed: 3, indices: [slot.index] }, { seed: 2, indices: [slots.next.index] }];
        assert.equal(await page.evaluate(async slots => {
          const { retainPublishedBakes } = await import('/src/telescope/baked-retention.ts');
          return retainPublishedBakes({ group: 'regular', checked: Date.now(), slots });
        }, active), true);
      }
      const actual = await page.evaluate(async ({ slot, seed, atlas }) => {
        const { bakedTileReader } = await import('/src/telescope/baked-tile-cache.ts');
        const { immutableTelescopeAssets } = await import('/src/telescope/immutable-assets.ts');
        const artwork = await immutableTelescopeAssets.fetch('atlas-test', 'v1', () => fetch(atlas));
        if (!(await artwork.blob()).size) throw Error('Missing shared artwork');
        await immutableTelescopeAssets.flushWrites();
        const read = bakedTileReader('publication/' + seed + '/' + slot.index.sha256, slot.index, 'regular:' + seed);
        const bytes = await (await read(slot.tile, 'force-cache', new AbortController().signal)).arrayBuffer();
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
      }, { slot, seed, atlas });
      assert.equal(actual, slot.hash, name + ' displayed the wrong tile');
      await page.waitForFunction(async hash => {
        const { bakedImages } = await import('/src/telescope/baked-tile-cache.ts');
        return !!await bakedImages.get('webp/' + hash);
      }, slot.hash, { timeout: 10000 });
      const transferred = (requests.get(slot.tile) ?? 0) - before;
      assert.equal(transferred, expectedTransfers, name + ' tile transfers');
      console.log(name, 'tile downloads:', transferred);
    } finally { await page.close(); }
  }
  await visit('daily', 1, 1);
  await visit('daily', 1, 0);
  await visit('yesterday', 1, 0);
  await visit('next', 2, 1);
  await visit('third', 3, 0, true);
  await visit('corrected', 3, 1);
  assert.equal(requests.get(atlas), 1, 'shared artwork downloaded again across visits');
  console.log('Shared artwork downloads across all six visits:', requests.get(atlas));
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
