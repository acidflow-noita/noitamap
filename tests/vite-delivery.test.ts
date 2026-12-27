import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "vite";
import { deliveryPlugin, mapPreloads } from "../build_scripts/vite-delivery";
import { createHash } from 'node:crypto';
import { contentSecurityPolicy } from '../build_scripts/security-headers';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(headers = "") {
  const root = await mkdtemp(join(tmpdir(), "noitamap-delivery-"));
  roots.push(root);
  const files: Record<string, string> = {
    "index.html": '<script type="module" src="/main.js"></script>',
    "main.js": 'console.log("fixture");',
    "public/game-translations/common.csv": "build input",
    "public/translations.csv": "unused duplicate",
    "public/assets/atlas.json": "{}",
    "public/data/translations.csv": "runtime translations",
    "public/assets/full_materials.json": "[]",
    "public/assets/spritesheet.png": "runtime sprites",
  };
  if (headers) files["public/_headers"] = headers;
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), contents);
  }
  return root;
}

async function compile(root: string, input = "index.html") {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [deliveryPlugin()],
    build: {
      assetsDir: "build",
      rollupOptions: { input: join(root, input) },
    },
  });
}

it("starts all static toolbar imports together after handoff and leaves optional imports alone", () => {
  const host = { hostType: "js", hostId: "build/map-entry-abcdef12.js" };
  const roots = ["main", "vendor", "i18n", "bootstrap-ui", "initial-generation", "map-data-ui", "dynamic-map"]
    .map(name => `build/${name}-Ab-c_561.js`);
  const css = "build/main-A123456789.css";
  const deps = [...roots, css, "build/vendor-png-a1234567.js", "build/marker-ui-12345678.js",
    "build/overlays-12345678.js", "build/map-navigation-12345678.js"];
  expect(mapPreloads(roots[0], deps, host)).toEqual(deps);
  expect(mapPreloads("build/telescope-lib-abc12345.js", deps, host)).toEqual([]);
  expect(mapPreloads("build/initial-generation-abc12345.js", deps, host)).toEqual(deps);
  expect(mapPreloads("build/terrain-scenes-abc12345.js", deps, host)).toEqual(deps);
  expect(mapPreloads("build/room-art-abc12345.js", deps, host)).toEqual(deps);
  expect(mapPreloads("build/room-materials-abc12345.js", deps, host)).toEqual(deps);
  expect(mapPreloads("build/other-abc12345.js", deps, host)).toEqual([]);
  expect(mapPreloads(host.hostId, deps, { hostType: "html", hostId: "index.html" })).toEqual(deps);
  expect(mapPreloads(host.hostId, deps, { hostType: "html", hostId: "guess/index.html" })).toEqual([]);
  expect(mapPreloads("build/guessr-abc12345.js", deps, { hostType: "html", hostId: "guess/index.html" })).toEqual(deps);
});

