import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright';
import { createServer } from 'vite';

// Only the local shader module and synthetic RGBA pixels are needed. Compare
// against the Canvas path before/after resize and a real lost WebGL context.
const server = await createServer({
  configFile: false, publicDir: false, logLevel: 'error', optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{ name: 'drawer-test', configureServer(vite) {
    vite.middlewares.use('/test', (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>Drawer regression</title>');
    });
  } }],
});
let browser;
try {
  await server.listen();
  browser = process.env.PROBE_BROWSER === 'firefox'
    ? await firefox.launch({ firefoxUserPrefs: { 'webgl.force-enabled': true } })
    : await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/test');
  const result = await page.evaluate(async () => {
    const { SpriteRenderer, packScenes } = await import('/src/telescope/sprite-batch.ts');
    const { NavigationSprites, drawNavigationSprites } = await import('/src/telescope/navigation-sprites.ts');
    const canvas = document.createElement('canvas'), source = document.createElement('canvas');
    source.width = source.height = 4;
    const pixels = source.getContext('2d');
    pixels.fillStyle = '#ff3300'; pixels.fillRect(0, 0, 4, 4);
    pixels.fillStyle = '#0033ff'; pixels.fillRect(0, 0, 2, 2);
    const image = await createImageBitmap(source);
    const batch = packScenes([{ bitmap: image, x: 1, y: 1, width: 4, height: 4 }], 128, 1024);
    const context = canvas.getContext('2d');
    let redraws = 0;
    const renderer = new SpriteRenderer(() => redraws++);
    const frame = (size, turn = false) => {
      canvas.width = canvas.height = size;
      context.setTransform(2, 0, 0, 2, 2, 4);
      if (turn) batch.vertices[6] = -4;
      if (!renderer.draw(context, batch)) return false;
      const get = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data).join(',');
      return [get(5, 7), get(5, 12), get(0, 0), context.getTransform().a];
    };
    const initial = frame(16);
    if (!initial) throw Error('No usable WebGL2 renderer');
    const resized = frame(32);
    renderer.release(batch);
    const rotated = frame(32, true);
    const gl = renderer.gl, extension = gl.getExtension('WEBGL_lose_context');
    if (!extension) throw Error('Browser does not support forced context loss');
    const wait = event => new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(Error('Missing ' + event)), 5000);
      gl.canvas.addEventListener(event, () => { clearTimeout(limit); resolve(); }, { once: true });
    });
    const loss = wait('webglcontextlost');
    extension.loseContext();
    await loss;
    const lost = frame(16);
    const restored = wait('webglcontextrestored');
    await new Promise(resolve => setTimeout(resolve, 50));
    extension.restoreContext();
    await restored;
    const after = frame(16);
    renderer.destroy();
    // Overlapping batches must stay in order without a synchronous copy
    // into the map drawer. A snapshot must see the same composited image.
    document.body.append(canvas);
    let moving = true;
    const viewport = { getCenter: () => ({ x: 0, y: 0 }), getZoom: () => .00001 };
    const compositor = new NavigationSprites({ viewport, isAnimating: () => moving, forceRedraw() {} });
    const upper = packScenes([{ bitmap: image, x: 3, y: 1, width: 4, height: 4 }], 128, 1024);
    batch.vertices[6] = 4;
    const items = [
      { opacity: 1, source: { __pixelScenes: true, navigationBatch: () => batch } },
      { opacity: 1, _isMarkerLayer: true, source: { navigationBatch: () => upper } },
    ];
    const composed = () => {
      context.resetTransform();
      context.clearRect(0, 0, canvas.width, canvas.height);
      compositor.draw(context, items, () => {
        for (const item of items) if (!drawNavigationSprites(context, item.source)) {
          context.drawImage(image, item === items[0] ? 1 : 3, 1);
        }
      });
      compositor.snapshot(context);
      return Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
    };
    const during = composed();
    const overlay = canvas.nextElementSibling;
    if (!(overlay instanceof HTMLCanvasElement) || overlay.style.visibility !== 'visible')
      throw Error('Moving sprites did not reach the display');
    moving = false;
    const still = composed();
    if (overlay.style.visibility !== 'hidden' || !still.every((value, i) => value === during[i]))
      throw Error('Settled sprites differ from aligned compositor output');
    compositor.destroy();
    if (overlay.isConnected) throw Error('Navigation surface survived disposal');

    // A narrow sprite may miss every pixel centre. It still contributes
    // coverage, and the adjacent green atlas entry must stay out of it.
    const atlas = new OffscreenCanvas(16, 8), ink = atlas.getContext('2d');
    ink.fillStyle = 'lime'; ink.fillRect(0, 0, 16, 8);
    ink.fillStyle = 'red'; ink.fillRect(0, 0, 8, 8);
    const texture = atlas.transferToImageBitmap();
    const narrow = { width: 16, height: 8, atlas: [{ image: texture, x: 0, y: 0 }],
      vertices: new Float32Array([1.125, 1.125, .25, .25, 0, 0, 8, 8]) };
    const layer = new SpriteRenderer(() => {}, true);
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (!layer.draw(context, narrow)) throw Error('Missing subpixel sprite renderer');
    const [red, green, , alpha] = context.getImageData(1, 1, 1, 1).data;
    if (red < 240 || green !== 0 || alpha < 14 || alpha > 17) throw Error('Subpixel sprite lost coverage or sampled outside its atlas entry');
    const send = layer.gl.texSubImage2D.bind(layer.gl);
    let uploads = 0;
    layer.gl.texSubImage2D = (...args) => { uploads++; send(...args); };
    const staged = packScenes([
      { bitmap: image, x: 1, y: 1, width: 4, height: 4 },
      { bitmap: texture, x: 8, y: 2, width: 16, height: 8 },
    ], 128, 4096);
    if (layer.prepare(staged, () => uploads === 1) !== undefined || uploads !== 1)
      throw Error('Partial upload consumed the idle budget');
    if (!layer.draw(context, staged) || uploads !== 2 || !layer.draw(context, staged) || uploads !== 2)
      throw Error('Drawing did not resume and finish the pending upload exactly once');
    // A one-pixel marker can fall exactly on a texel boundary even with
    // a fractional camera. Check both the first sample and a later column
    // of a span, using the same software Canvas as stationary marker art.
    const ties = () => {
      const reference = new OffscreenCanvas(3110, 8).getContext('2d', { willReadFrequently: true });
      for (const [scale, origin, x, size, split, column] of [
        [.03250691812698392, 207.97714526282059, 88350.5078125, 24, 16, 3080],
        [.06, -2537.204833984375, 51240.4140625, 48, 38, 539],
        [.06, -2537.204833984375, 53919.4140625, 18, 9, 698],
        [.05, -1623.6707719802857, 50113.4140625, 20, 10, 882],
      ]) {
        const source = new OffscreenCanvas(size, size);
        const ink = source.getContext('2d', { willReadFrequently: true });
        ink.fillStyle = 'red'; ink.fillRect(0, 0, split, size);
        ink.fillStyle = 'lime'; ink.fillRect(split, 0, size - split, size);
        const bitmap = source.transferToImageBitmap();
        const sheet = packScenes([{ bitmap, x, y: 0, width: size, height: size }], 128, 16384);
        canvas.width = reference.canvas.width;
        canvas.height = reference.canvas.height;
        reference.resetTransform();
        reference.clearRect(0, 0, canvas.width, canvas.height);
        context.setTransform(scale, 0, 0, scale, origin, 1.11);
        reference.setTransform(scale, 0, 0, scale, origin, 1.11);
        reference.imageSmoothingEnabled = false;
        reference.drawImage(bitmap, 0, 0, size, size, x, 0, size, size);
        if (!layer.draw(context, sheet)) throw Error('Missing sprite at a texel boundary');
        const a = reference.getImageData(column, 1, 1, 1).data;
        const b = context.getImageData(column, 1, 1, 1).data;
        if (!a[3] || a.some((value, channel) => Math.abs(value - b[channel]) > 8))
          throw Error('Moved marker sampled a different texel ' + JSON.stringify([[...a], [...b]]));
        layer.release(sheet);
        bitmap.close();
      }
      canvas.width = canvas.height = 48;
    };
    ties();
    // Sparse edge pixels are between the scene and POI passes. Upload a
    // 41px patch to catch precision errors from normalizing device texels.
    const edges = new ImageData(41, 41);
    for (let i = 0; i < 41 * 41; i++) edges.data.set(i % 2 ? [255, 255, 0, 255] : [0, 255, 255, 255], i * 4);
    const read = (x, y) => {
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(layer.surface, 0, 0);
      return Array.from(context.getImageData(x, y, 1, 1).data).join(',');
    };
    const patchFrame = () => {
      if (!layer.draw(context, batch, 'first') || !layer.paintPatch(context, edges, 2, 2)) throw Error('Missing edge layer');
      if (read(2, 2) !== '0,255,255,255' || read(3, 2) !== '255,255,0,255' || read(31, 30) !== '255,255,0,255')
        throw Error('Device-space edge texels were resampled ' + JSON.stringify([read(2, 2), read(3, 2), read(31, 30)]));
      const small = new ImageData(new Uint8ClampedArray([0, 255, 0, 255]), 1, 1);
      if (!layer.paintPatch(context, small, 2, 2) || read(2, 2) !== '0,255,0,255' || read(3, 2) !== '255,255,0,255')
        throw Error('Patch texture reuse leaked old pixels');
      if (!layer.draw(context, upper, 'over') || read(3, 2) !== '0,51,255,255') throw Error('Marker was under edge artwork');
      if (layer.paintPatch(context, new ImageData(259, 1), 0, 0)) throw Error('Oversized edge upload escaped its budget');
    };
    patchFrame();
    const lose = layer.gl.getExtension('WEBGL_lose_context');
    const event = name => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Missing overlay ' + name)), 5000);
      layer.surface.addEventListener(name, () => { clearTimeout(timeout); resolve(); }, { once: true });
    });
    const lostOverlay = event('webglcontextlost');
    lose.loseContext();
    await lostOverlay;
    if (layer.paintPatch(context, edges, 0, 0) || layer.patch || layer.layers.size) throw Error('Patch survived context loss');
    const restoredOverlay = event('webglcontextrestored');
    await new Promise(resolve => setTimeout(resolve, 50));
    lose.restoreContext();
    await restoredOverlay;
    if (!layer.paintPatch(context, edges, 0, 0, 'first') || read(1, 0) !== '255,255,0,255')
      throw Error('The border could not open a frame after graphics recovery');
    if (!layer.draw(context, upper, 'over') || read(3, 2) !== '0,51,255,255')
      throw Error('A scene did not cover the border');
    patchFrame();
    ties();
    layer.destroy();
    if (layer.patch || layer.layers.size) throw Error('Patch survived renderer teardown');
    texture.close();
    image.close();
    return { initial, resized, rotated, lost, after, redraws, released: !renderer.draw(context, batch) };
  });
  const top = ['0,51,255,255', '255,51,0,255', '0,0,0,0', 2];
  const rotated = [top[1], top[0], top[2], 2];
  assert.deepEqual(result, { initial: top, resized: top, rotated, lost: false, after: rotated, redraws: 2, released: true });
  console.log('Sprite orientation, opacity, resize, edge uploads, context loss, recovery and disposal passed.');
} finally {
  await browser?.close();
  await server.close();
}
