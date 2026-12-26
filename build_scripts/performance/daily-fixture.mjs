import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const seedURL = 'https://daily-seed.acidflow.stream/current_seed.txt';
const previousURL = 'https://daily-seed.acidflow.stream/previous_seed.txt';
const assetHosts = ['left', 'middle', 'right'].map(world => `daily-${world}.acidflow.stream`);
const metadataHosts = [...assetHosts, ...assetHosts.map(host => 'previous-' + host)];
const previousManifests = assetHosts.map(host => 'https://previous-' + host + '/manifest.json');
export const fixturePath = '/__daily_fixture__/';
const normalized = href => { const url = new URL(href); return url.origin + url.pathname; };
const headersForReplay = headers => Object.fromEntries(Object.entries(headers).filter(([name]) =>
  !['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie'].includes(name.toLowerCase())));

/** Capture real published bytes outside timings, then replay them for every
 * version/profile. An uncaptured request fails instead of hitting a new Daily
 * halfway through a comparison or inventing a synthetic bake. */
export function createDailyReplay(seed, previousSeed) {
  if (![seed, previousSeed].every(n => Number.isInteger(n) && n > 0 && n <= 0xffffffff))
    throw Error('Daily fixture requires valid captured seed identities');
  const assets = new Map();
  const pointer = value => ({ status: 200, headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }, body: Buffer.from(String(value)) });
  assets.set(seedURL, pointer(seed));
  assets.set(previousURL, pointer(previousSeed));
  return {
    assets,
    capture(url, response) {
      const key = normalized(url), parsed = new URL(key);
      if (!metadataHosts.includes(parsed.hostname)) return;
      if (response.status !== 200) throw Error(`Baked fixture HTTP ${response.status}: ${key}`);
      const value = { status: 200, headers: headersForReplay(response.headers), body: Buffer.from(response.body) };
      const old = assets.get(key);
      if (old && !old.body.equals(value.body)) throw Error(`Baked fixture changed while capturing: ${key}`);
      assets.set(key, value);
    },
    response(url) {
      const key = normalized(url), value = assets.get(key);
      if (!value) throw Error(`Uncaptured baked fixture asset: ${key}`);
      return value;
    },
    manifest() {
      return { seed, previousSeed, scope: 'Published baked startup at the configured viewport; frozen seed pointers and exact baked response bodies.',
        assets: [...assets].map(([url, value]) => ({ url, bytes: value.body.length,
          sha256: createHash('sha256').update(value.body).digest('hex') })) };
    },
  };
}

/** OSD may skip an intermediate level during capture and request it during
 * a slower measured load. Include every overview tile, independent of that
 * request order; these small levels fit within the benchmark viewport. */
