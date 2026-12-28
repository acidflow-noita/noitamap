import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { posix, resolve } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { contentSecurityPolicy } from './security-headers.ts';

// Code on the old immutable URLs can still carry the original no-transform
// response for a year. Change its key once, keeping it stable across builds.
const pinnedCode = /((?:src|href)=")(\/(?:vendor|fonts)\/[\w-]+-\d+(?:\.\d+)+\/[\w.-]+\.(?:js|css))(?:\?delivery=2)?"/g;
const codePolicy = 'public, max-age=31536000, immutable';

export function codeCacheKey(): Plugin {
  return {
    name: 'code-cache-key',
    apply: 'build',
    augmentChunkHash() { return codePolicy; },
  };
}

const preloadRoots = /^build\/(?:main|baked-generation|room-art|room-materials|initial-generation|full-art|classic-art|full-scanner|classic-scanner|scene-texture-entry|pixel-scene-tile-source|terrain-shader-prewarm|terrain-backgrounds|terrain-scenes|scene-material-grid|scene-material-edges|world-material-sampler|shared-instant-terrain|terrain-viewport-compositor|gpu-viewport-compositor|liquid-surfaces|terrain-gpu-ready)-[^/]+\.js$/;

/** Vite supplies only the static dependencies of the selected import. Fetch
 * all the compact toolbar groups together once the viewer owns the tab.
 * Load room dependencies together only when a view requests its painter.
 * Optional features, workers and generator forks stay behind their imports. */
export function mapPreloads(file: string, dependencies: string[], { hostType, hostId }: { hostType: string; hostId: string }) {
  if (hostType === "html") {
    // Start the board, translations and controls together without pulling
    // the world generator or optional result exports into the Guessr page.
    if (hostId === "guess/index.html" && /^build\/guessr-[^/]+\.js$/.test(file)) return dependencies;
    return hostId === "index.html" ? dependencies : [];
  }
  return preloadRoots.test(file) ? dependencies : [];
}

// Build inputs / duplicate metadata. Runtime translations use locales and
// telescope's data/translations.csv; sprite metadata uses generated JS chunks.
const BUILD_ONLY_PUBLIC_FILES = [
  "game-translations/common.csv",
  "translations.csv",
  "assets/atlas.json",
];

/** Cloudflare Pages already negotiates gzip/Brotli. Keep the deploy small and
 * cache only the separate bucket containing Vite's fingerprinted outputs. */
export function deliveryPlugin(): Plugin {
  let config: ResolvedConfig;
  let enabled = false;
  // Unversioned DZI sources still need a fresh provisional URL on each
  // deployment. Keep the clock in the revalidated page, outside the JS graph.
  const stamp = String(Date.now());
  return {
    name: "production-delivery",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
      const input = config.build.rollupOptions.input;
      const inputs = typeof input === "string" ? [input] : Array.isArray(input) ? input : Object.values(input || {});
      // Native bakers/tests provide TS entries and keep their existing output.
      enabled = !config.isWorker && !config.build.ssr && !config.build.lib &&
        config.build.assetsDir === "build" &&
        inputs.every(input => input.endsWith('.html')) &&
        inputs.some(input => resolve(config.root, input) === resolve(config.root, "index.html"));
    },
    async transformIndexHtml(html, { bundle, filename }) {
      if (!enabled) return html;
      html = html.replace(pinnedCode, '$1$2?delivery=2"');
      if (bundle && resolve(filename) === resolve(config.root, 'index.html')) {
        // Download the toolbar alongside the viewer. Execution still belongs
        // to map-entry after handoff. Only follow static JS dependencies.
        const entry = Object.values(bundle).find(file => file.type === 'chunk' && file.name === 'map-entry');
        if (entry?.type === 'chunk') {
          const ui = entry.dynamicImports.find(name => /^build\/main-[\w-]+\.js$/.test(name));
          const initial = entry.dynamicImports.find(name => /^build\/initial-generation-[\w-]+\.js$/.test(name));
          let seen = new Set<string>();
          const urls: string[] = [];
          const visit = (name: string) => {
            if (seen.has(name)) return;
            seen.add(name);
            const file = bundle[name];
            if (file?.type !== 'chunk' || !/^build\/[\w-]+\.js$/.test(name)) return;
            urls.push('/' + name);
            file.imports.forEach(visit);
          };
          visit(entry.fileName);
          urls.length = 0; // Vite already preloads the viewer from the HTML.
          if (ui) visit(ui);
          html = html.replace('/* map-ui */[]', JSON.stringify(urls));
          const common = new Set(seen);
          urls.length = 0; // Hint only additional files on live seed links.
          if (initial) {
            visit(initial);
            // Rolldown can emit a facade in front of the shared shader. Only
            // hint isolated modules, never the rest of the full-art tree.
            const shaders = Object.keys(bundle).filter(name => /^build\/terrain-shader-prewarm-[\w-]+\.js$/.test(name));
            if (shaders.every(name => {
              const file = bundle[name];
              return file.type === 'chunk' && file.imports.every(dep => shaders.includes(dep) || seen.has(dep));
            })) shaders.forEach(visit);
          }
          html = html.replace('/* initial-generation */[]', JSON.stringify(urls));
          seen = common;
          urls.length = 0;
          const daily = Object.keys(bundle).find(name => /^build\/baked-generation-[\w-]+\.js$/.test(name));
          if (daily) visit(daily);
          html = html.replace('/* daily-generation */[]', JSON.stringify(urls));
          if (html.includes('/* daily-background */[]')) {
            const tiles = JSON.parse(await readFile(resolve(config.root, 'src/data/tilesources.json'), 'utf8'));
            const dailyWorlds: { url: string; versionHint?: string | null }[] = tiles['dynamic-main-branch'];
            const versions = new Set(dailyWorlds.filter(t => t.versionHint !== null)
              .map(t => new URL('/currentVersion.txt', t.url).href));
            html = html.replace('/* daily-background */[]', JSON.stringify([...versions]));
          }
        }
      }
      if (html.includes('src="/auth-bootstrap.js"')) {
        const script = await readFile(resolve(config.root, 'public/auth-bootstrap.js'), 'utf8');
        // Start mod transfer just after the redirect scrubber. The viewer
        // imports this same module and remains responsible for load errors.
        const coordinator = resolve(filename) === resolve(config.root, 'index.html') && bundle &&
          Object.values(bundle).find(file => file.type === 'chunk' && file.name === 'tab-coordinator');
        const handoff = coordinator
          ? `<script data-cfasync="false">if(new URLSearchParams(location.search).get("src")==="mod")void import("/${coordinator.fileName}").catch(()=>{});</script>`
          : '';
        // The generated CSP hashes this exact bootstrap. Preserve its position.
        html = html.replace(/<script\b[^>]*\bsrc="\/auth-bootstrap\.js"[^>]*>\s*<\/script>/,
          `<script data-cfasync="false">${script}</script>${handoff}`);
      }
      return { html, tags: [{ tag: 'meta', attrs: { name: 'noitamap-build', content: stamp }, injectTo: 'head' }] };
    },
    async writeBundle(options, bundle) {
      if (!enabled || !bundle["index.html"]) return;
      const outDir = resolve(config.root, options.dir || config.build.outDir);
      for (const file of BUILD_ONLY_PUBLIC_FILES) await rm(resolve(outDir, file), { force: true });
      const headersPath = resolve(outDir, "_headers");
      let headers = "";
      try {
        headers = await readFile(headersPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const hasCachePolicy = /^\s*Cache-Control\s*:/im.test(headers);
      // Pages would otherwise return index.html with status 200 for missing modules.
      for (const dir of ['build', 'game-assets']) {
        await mkdir(resolve(outDir, dir), { recursive: true });
        await writeFile(resolve(outDir, dir, '404.html'), '<!doctype html><title>404</title>404\n');
      }
      if (/^\s*Content-Security-Policy(?:-Report-Only)?\s*:/im.test(headers))
        throw Error('Review the existing CSP before combining it with the generated security policy.');
      const documents = Object.values(bundle).filter(file => file.type === 'asset' && file.fileName.endsWith('.html'))
        .map(file => 'source' in file ? typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source) : '');
      // Public copies are not Rollup assets. The OAuth callback must keep its
      // synchronous scrub/postMessage script under the same origin-wide policy.
      try { documents.push(await readFile(resolve(outDir, 'guess/twitch-callback.html'), 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      headers += `\n/*\n  Cache-Control: no-transform\n  Content-Security-Policy: ${contentSecurityPolicy(documents)}\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n/auth-bootstrap.js\n  Cache-Control: no-cache\n`;
      if (!hasCachePolicy) {
        // Vite fingerprints the entire build directory. The nested 404 above
        // makes missing files real 404s; Pages sets no-store on those responses.
        headers += '/\n  Cache-Control: no-cache\n/build/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable, no-transform\n';
        headers += '/build/404\n  ! Cache-Control\n  Cache-Control: no-store\n';
        headers += '/game-assets/assets-*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable, no-transform\n';
        // Firefox revalidates ordinary assets on F5. The viewer, stylesheets
        // and their font files live under versioned package directories.
        const pinnedFiles = new Set(documents.flatMap(html =>
          Array.from(html.matchAll(pinnedCode), match => match[2])));
        for (const directory of new Set([...pinnedFiles].map(posix.dirname)))
          headers += `${directory}/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable, no-transform\n`;
        // Pages interprets no-transform as an instruction to send the full
        // uncompressed body. Keep it on HTML, images and binary archives.
        // Detach it only for code and metadata, preserving immutable reloads.
        for (const path of ['/build/*.js', '/build/*.css', '/build/*.json', '/build/*.wasm',
          '/game-assets/assets-*.json', ...pinnedFiles])
          headers += `${path}\n  ! Cache-Control\n  Cache-Control: ${codePolicy}\n`;
      }
      await writeFile(headersPath, headers.trimStart());
    },
  };
}
