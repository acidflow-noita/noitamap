#!/usr/bin/env node
import { chromium, firefox } from 'playwright';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve, join, extname, dirname, sep } from 'node:path';
import { compareRuns, markdownSummary } from './compare.mjs';
import { inspectDaily, publicResponseHeaders, dailyPreflightSummary, performanceExitCode } from './daily-preflight.mjs';
import { captureDailyFixture, fixturePath, installDailyTransport, readyForMapMeasurement } from './daily-fixture.mjs';
import { selectTrials } from './trials.mjs';
import { backgroundFixture } from './background-fixture.mjs';
import { cpus, availableParallelism } from 'node:os';

const options = Object.fromEntries(process.argv.slice(2).map(arg => { const [key, ...value] = arg.replace(/^--/, '').split('='); return [key, value.join('=')]; }));
const config = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
const versionsFile = resolve(options.versions || 'performance-versions.json');
const variants = JSON.parse(await readFile(versionsFile, 'utf8')).map(variant => ({
  ...variant, root: resolve(dirname(versionsFile), variant.root),
}));
const kind = options.browser || 'chromium', out = resolve(options.out || `performance-results/${kind}`);
const presentation = options.terrain || 'gpu';
if (!['gpu', 'worker'].includes(presentation)) throw Error('terrain must be gpu or worker');
const expectedBackend = presentation === 'gpu' ? 'main-gpu' : 'worker';
const graphicsMode = options.graphics || 'swiftshader';
if (Object.hasOwn(options, 'background-fixture') && !options['background-fixture'])
  throw Error('Pass --background-fixture=<path> to run with a local WebP.');