export function dailyOverviewUrls(daily, viewport) {
  const extent = Math.max(viewport.width, viewport.height);
  if (!Number.isFinite(extent) || extent <= 0) throw Error('Invalid fixture viewport');
  const urls = [];
  for (const [index, descriptor] of daily.descriptors.entries()) {
    const image = descriptor.json.Image;
    const width = Number(image.Size.Width), height = Number(image.Size.Height), tileSize = Number(image.TileSize);
    if (![width, height, tileSize].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid fixture DZI dimensions');
    const maxLevel = Math.ceil(Math.log2(Math.max(width, height)));
    const overviewLevel = Math.min(maxLevel, Math.ceil(Math.log2(extent)));
    const base = new URL(image.Url || 'map_files/', descriptor.url);
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    if (!assetHosts.includes(base.hostname)) throw Error('Unexpected fixture tile host');
    for (let level = 0; level <= overviewLevel; level++) {
      const divisor = 2 ** (maxLevel - level);
      const columns = Math.ceil(Math.ceil(width / divisor) / tileSize);
      const rows = Math.ceil(Math.ceil(height / divisor) / tileSize);
      if (urls.length + columns * rows > 512) throw Error('Daily overview exceeds the bounded fixture size');
      for (let x = 0; x < columns; x++) for (let y = 0; y < rows; y++) {
        const url = new URL(`${level}/${x}_${y}.${image.Format}`, base);
        const version = daily.manifests[index].generatedAt;
        if (version) url.searchParams.set('v', version);
        urls.push(url.href);
      }
    }
  }
  return urls;
}

/** A candidate opening with a compact pack and inline overview hashes can
 * skip both files needed by the older versions in the same comparison. */
export function dailyMetadataUrls(daily) {
  // The current build may cancel side probes once it sees an obsolete
  // middle world. Older builds still need the full previous publication.
  const urls = [...previousManifests];
  for (const [index, host] of assetHosts.entries()) {
    const m = daily.manifests[index], base = 'https://' + host;
    urls.push(base + '/map.dzi', base + '/generation.json?v=' + daily.seed);
    const pack = m.generationPack;
    if (pack?.version === 1 && /^[a-f0-9]{64}$/.test(pack.sha256))
      urls.push(base + '/generation-v1.bin?v=' + pack.sha256);
    const table = m.tileIndex;
    if (table?.version === 1 && /^[a-f0-9]{64}$/.test(table.sha256)) {
      const url = base + '/tile-hashes-' + table.sha256 + '.bin';
      urls.push(url);
      if (table.gzip === true) urls.push(url + '.gz');
    }
  }
  return urls;
}

export function verifyDailyAsset(url, body) {
  const name = new URL(url);
  const index = /tile-hashes-([0-9a-f]{64})\.bin(\.gz)?$/.exec(name.pathname);
  const expected = index?.[1] ?? (name.pathname === '/generation-v1.bin' && name.searchParams.get('v'));
  if (!expected) return;
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  // A CDN can also have applied HTTP decompression to the .gz sibling.
  if (digest(body) === expected || (index?.[2] && digest(gunzipSync(body)) === expected)) return;
  throw Error('Baked fixture digest mismatch: ' + name.pathname);
}

/** Rewrite the public Daily transports to the local snapshot. The separate
 * synthetic mode keeps all remote HTTP requests on its local fixture. Using
 * Playwright routing here would disable the browser's entire HTTP cache and
 * invalidate the reload measurements. The production bundles stay unchanged. */
export function installDailyTransport({ origin, path, synthetic = false }) {
  const remap = value => {
    try {
      const url = new URL(String(value), location.href);
      if (synthetic) {
        if (url.origin === origin || !/^https?:$/.test(url.protocol)) return value;
      } else if (!/^(?:daily-seed|(?:previous-)?daily-(?:left|middle|right))\.acidflow\.stream$/.test(url.hostname)) return value;
      return origin + path + url.hostname + url.pathname + url.search;
    } catch { return value; }
  };
  const fetchOriginal = window.fetch;
  window.fetch = (input, init) => {
    if (input instanceof Request) {
      const mapped = remap(input.url);
      return fetchOriginal.call(window, mapped === input.url ? input : new Request(mapped, input), init);
    }
    return fetchOriginal.call(window, remap(input), init);
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) { return open.call(this, method, remap(url), ...rest); };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { ...src, set(value) { src.set.call(this, remap(value)); } });
}

export async function captureDailyResponse(replay, response, probe) {
  const url = response.url(), status = response.status();
  if (status !== 200) throw Error(`Baked fixture HTTP ${status}: ${url}`);
  const headers = await response.allHeaders();
  let body;
  try {
    body = await response.body();
  } catch (error) {
    // Chromium can discard a body before DevTools reads it. Request those
    // bytes from the same URL in the separate, untimed browser probe.
    if (!String(error).includes('Network.loadNetworkResource')) throw error;
  }
  // DevTools can also return an empty buffer for a large response it
  // evicted. The probe must still return nonempty, publication-matched data.
  if (!body?.length) {
    const result = await probe.evaluate(async url => {
      const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (r.status !== 200) throw Error(`Baked fixture HTTP ${r.status}: ${url}`);
      const blob = await r.blob();
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      return { base64: data.slice(data.indexOf(',') + 1), etag: r.headers.get('etag') };
    }, url);
    if (headers.etag && result.etag && headers.etag !== result.etag) throw Error(`Baked fixture changed while capturing: ${url}`);
    body = Buffer.from(result.base64, 'base64');
  }
  if (!body.length) throw Error(`Empty baked fixture response: ${url}`);
  replay.capture(url, { status, headers, body });
}

/** A rejected previous bake cancels both side probes. The live viewer also
 * stops waiting for optional tile indexes after three seconds. Only retry
 * files which the fixture independently fetches and validates below. */
export function cancelledMetadataProbe(request, metadata) {
  if (request.method() !== 'GET' || !/^(?:net::ERR_ABORTED|NS_BINDING_ABORTED)$/.test(request.failure()?.errorText)) return false;
  const key = normalized(request.url());
  return metadata.includes(key) && (key === previousManifests[0] || key === previousManifests[2] ||
    /\/tile-hashes-[0-9a-f]{64}\.bin(?:\.gz)?$/.test(key));
}

