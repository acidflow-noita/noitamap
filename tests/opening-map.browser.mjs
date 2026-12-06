import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// The HTML must show geography while viewer JS and tile origins are unavailable.
// Separate documents rule out a previous seed's pixels.
const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin !== origin || request.resourceType() === 'script') return route.abort();
    return route.continue();
  });
  async function terrain(query) {
    await page.goto(origin + '/?' + query, { waitUntil: 'load' });
    return page.locator('#opening-map').evaluate(canvas => {
      if (canvas.hidden) return null;
      // Sample the central terrain, below the sky. NG+ and Nightmare depend on the seed.
      const pixels = canvas.getContext('2d').getImageData(0, Math.round(canvas.height * .55), canvas.width, 1).data;
      return { colors: new Set(new Uint32Array(pixels.buffer)).size, row: Array.from(pixels) };
    });
  }
  assert.ok((await terrain('m=dy')).colors > 5);
  for (const mode of ['m=dngp&ng=3', 'm=dn']) {
    const first = await terrain(mode + '&se=195331'), second = await terrain(mode + '&se=64778320');
    assert.ok(first.colors > 5 && second.colors > 5);
    assert.notDeepEqual(first.row, second.row);
  }
  assert.equal(await terrain('m=r'), null);
  assert.equal(await terrain('m=dy&c=b'), null);
} finally {
  await browser?.close();
  await server.close();
}