describe("production delivery output", () => {
  it('hashes the callback and embeds auth cleanup before other executable scripts', async () => {
    const root = await fixture();
    const bootstrap = 'window.bootstrapRan = true;', callback = 'window.callbackRan = true;';
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><script data-cfasync="false" src="/auth-bootstrap.js"></script></head><body><script type="module" src="/main.js"></script></body></html>');
    await writeFile(join(root, 'public/auth-bootstrap.js'), bootstrap);
    await mkdir(join(root, 'public/guess'));
    await writeFile(join(root, 'public/guess/twitch-callback.html'), `<script data-cfasync="false">${callback}</script>`);
    await compile(root);
    const html = await readFile(join(root, 'dist/index.html'), 'utf8'), headers = await readFile(join(root, 'dist/_headers'), 'utf8');
    expect(html).toContain('<script data-cfasync="false">' + bootstrap + '</script>');
    expect(html).not.toContain('src="/auth-bootstrap.js');
    expect(headers).toContain("'sha256-" + createHash('sha256').update(bootstrap).digest('base64') + "'");
    expect(html.indexOf(bootstrap)).toBeLessThan(html.indexOf('type="module"'));
    expect(headers).toContain("'sha256-" + createHash('sha256').update(callback).digest('base64') + "'");
    expect(headers).toContain("script-src-attr 'none'"); expect(headers).not.toContain("'unsafe-eval'");
    expect(headers).not.toContain('static.cloudflareinsights.com');
    expect(headers).toContain('https://www.googletagmanager.com');
  });
  it('fails a build-time policy check when a new untrusted executable CDN is introduced', () => {
    expect(() => contentSecurityPolicy(['<script src="https://cdn.example/unpinned.js"></script>'])).toThrow('Untrusted external script');
  });
  it('hashes inline scripts using the browser’s normalized HTML line endings', () => {
    const policy = contentSecurityPolicy(['<script>\r\nwindow.ready = true;\r\n</script>']);
    expect(policy).toContain(createHash('sha256').update('\nwindow.ready = true;\n').digest('base64'));
  });
  it('retains delivery policy when the independent game page is added', async () => {
    const root = await fixture();
    await mkdir(join(root, 'guess'));
    await writeFile(join(root, 'guess/index.html'), '<title>Game</title><script type="module" src="/main.js"></script>');
    await build({ root, configFile: false, logLevel: 'silent', plugins: [deliveryPlugin()],
      build: { assetsDir: 'build', rollupOptions: { input: { main: join(root, 'index.html'), game: join(root, 'guess/index.html') } } } });
    expect(await readFile(join(root, 'dist/guess/index.html'), 'utf8')).toContain('<title>Game</title>');
    expect(await readFile(join(root, 'dist/_headers'), 'utf8')).toContain('max-age=31536000, immutable');
    await expect(readFile(join(root, 'dist/game-translations/common.csv'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it("caches fingerprinted build files for a year and gives Pages a real missing-asset response", async () => {
    const existingHeaders = "/*\n  X-Content-Type-Options: nosniff\n";
    const root = await fixture(existingHeaders);
    await compile(root);
    const headers = await readFile(join(root, "dist/_headers"), "utf8");
    expect(headers).toContain(existingHeaders);
    const html = await readFile(join(root, "dist/index.html"), "utf8");
    const script = html.match(/src="(\/build\/[^"]+\.js)"/)![1];
    expect(html).toMatch(/<meta name="noitamap-build" content="\d+">/);
    expect(script).toMatch(/^\/build\/[^/]+-[\w-]{8}\.js$/);
    expect(headers).toContain("/build/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable");
    expect(headers).toContain("/game-assets/assets-*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable");
    expect(await readFile(join(root, "dist/game-assets/404.html"), "utf8")).toContain("<title>404</title>");
    expect(headers).toContain("/build/404\n  ! Cache-Control\n  Cache-Control: no-store");
    expect(headers).toContain("/*\n  Cache-Control: no-transform\n");
    expect(headers).toContain("/build/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable, no-transform\n");
    for (const path of ['/build/*.css', '/build/*.js', '/build/*.json', '/build/*.wasm', '/game-assets/assets-*.json']) {
      const rule = path + '\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n';
      expect(headers.indexOf(rule)).toBeGreaterThan(headers.indexOf('/game-assets/assets-*\n'));
    }
    expect(await readFile(join(root, "dist/build/404.html"), "utf8")).toContain("<title>404</title>");
    expect(headers).not.toContain("/assets/*");
    for (const file of ["game-translations/common.csv", "translations.csv", "assets/atlas.json"]) {
      await expect(readFile(join(root, "dist", file))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(root, "public", file), "utf8")).toBeTruthy();
    }
    for (const file of ["data/translations.csv", "assets/full_materials.json", "assets/spritesheet.png"])
      expect(await readFile(join(root, "dist", file), "utf8")).toBe(await readFile(join(root, "public", file), "utf8"));
  });

  it("preserves an existing cache policy without conflicting directives", async () => {
    const policy = "/*\n  Cache-Control: no-cache\n";
    const root = await fixture(policy);
    await compile(root);
    const headers = await readFile(join(root, "dist/_headers"), "utf8");
    expect(headers).toContain(policy);
    expect(headers).not.toContain('max-age=31536000');
    expect(headers).toContain('Content-Security-Policy:');
  });

  it("keeps versioned viewer scripts and styles usable on a normal reload without revalidation", async () => {
    const root = await fixture();
    const script = '/vendor/openseadragon-6.1.1/openseadragon.min.js';
    const style = '/fonts/inter-4.1/inter.css';
    const icons = '/vendor/bootstrap-icons-1.13.1/bootstrap-icons.min.css';
    for (const asset of [script, style, icons]) {
      const file = join(root, 'public', asset);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, '');
    }
    await writeFile(join(root, 'index.html'), `<head><script defer src="${script}"></script>
      <link rel="stylesheet" href="${style}"><link rel="stylesheet" href="${icons}"></head>
      <body><script type="module" src="/main.js"></script></body>`);
    await compile(root);
    const headers = await readFile(join(root, 'dist/_headers'), 'utf8');
    const html = await readFile(join(root, 'dist/index.html'), 'utf8');
    for (const asset of [script, style, icons]) {
      expect(html).toContain(`"${asset}?delivery=2"`);
      expect(headers).toContain(dirname(asset) + '/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable');
      expect(headers).toContain(asset + '\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n');
    }
    expect(headers).not.toContain('/vendor/*');
  });

  it("leaves native bake and custom JavaScript entry builds alone", async () => {
    const root = await fixture();
    await compile(root, "main.js");
    await expect(readFile(join(root, "dist/_headers"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "dist/game-translations/common.csv"), "utf8")).toBe("build input");
    expect(await readFile(join(root, "dist/assets/atlas.json"), "utf8")).toBe("{}");
  });
});