export async function captureDailyFixture(browser, origin, daily, config, probe) {
  const replay = createDailyReplay(daily.seed, daily.previousSeed), errors = [], pending = [], inFlight = new Set();
  const metadata = dailyMetadataUrls(daily);
  // Tiles can be on screen while the last optional index is still arriving.
  // Only the untimed capture waits for every requested response body.
  let drained;
  const finished = request => {
    if (!inFlight.delete(request)) return false;
    if (!inFlight.size) drained?.();
    return true;
  };
  const finishReads = async () => {
    if (inFlight.size) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        drained = undefined;
        reject(Error('Unfinished Daily requests: ' + [...inFlight].map(r => r.url()).join(', ')));
      }, 15000);
      drained = () => { clearTimeout(timer); drained = undefined; resolve(); };
    });
    await Promise.all(pending);
    if (errors.length) throw Error(errors.join('\n'));
  };
  const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: 1 });
  try {
    // Freeze date detection before booting the actual baked route. The live
    // capture still fetches every manifest, generation file, DZI and tile.
    await context.route('https://daily-seed.acidflow.stream/**', route => route.fulfill(replay.response(route.request().url())));
    const page = await context.newPage();
    page.on('request', request => { if (metadataHosts.includes(new URL(request.url()).hostname)) inFlight.add(request); });
    // A response event can precede a deliberate cancellation. Only read
    // completed bodies, then fetch any missing metadata below.
    page.on('requestfinished', request => {
      if (!finished(request) || request.method() !== 'GET') return;
      pending.push(request.response().then(response => captureDailyResponse(replay, response, probe))
        .catch(error => errors.push(String(error))));
    });
    page.on('requestfailed', request => {
      if (finished(request) && !cancelledMetadataProbe(request, metadata)) errors.push(`${request.failure()?.errorText}: ${request.url()}`);
    });
    const { x, y, z } = config.camera;
    await page.goto(`${origin}/?m=dy&se=${daily.seed}&ds=1&x=${x}&y=${y}&z=${z}&lng=en`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(seed => {
      const h = window.__noitamap, gen = window.noitamap?.getGeneration?.(), v = h?.osd?.viewer ?? h?.osd;
      if (!h?.isBakedSeed() || gen?.seed !== seed || !v?.world
        || document.querySelector('#dynamicGenerateButton .spinner-border')
        || document.getElementById('map-loading-strip')?.classList.contains('visible')) return false;
      const baked = v.world._items.filter(item => /daily-(left|middle|right)\./.test(String(item.source?.tilesUrl)));
      return baked.length === 3 && !v.isAnimating?.() && baked.every(item => item.getFullyLoaded());
    }, daily.seed, { timeout: 60000 });
    await finishReads();
    const required = [...metadata, ...dailyOverviewUrls(daily, config.viewport)];
    const missing = required.filter(url => !replay.assets.has(normalized(url)));
    // Fetch real bytes before the timing runs. The response listener above
    // captures them with their cache headers, just like the observed tiles.
    await page.evaluate(async urls => {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, urls.length) }, async () => {
        while (next < urls.length) {
          const url = urls[next++];
          const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw Error(`Fixture overview HTTP ${response.status}: ${url}`);
          await response.arrayBuffer();
        }
      }));
    }, missing);
    await finishReads();
    for (const url of required) verifyDailyAsset(url, replay.response(url).body);
    for (const prefix of ['daily', 'previous-daily']) for (const [index, world] of ['left', 'middle', 'right'].entries()) {
      const url = `https://${prefix}-${world}.acidflow.stream/manifest.json`;
      const before = (prefix === 'daily' ? daily.manifests : daily.previousManifests)[index];
      const captured = JSON.parse(replay.response(url).body.toString());
      const after = await page.evaluate(async url => {
        const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw Error(`Fixture verification HTTP ${r.status}: ${url}`);
        return r.json();
      }, url);
      if (![captured, after].every(m => m.seed === before.seed && m.renderId === before.renderId &&
          m.generatedAt === before.generatedAt && m.generationPack?.sha256 === before.generationPack?.sha256 &&
          m.tileIndex?.sha256 === before.tileIndex?.sha256))
        throw Error('Published bake changed during fixture capture');
      if (prefix === 'daily') {
        replay.response(`https://daily-${world}.acidflow.stream/map.dzi`);
        const generation = JSON.parse(replay.response(`https://daily-${world}.acidflow.stream/generation.json`).body);
        if (generation.seed !== captured.seed || (generation.renderId && generation.renderId !== captured.renderId) ||
            (generation.generatedAt && generation.generatedAt !== captured.generatedAt))
          throw Error('Generation changed during fixture capture');
      }
    }
    await finishReads();
    return replay;
  } finally { await context.close(); }
}