const localTile = options['background-fixture'] ? await readFile(resolve(options['background-fixture'])) : undefined;
if (localTile && options.baked !== 'false') throw Error('A synthetic underlay cannot validate a published Daily. Pass --baked=false.');
const useHints = options['fixture-version-hints'] === 'true';
const localResponse = localTile && await backgroundFixture(localTile, useHints);
const profiles = { desktop: config.viewport, phone: { width: 390, height: 832 }, tablet: { width: 1024, height: 768 } };
const profile = options.profile || 'desktop';
if (!Object.hasOwn(profiles, profile)) throw Error('Choose a desktop, tablet or phone viewport');
config.viewport = profiles[profile];
config.profile = profile;
config.releaseNotesRead = options['release-notes-read'] === 'true';
config.modLaunch = options['mod-launch'] === 'true';
config.syntheticBackground = Boolean(localTile);
if (localTile) config.fixtureVersionHints = useHints;
if (!['swiftshader', 'mesa', 'vulkan', 'd3d11'].includes(graphicsMode)) throw Error('graphics must be swiftshader, mesa, vulkan or d3d11');
if (!['chromium', 'firefox'].includes(kind) || !variants.some(v => v.label === 'candidate')) throw Error('Invalid browser/version configuration');
config.repeats = Number(options.repeats || config.repeats);
config.handoffs = options.handoffs !== 'false';
if (!Number.isInteger(config.repeats) || config.repeats < 1 || config.repeats > 9) throw Error('repeats must be 1..9');
const trials = selectTrials(config.repeats, options.trial);
const selectedTrial = options.trial === undefined ? null : Number(options.trial);
const startedAt = Date.now();
await mkdir(out, { recursive: true });
let root;
let dailyReplay;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.csv': 'text/csv', '.dzi': 'application/xml' };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname === '/__performance_probe') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Public asset check</title>'); return; }
    if (pathname.startsWith(fixturePath)) {
      if (localResponse) {
        const reply = localResponse('https://' + pathname.slice(fixturePath.length));
        const headers = { ...reply.headers, 'Content-Type': reply.contentType || 'text/plain',
          'Cache-Control': reply.contentType === 'image/webp' ? 'public, max-age=3600' : 'no-store' };
        res.writeHead(reply.status ?? 200, headers); res.end(reply.body); return;
      }
      const value = dailyReplay?.response('https://' + pathname.slice(fixturePath.length));
      if (!value) throw Error('Daily fixture is not ready');
      res.writeHead(value.status, value.headers); res.end(value.body); return;
    }
    const path = resolve(root, '.' + pathname);
    if (path !== root && !path.startsWith(root + sep)) throw Error('Invalid path');
    const file = (await stat(path)).isDirectory() ? join(path, 'index.html') : path;
    res.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream');
    if (pathname.startsWith('/build/') || pathname.startsWith('/game-assets/')) res.setHeader('Cache-Control', 'public,max-age=31536000,immutable');
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end('Not found'); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const browserType = kind === 'chromium' ? chromium : firefox;
const launch = () => browserType.launch({
  // CI already supplies Xvfb. Use full Chromium, matching local validation,
  // rather than Playwright's separate default headless-shell executable.
  headless: options.headless === 'true',
  // Block unhandled external navigations or subresources in the isolated
  // browser. Only loopback traffic is needed by the synthetic fixture.
  ...(localResponse ? { proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' } } : {}),
  ...(kind === 'chromium' ? { channel: 'chromium' } : {}),
  ...(process.env.PERF_BROWSER_EXECUTABLE ? { executablePath: process.env.PERF_BROWSER_EXECUTABLE } : {}),
  ...(process.env.PERF_BROWSER_CHANNEL ? { channel: process.env.PERF_BROWSER_CHANNEL } : {}),
  ...(kind === 'chromium' ? { args: [
    ...(process.platform === 'linux' && options.headless !== 'true' ? ['--ozone-platform=x11'] : []),
    '--use-gl=angle',
    ...(graphicsMode === 'vulkan' ? ['--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist']
      : graphicsMode === 'd3d11' ? ['--use-angle=d3d11']
      : graphicsMode === 'mesa' ? ['--use-angle=gl', '--ignore-gpu-blocklist']
      : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    '--host-resolver-rules=MAP www.googletagmanager.com ~NOTFOUND,MAP static.cloudflareinsights.com ~NOTFOUND',
  ] } : {}),
});
const analytics = url => /https:\/\/(?:www\.googletagmanager\.com|static\.cloudflareinsights\.com)\//.test(url);
const runs = [];
let daily;
let dailyPreflight = { status: 'disabled' };
try {
  // Freeze one actual baked identity for both versions. An unpublished/mixed
  // Daily is a failed precondition, never a "baked" run which generated live.
  if (options.baked !== 'false') {
    let browser;
    try {
      browser = await launch();
      const page = await browser.newPage(); await page.goto(origin + '/__performance_probe');
      const network = new Map(), captures = [];
      page.on('response', response => {
        const capture = (async () => {
          const details = { status: response.status(), headers: publicResponseHeaders(await response.allHeaders()) };
          if (response.status() >= 400) details.bodyExcerpt = (await response.text()).slice(0, 1024);
          network.set(response.url(), details);
        })();
        captures.push(capture.catch(() => {}));
      });
      dailyPreflight = await inspectDaily(url => page.evaluate(async url => {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
      }, url));
      await Promise.all(captures);
      // DevTools can see diagnostic headers which CORS hides from fetch().
      for (const request of dailyPreflight.requests) {
        const captured = network.get(request.url);
        if (captured) Object.assign(request, captured, { headers: { ...request.headers, ...captured.headers } });
      }
      if (dailyPreflight.status === 'ready') {
        root = resolve(variants.find(variant => variant.label === 'candidate').root);
        dailyReplay = await captureDailyFixture(browser, origin, dailyPreflight.daily, config, page);
        daily = dailyPreflight.daily;
        await writeFile(join(out, 'daily.json'), JSON.stringify(daily, null, 2));
        await writeFile(join(out, 'daily-fixture.json'), JSON.stringify(dailyReplay.manifest(), null, 2));
      }
    } catch (error) {
      dailyPreflight = { ...dailyPreflight, status: 'failed', failure: String(error), requests: dailyPreflight.requests ?? [] };
    } finally { await browser?.close(); }
    await writeFile(join(out, 'daily-preflight.json'), JSON.stringify(dailyPreflight, null, 2));
    if (dailyPreflight.status === 'failed') {
      const message = dailyPreflightSummary(dailyPreflight);
      console.error(message);
    }
  }
  for (const trial of trials) {
    // Rotate starting versions: every version sees the first-run position.
    const ordered = variants.map((_, i) => variants[(i + trial) % variants.length]);
    for (const variant of ordered) for (const scenario of daily ? ['direct', 'baked'] : ['direct']) {
      root = resolve(variant.root);
      const result = { variant: variant.label, commit: variant.commit, trial: trial + 1, scenario, presentation, phases: [], logs: [], errors: [], browserDiagnostics: [], requestErrors: [], cancelledRequests: [], valid: false };
      const file = join(out, `${variant.label}-${scenario}-${trial + 1}.json`);
      const journeyStarted = Date.now();
      console.log(`[Performance] ${variant.label}/${scenario}, trial ${trial + 1}/${config.repeats}: starting`);
      const launching = Date.now();
      const browser = await launch();
      result.browserStartupMs = Date.now() - launching;
      const watchdog = setTimeout(() => { result.failure = 'Trial exceeded five minutes'; void browser.close(); }, 300000);
      result.browser = `${kind} ${browser.version()}`;
      const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: profile === 'desktop' ? 1 : 2,
        hasTouch: profile !== 'desktop', serviceWorkers: 'block' });
      // Playwright request routing disables the entire HTTP cache. Reuse the
      // local transport here so cached F5 measures reuse of immutable assets.
      if (dailyReplay || localResponse) await context.addInitScript(installDailyTransport,
        { origin, path: fixturePath, synthetic: !!localResponse });
      // Exercise the visible map in a fresh browser profile. Without this
      // opt-in, programmatic pans may run behind the first-visit dialog.
      if (config.releaseNotesRead) await context.addInitScript(origin => {
        if (location.origin !== origin) return;
        localStorage.setItem('noitamap-map-changelog-history',
          JSON.stringify({ through: '9999-12-31', before: '9999-12-31', day: '' }));
      }, origin);
      context.setDefaultTimeout(15000);
      context.setDefaultNavigationTimeout(45000);
      await context.addInitScript(() => {
        const probe = window.__mapPerformance = { documentId: Math.random().toString(36), logs: [], frames: [], tasks: [], inputs: [], start: 0 };
        performance.setResourceTimingBufferSize(2048);
        const toolbar = new MutationObserver(() => {
          if (!document.getElementById('dynamicSeedInput')) return;
          probe.toolbar = performance.now();
          toolbar.disconnect();
        });
        toolbar.observe(document, { subtree: true, childList: true });
        // Double rAF includes a paint opportunity. This is a latency proxy,
        // not a hardware input-to-scanout timestamp.
        for (const type of ['wheel', 'pointerdown', 'pointermove', 'touchmove']) {
          addEventListener(type, event => {
            const time = event.timeStamp, inputs = probe.inputs;
            requestAnimationFrame(() => requestAnimationFrame(() => inputs.push(performance.now() - time)));
          }, { capture: true, passive: true });
        }
        let previous = performance.now();
        requestAnimationFrame(function tick(t) { probe.frames.push({ start: previous, end: t, ms: t - previous }); previous = t; requestAnimationFrame(tick); });
        if (PerformanceObserver.supportedEntryTypes.includes('longtask')) new PerformanceObserver(list => {
          for (const item of list.getEntries()) probe.tasks.push({ start: item.startTime, duration: item.duration });
        }).observe({ type: 'longtask', buffered: true });
        for (const level of ['log', 'info', 'warn', 'error']) {
          const original = console[level];
          console[level] = function(...args) {
            if (typeof args[0] === 'string' && /DynamicMap|Instant terrain|TileCache/.test(args[0])) probe.logs.push({ time: performance.now(), text: args[0] });
            original.apply(this, args);
          };
        }
      });
      const watch = page => {
        page.on('pageerror', error => {
          const text = String(error), location = text.match(/^XML Parsing Error: not well-formed\nLocation: (https?:\/\/[^\n]+\/map\.dzi)\n/);
          // Firefox BiDi reports its automatic XHR XML probe of these valid
          // JSON DZIs as a pageerror. Preserve the diagnostic separately;
          // only preflight-validated URLs qualify. Broken bakes/assets and
          // actual JavaScript errors still fail the run.
          if (location && daily?.descriptors.some(d => d.url === location[1]
            || origin + fixturePath + new URL(d.url).host + new URL(d.url).pathname === location[1])) result.browserDiagnostics.push(text);
          else result.errors.push(text);
        });
        page.on('console', message => { if (/DynamicMap|Instant terrain|TileCache/.test(message.text())) result.logs.push(message.text()); });
        page.on('requestfailed', request => {
          if (analytics(request.url())) return;
          const error = request.failure()?.errorText || 'unknown';
          // Seed changes and closing a document deliberately abort stale work.
          (/ABORT/i.test(error) ? result.cancelledRequests : result.requestErrors).push(`${error}: ${request.url()}`);
        });
        page.on('response', response => { if (response.status() >= 400 && !analytics(response.url())) result.requestErrors.push(`${response.status()}: ${response.url()}`); });
      };
      let page = await context.newPage(); watch(page);
      const camera = config.camera;
      const engine = variant.label === 'candidate' && options.drawer === 'resident' ? '&map-engine=resident' : '';
      const url = (seed, pos = camera) => `${origin}/?m=dy&se=${seed}&x=${pos.x}&y=${pos.y}&z=${pos.z}&lng=en&terrain-presentation=${presentation}${engine}`;
      // Match noitamap-mod/noitamap/init.lua construct_url() for the dynamic
      // host. The bit fields are fixture saves and contain no player data.
      const modURL = (seed, pos, u = 'AQAAAAA', p = '1.AAAAAAAAAAAAAA', sun = 0) => {
        const target = new URL(origin);
        target.search = new URLSearchParams({ x: String(pos.x), y: String(pos.y), z: '930',
          m: 'dynamic-main-branch', src: 'mod', se: String(seed), u, p, sun: String(sun) }).toString();
        if (engine) target.searchParams.set('map-engine', 'resident');
        if (presentation !== 'gpu') target.searchParams.set('terrain-presentation', presentation);
        return target;
      };
      const begin = () => page.evaluate(() => {
        const p = window.__mapPerformance; p.start = performance.now(); p.logs = []; p.frames = []; p.tasks = []; p.inputs = []; p.usable = undefined;
      });
      const ready = async seed => page.waitForFunction(readyForMapMeasurement,
        { seed, worlds: [-1, 0, 1], requireSky: variant.label === 'candidate' },
        { timeout: 120000, polling: 'raf' });
      const snapshot = () => page.evaluate(() => {
        const p = window.__mapPerformance, h = window.__noitamap, viewer = h.osd.viewer ?? h.osd;
        const sources = viewer.world._items.map(i => i.source);
        const terrain = sources.filter(s => s.__instantViewport).map(s => JSON.parse(JSON.stringify(s.instantStats)));
        const generation = window.noitamap.getGeneration();
        const firstPaint = p.logs.find(entry => entry.text.startsWith('[DynamicMap] First paint'));
        const percentile = values => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1] : null;
        return {
          usableMs: p.usable == null ? null : p.usable - p.start,
          toolbarToUsableMs: p.usable != null && p.toolbar >= p.start ? p.usable - p.toolbar : null,
          selectedWorlds: generation.parallelWorlds,
          drawer: viewer.drawer?.setMarkers ? 'resident' : 'standard',
          searchState: h.getIndexingState?.() ?? 'unavailable',
          firstPaintMs: firstPaint ? firstPaint.time - p.start : null,
          searchBuildMs: performance.getEntriesByName('noitamap.search.ready')
            .filter(entry => entry.startTime >= p.start).at(-1)?.detail?.buildMs ?? null,
          rendererReady: terrain[0]?.liveRendererReady ?? null,
          inputToSecondFrameP95Ms: percentile(p.inputs), inputSamples: p.inputs.length,
          p95FrameGapMs: percentile(p.frames.map(f => f.ms)),
          persistenceMs: performance.getEntriesByName('noitamap.generation.persistence')
            .filter(entry => entry.startTime >= p.start).at(-1)?.duration ?? null,
          documentId: p.documentId, durationMs: performance.now() - p.start, seed: generation.seed, baked: h.isBakedSeed(), terrain,
          // A stable semantic state check, independent of console wording.
          poiCount: Object.values(generation.poisByPW).reduce((n, list) => n + list.length, 0),
          bakedSources: sources.filter(s => /(?:daily|previous-daily)-(?:left|middle|right)\./.test(String(s.tilesUrl ?? ''))).map(s => s.tilesUrl),
          maxFrameGapMs: Math.max(0, ...p.frames.map(f => f.end - Math.max(f.start, p.start))),
          maxLongTaskMs: PerformanceObserver.supportedEntryTypes.includes('longtask')
            ? Math.max(0, ...p.tasks.map(t => t.start + t.duration - Math.max(t.start, p.start))) : null,
          logs: p.logs, url: location.href, camera: { center: viewer.viewport.getCenter(true), zoom: viewer.viewport.getZoom(true) } };
      });
      const record = async (label, seed, baked = false, started = undefined) => {
        await ready(seed); const state = await snapshot();
        if (started !== undefined) state.durationMs = Date.now() - started;
        if (state.poiCount < 1000) throw Error('Incomplete POI data');
        if (engine && state.drawer !== 'resident') throw Error('Requested drawer was not installed');
        if (baked) {
          if (!state.baked || state.terrain.length || state.bakedSources.length !== 3) throw Error('Expected three baked worlds and no live terrain');
        } else if (state.baked || state.terrain[0]?.backend !== expectedBackend) throw Error('Unexpected renderer/fallback');
        // Distinguish slow boot/network work from generation/presentation.
        const startup = await page.evaluate(() => ({
          assets: performance.getEntriesByType('resource').reduce((acc, entry) => {
            const url = new URL(entry.name);
            if (url.origin !== location.origin || !/^\/(build|game-assets)\//.test(url.pathname)) return acc;
            if (!entry.transferSize && entry.decodedBodySize > 0) acc.cached++;
            if (entry.transferSize > 0) acc.transferred++;
            acc.transferBytes += entry.transferSize;
            return acc;
          }, { cached: 0, transferred: 0, transferBytes: 0 }),
          measures: performance.getEntriesByType('measure').filter(entry => entry.name.startsWith('noitamap.'))
            .slice(-40).map(entry => [entry.name, entry.startTime, entry.duration]),
          navigation: performance.getEntriesByType('navigation').map(entry => ({
            responseEnd: entry.responseEnd, domContentLoadedEventEnd: entry.domContentLoadedEventEnd,
            loadEventEnd: entry.loadEventEnd })),
          slowResources: performance.getEntriesByType('resource').filter(entry => entry.duration >= 100)
            .sort((a, b) => b.duration - a.duration).slice(0, 15)
            .map(entry => ({ url: entry.name, start: entry.startTime, duration: entry.duration, responseEnd: entry.responseEnd })),
        }));
        result.phases.push({ label, ...state, startup });
        await writeFile(file, JSON.stringify(result, null, 2));
        console.log(JSON.stringify({ browser: kind, variant: variant.label, scenario, trial: trial + 1, phase: label, ms: Math.round(state.durationMs) }));
        return state;
      };
      const changeSeed = async (label, seed) => { await begin(); await page.evaluate(seed => window.__noitamap.setSeedParams(seed), seed); return record(label, seed); };
      const handoff = async (label, seed, x, u, p, positionOnly = false, sun = 0) => {
        const original = await snapshot(); await begin();
        const started = Date.now(), duplicate = await context.newPage();
        watch(duplicate);
        const closedDuringRead = async error => {
          if (duplicate.isClosed()) return 'closed';
          if (!/closed|no such frame|Browsing Context.*not found/i.test(String(error))) throw error;
          // Firefox BiDi can report the removed frame before its close event.
          await duplicate.waitForEvent('close', { timeout: 1000 }).catch(() => {
            if (!duplicate.isClosed()) throw error;
          });
          return 'closed';
        };
        const target = config.modLaunch ? modURL(seed, { ...config.modCamera, x }, u, p, sun) : new URL(url(seed));
        if (!config.modLaunch) {
          // Legacy CI references use the original shorthand links.
          for (const [key, value] of Object.entries({ ...config.modCamera, x, u, p, src: 'mod' }))
            target.searchParams.set(key, String(value));
        }
        await duplicate.goto(target.href, { waitUntil: 'domcontentloaded' }).catch(closedDuringRead);
        // Playwright's independently-created tabs are not always script-
        // closable. Close the acknowledged placeholder before timing terrain,
        // otherwise the destination is backgrounded and its rAF is throttled.
        let usedNewTab = false;
        if (!duplicate.isClosed()) {
          const response = await duplicate.waitForFunction(() => document.getElementById('nm-close-btn') ? 'accepted' : window.__noitamap ? 'fallback' : false,
            undefined, { timeout: 15000 }).then(handle => handle.jsonValue()).catch(closedDuringRead);
          if (response !== 'closed' && !duplicate.isClosed()) {
            usedNewTab = response === 'fallback';
            if (usedNewTab) {
              if (variant.label === 'candidate') throw Error('A ready map existed but mod launch started another document');
              // Legacy revisions can miss discovery and open the new tab.
              // Measure the resulting usable map, and record that path.
              await page.close(); page = duplicate;
            } else await duplicate.close();
          }
        }
        await page.bringToFront();
        await page.waitForFunction(({ seed, x, u, p, sun }) => {
          const params = new URLSearchParams(location.search), h = window.__noitamap;
          return h?.getSeedParams().seed === seed && params.get('u') === u && params.get('p') === p
            && (sun == null || params.get('sun') === String(sun)) && Math.abs(h.osd.viewport.getCenter(true).x - x) < 1;
        }, { seed, x, u, p, sun: config.modLaunch ? sun : null }, { timeout: 120000 });
        const state = await record(label, seed, false, started);
        result.phases.at(-1).handoff = usedNewTab ? 'new-tab' : 'existing-tab';
        if (variant.label === 'candidate' && (state.documentId !== original.documentId || (positionOnly
          && state.logs.some(l => l.text.startsWith('[DynamicMap] Generating') || l.text.startsWith('[DynamicMap] Rendering')))))
          throw Error('Mod launch lost the warm document or a position-only update rebuilt terrain');
      };
      try {
        const coldMod = config.modLaunch && scenario === 'direct';
        const startURL = coldMod ? modURL(config.seed, config.modCamera).href
          : url(scenario === 'baked' ? daily.seed : config.seed);
        await page.goto(startURL, { waitUntil: 'domcontentloaded' });
        if (scenario === 'baked') {
          await record('baked-start', daily.seed, true);
          await changeSeed('first-dynamic', config.seed);
        } else {
          const cold = await record(coldMod ? 'mod-browser-cold' : 'cold-start', config.seed);
          if (coldMod) {
            if (new URL(cold.url).searchParams.has('src')) throw Error('Mod discovery did not complete');
            if (Math.hypot(cold.camera.center.x - config.modCamera.x, cold.camera.center.y - config.modCamera.y) > 1 ||
                Math.abs(cold.camera.zoom / (2 ** (-config.modCamera.z / 100)) - 1) > .01) throw Error('Incorrect initial mod camera');
            await page.close();
            page = await context.newPage(); watch(page);
            const other = { x: profile === 'phone' ? -123 : -29878, y: 6625, z: 930 };
            await page.goto(modURL(config.seed, other).href, { waitUntil: 'domcontentloaded' });
            const reopened = await record('mod-browser-reopened', config.seed);
            if (reopened.logs.some(l => l.text.startsWith('[DynamicMap] Generating seed ')) ||
                Math.hypot(reopened.camera.center.x - other.x, reopened.camera.center.y - other.y) > 1 ||
                Math.abs(reopened.camera.zoom / (2 ** (-other.z / 100)) - 1) > .01)
              throw Error('Closed-tab mod launch failed to restore the requested camera');
          }
          await changeSeed('warm-new-seed', config.nextSeed);
          await changeSeed('cached-return', config.seed);
          // The Firefox automation reload command can issue a new navigation
          // and drop the history entry. Use a page reload in both browsers.
          await Promise.all([page.waitForEvent('domcontentloaded'), page.evaluate(() => location.reload())]);
          const navigation = await page.evaluate(() => performance.getEntriesByType('navigation')[0]?.type);
          if (navigation && navigation !== 'reload') throw Error('Expected browser reload, saw ' + navigation);
          const reload = await record('cached-reload', config.seed);
          if (reload.logs.some(l => l.text.startsWith('[DynamicMap] Generating seed '))) throw Error('Cached reload regenerated the primary map');
          // A real URL navigation, independent of in-page seed changes.
          const revisit = new URL(url(config.seed, { ...camera, x: camera.x + 1 }));
          if (coldMod) for (const key of ['u', 'p', 'sun'])
            revisit.searchParams.set(key, new URL(startURL).searchParams.get(key));
          await page.goto(revisit.href, { waitUntil: 'domcontentloaded' });
          const navigated = await record('cached-url-navigation', config.seed);
          if (navigated.logs.some(l => l.text.startsWith('[DynamicMap] Generating seed '))) throw Error('Cached URL navigation regenerated the primary map');
          if (config.handoffs) {
            const modSeed = config.nextSeed + 1;
            await handoff('mod-new-seed', modSeed, config.modCamera.x + 2, 'AQAAAAA', '1.AAAAAAAAAAAAAA');
            await handoff('mod-position-only', modSeed, config.modCamera.x + 3, 'AQAAAAA', '1.AAAAAAAAAAAAAA', true);
            await handoff('mod-unlocks', modSeed, config.modCamera.x + 4, 'AgAAAAA', '1.AAAAAAAAAAAAAA');
            await handoff('mod-pillars', modSeed, config.modCamera.x + 5, 'AgAAAAA', '1.AgAAAAAAAAAAAA');
            if (coldMod) await handoff('mod-suns', modSeed, config.modCamera.x + 6, 'AgAAAAA', '1.AgAAAAAAAAAAAA', false, 3);
          }
        }
        if (config.modLaunch) {
          const before = await snapshot();
          await begin();
          const west = profile === 'phone' ? -123 : -41900;
          await page.evaluate(x => {
            const h = window.__noitamap, v = (h.osd.viewer ?? h.osd).viewport;
            v.panTo({ x, y: 8567 }, true);
            v.zoomTo(2 ** (-1357 / 100), undefined, true);
          }, west);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const jumped = await record('unseen-camera', before.seed);
          if (Math.hypot(jumped.camera.center.x - west, jumped.camera.center.y - 8567) > 1 ||
              Math.abs(jumped.camera.zoom / (2 ** (-1357 / 100)) - 1) > .01 || jumped.poiCount !== before.poiCount ||
              jumped.logs.some(l => /^\[DynamicMap\] (?:Generating|Rendering) seed/.test(l.text))) {
            throw Error('Camera jump rebuilt the world or missed its target');
          }
        }
        await page.evaluate(camera => {
          const h = window.__noitamap, v = h.osd.viewer ?? h.osd;
          v.viewport.panTo({ x: camera.x, y: camera.y }, true);
          v.viewport.zoomTo(2 ** (-camera.z / 100), undefined, true);
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }, config.navigationCamera);
        await begin();
        console.log(`${variant.label}/${scenario}: navigation check`);
        // Input-driven navigation after readiness; frame gaps expose stalls.
        const box = await page.evaluate(() => { const b = window.__noitamap.osdElement.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; });
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y); await page.mouse.down();
        for (let step = 1; step <= 4; step++) await page.mouse.move(x + step * 20, y, { steps: 1 });
        await page.mouse.up();
        for (const delta of [-120, 120]) {
          await page.mouse.wheel(0, delta);
          await page.waitForFunction(() => {
            const h = window.__noitamap, v = (h.osd.viewer ?? h.osd).viewport;
            return Math.abs(v.getZoom(true) / v.getZoom() - 1) < 0.0001
              && v.getCenter(true).distanceTo(v.getCenter()) < 0.1;
          }, undefined, { polling: 'raf', timeout: 15000 });
        }
        console.log(`${variant.label}/${scenario}: waiting for navigation frames`);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const navigation = await snapshot(); result.navigation = navigation;
        result.phases.push({ label: 'navigation-frame-gap', ...navigation, durationMs: navigation.maxFrameGapMs });
        console.log(`${variant.label}/${scenario}: navigation complete; screenshot and graphics probe`);
        if (variant.label === 'candidate' && trial === 0)
          await page.screenshot({ path: join(out, `${variant.label}-${scenario}-${trial + 1}.png`), timeout: 15000 });
        result.backend = navigation.terrain[0]?.backend;
        // Probe after retiring the workload document: an extra context must
        // not compete with its terrain textures or warm the cold measurement.
        await page.close();
        const probe = await context.newPage();
        result.graphics = await probe.evaluate(() => {
          const gl = document.createElement('canvas').getContext('webgl2'); if (!gl) return { webgl2: false };
          const debug = gl.getExtension('WEBGL_debug_renderer_info'), pixel = new Uint8Array(4);
          gl.clearColor(1, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return { webgl2: true, renderer: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), pixel: [...pixel], error: gl.getError() };
        });
        if (!result.graphics.webgl2 || result.graphics.error || result.graphics.pixel.join() !== '255,0,255,255') throw Error('Graphics probe failed');
        const driver = {
          vulkan: /^(?!.*(?:SwiftShader|llvmpipe|softpipe)).*Vulkan/i,
          d3d11: /^(?!.*(?:SwiftShader|Microsoft Basic|WARP)).*(?:Direct3D11|D3D11)/i,
          mesa: /llvmpipe|softpipe/i,
          swiftshader: /SwiftShader/i,
        }[graphicsMode];
        if (kind === 'chromium' && !driver.test(result.graphics.renderer))
          throw Error(`Unexpected graphics driver for ${graphicsMode}: ${result.graphics.renderer}`);
        if (result.errors.length || result.requestErrors.length) throw Error('Browser or required asset errors; see report');
        if (result.logs.some(l => /Pipeline failed|Using approximate terrain|worker timed out|backend.*failed/i.test(l))) throw Error('Terrain failed or fell back');
        result.valid = true;
      } catch (error) {
        result.failure = String(error); result.stack = error.stack; console.error(`${variant.label}/${scenario}: ${result.failure}`);
        await page.screenshot({ path: join(out, `${variant.label}-${scenario}-${trial + 1}-failed.png`), timeout: 10000 }).catch(() => {});
      }
      finally {
        clearTimeout(watchdog); await browser.close();
        result.journeyMs = Date.now() - journeyStarted;
        runs.push(result); await writeFile(file, JSON.stringify(result, null, 2));
        console.log(`[Performance] ${variant.label}/${scenario}, trial ${trial + 1}: ${Math.round(result.journeyMs / 1000)}s total, valid=${result.valid}`);
      }
    }
  }
  const comparison = compareRuns(runs, { ...config, repeats: trials.length });
  await writeFile(join(out, 'results.json'), JSON.stringify({ browser: kind, trial: selectedTrial, config, variants, daily,
    dailyPreflight, comparison, runs, graphicsMode, elapsedMs: Date.now() - startedAt,
    machine: { cpu: cpus()[0]?.model, cores: availableParallelism(), platform: process.platform } }, null, 2));
  // Only the aggregate job publishes to the workflow page. Worker tables
  // remain in their artifacts so six partial reports cannot bury the verdict.
  const scope = [
    localTile && 'Synthetic background tiles and local assets. Network and static terrain accuracy are excluded.',
    localTile && (useHints ? 'Regular background version hints enabled.' : 'Generated background fallback.'),
    config.releaseNotesRead && 'Release notes already read.',
    config.modLaunch && 'Browser URL replay only. No in-game keypress or OS launcher time is included.',
    profile !== 'desktop' && 'Touch viewport emulation on a desktop host.',
  ].filter(Boolean);
  const summary = (scope.length ? scope.join(' ') + '\n\n' : '') + dailyPreflightSummary(dailyPreflight) + markdownSummary(comparison, runs);
  await writeFile(join(out, 'summary.txt'), summary);
  console.log(selectedTrial === null ? summary
    : `[Performance] ${kind} trial ${selectedTrial}/${config.repeats}: ${runs.filter(run => run.valid).length}/${runs.length} journeys valid; see the overall deploy verdict.`);
  for (const row of selectedTrial === null ? comparison.timingRegressions : []) for (const r of row.regressions)
    console.log(`::warning title=Map performance::${row.scenario}/${row.phase} vs ${r.baseline}: +${Math.round(r.deltaMs)}ms, ${(r.relative * 100).toFixed(1)}%`);
  process.exitCode = performanceExitCode(comparison, { ...config, enforceTiming: selectedTrial === null && config.enforceTiming }, dailyPreflight);
} finally { await new Promise(done => server.close(done)); }