/** Self-contained because Playwright evaluates this callback in the browser. */
export function readyForMapMeasurement({ seed, worlds, requireSky = false }) {
  const h = window.__noitamap, generation = window.noitamap?.getGeneration?.();
  if (h?.getSeedParams().seed !== seed || generation?.seed !== seed) return false;
  const viewer = h.osd.viewer ?? h.osd;
  const terrain = viewer.world._items.find(item => item.source?.__instantViewport);
  // Older comparison builds do not distinguish a restored snapshot from
  // a configured renderer. Report that capability separately in snapshot.
  if ((h.getIndexingState && h.getIndexingState() !== 'ready')
    || terrain?.source.instantStats?.liveRendererReady === false
    || !worlds.every(pw => generation.poisByPW?.[pw + ',0'] && generation.pixelScenesByPW?.[pw + ',0'])
    || document.querySelector('#dynamicGenerateButton .spinner-border')) return false;
  const strip = document.getElementById('map-loading-strip');
  const visible = strip?.classList.contains('visible');
  if (visible && !strip.classList.contains('fade-out')) return false;
  const probe = window.__mapPerformance;
  if (viewer.drawer?.context?.isContextLost?.()) {
    probe.usable = undefined;
    return false;
  }
  const visibleAndReady = item => {
    if (item.getDrawArea && !item.getDrawArea()) return true;
    return item.getFullyLoaded() && (!item.lastDrawn ||
      (item.lastDrawn.length > 0 && item.lastDrawn.every(slot => slot.tile?.loaded)));
  };
  // Transparent Daily tiles and live terrain both depend on the static
  // captures. A finished tile list can still show a dark or missing world.
  const sources = viewer.world._items;
  const sky = sources.find(item => item.source?.__seededSkyDetail && item.opacity === 1);
  if (viewer.staticBackgroundResidency?.cameraComplete?.() === false ||
      sources.some(item => item.source?.__staticBackground && item.opacity && !visibleAndReady(item)) ||
      ((requireSky || sources.some(item => item.source?.__seededSkyOverview)) && (!sky || !visibleAndReady(sky)))) {
    probe.usable = undefined;
    return false;
  }
  // At overview zoom the quest sites use still images. A complete DZI can
  // land several frames before the visible Sun or Dark Sun is decoded.
  const sites = document.querySelectorAll('.noitamap-suns:not([hidden]) [data-effect]:not([hidden])');
  let waiting = false;
  for (const site of sites) {
    if (site.querySelector('canvas:not([hidden])')) continue;
    const image = site.querySelector('img');
    if (!image?.complete || !image.naturalWidth) { waiting = true; continue; }
    if (!image.decode) continue;
    const previews = probe.sunPreviews ??= new WeakMap();
    if (!previews.has(image)) {
      previews.set(image, false);
      void image.decode().then(() => previews.set(image, true), () => {});
    }
    if (!previews.get(image)) waiting = true;
  }
  if (waiting) {
    probe.usable = undefined;
    return false;
  }
  if (probe.usable == null && h.isBakedSeed()) {
    const baked = viewer.world._items.filter(item => item.source?.__bakedDzi ||
      /(?:daily|previous-daily)-(?:left|middle|right)\./.test(String(item.source?.tilesUrl)));
    if (baked.length !== worlds.length || !baked.every(visibleAndReady)) return false;
    // A restored 2D context can be completely blank even with every tile
    // loaded. Sample the composited map once at readiness, outside input
    // timing. A uniform empty frame must never count as a fast Daily.
    const canvas = viewer.drawer.canvas;
    if (!canvas?.width || !canvas.height) return false;
    const sample = document.createElement('canvas');
    sample.width = 64; sample.height = 36;
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
    const pixels = new Uint32Array(ctx.getImageData(0, 0, sample.width, sample.height).data.buffer);
    if (!pixels.some(pixel => pixel !== pixels[0])) return false;
  }
  // Record the first usable frame separately from the end of the fade.
  // The existing comparison still includes that animation.
  probe.usable ??= performance.now();
  return !visible;
}
