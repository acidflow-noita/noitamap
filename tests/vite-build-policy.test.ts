import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { build, createLogger } from "vite";
import { browserTelescopeSource } from "../build_scripts/vite-telescope-browser";
import { correctSurfaceResolver } from "../build_scripts/vite-terrain-shaders";
import { partitionAtlas } from "../build_scripts/vite-atlas-chunks";
import { createRequire } from "node:module";
import { encode } from "fast-png";
import { resolveLocalPro } from '../build_scripts/local-pro';

const root = resolve(import.meta.dirname, "..");

afterEach(() => vi.unstubAllEnvs());

describe("browser build boundaries", () => {
  it("preserves the audited transforms with Windows paths and submodule line endings", async () => {
    const dir = resolve(root, "lib/noita-telescope-vm/js");
    const id = resolve(dir, "gl/terrain_renderer.js").replace(/\\/g, "/");
    const source = (await readFile(id, "utf8")).replace(/\r\n/g, "\n");
    const lf = await browserTelescopeSource(source, id);
    const crlf = await browserTelescopeSource(source.replace(/\n/g, "\r\n"), id.replace(/\//g, "\\"));
    expect(crlf.code).toBe(lf.code);
    const rules = (await readFile(resolve(dir, "engine_resolve/topo0_resolve.js"), "utf8")).replace(/\r\n/g, "\n");
    expect(correctSurfaceResolver(rules.replace(/\n/g, "\r\n"))).toBe(correctSurfaceResolver(rules));
    expect(() => correctSurfaceResolver(rules.replace("FBM top", "changed"))).toThrow(/Review changed/);
  });
  it.each(["noita-telescope", "noita-telescope-vm"])("initializes both %s palettes from three raw PNG reads", async fork => {
    const path = resolve(root, `lib/${fork}/js/image_processing.js`);
    const original = await readFile(path, "utf8");
    const { code } = await browserTelescopeSource(original, path);
    const sample = (rgb: number) => ({ data: new Uint8Array([rgb, rgb, rgb, 255]) });
    const load = vi.fn(async (url: string, _options?: { bitmap: boolean }) =>
      sample(url.includes('_background') ? 2 : url.includes('_foreground') ? 3 : 1));
    const initialize = async (source: string) => {
      const lookup = source.match(/async function createBiomeColorLookup\([\s\S]*?\n\}/)![0];
      const init = source.match(/function initBiomeColors\(\) \{[\s\S]*?\n\}/)![0];
      return new Function('loadPNG', 'BIOME_COLOR_TO_NAME', `let _initPromise, BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP,
        TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS; ${lookup}\n${init}
        return initBiomeColors().then(() => [BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP, TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS]);`)(
        load, { [0x010101]: 'coalmine' });
    };
    const expected = await initialize(original);
    load.mockClear();
    expect(await initialize(code)).toEqual(expected);
    expect(load).toHaveBeenCalledTimes(3);
    expect(load.mock.calls.every(([, options]) => options?.bitmap === false)).toBe(true);
  });

  it.each(["noita-telescope", "noita-telescope-vm"])(
    'audits the tile-generation algorithm before adding scheduling checkpoints in %s',
    async fork => {
      const path = resolve(root, `lib/${fork}/js/tile_generator.js`);
      const original = await readFile(path, 'utf8');
      const { code } = await browserTelescopeSource(original, path);
      expect(code).toContain('yieldControl = null');
      expect(code.match(/yieldControl\?\.\(\)/g)).toHaveLength(3);
      await expect(browserTelescopeSource(original.replace('currentRerolls++; attempts++;',
        'currentRerolls += 2; attempts++;'), path))
        .rejects.toThrow('Review changed Telescope tile generation scheduling');
    },
  );

  it.each(["noita-telescope", "noita-telescope-vm"])(
    "skips discarded PNG bitmaps while preserving RGBA and bitmap consumers in %s",
    async (fork) => {
      const path = resolve(root, `lib/${fork}/js/png_sanitizer.js`);
      const { code } = await browserTelescopeSource(
        await readFile(path, "utf8"),
        path,
      );
      const start = code.indexOf("async function loadPNG(");
      const end = code.indexOf("\nexport {", start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const rgba = new Uint8Array([0, 0, 66, 255, 255, 0, 0, 0, 4, 5, 6, 128]);
      const png = encode({ data: rgba, width: 3, height: 1, channels: 4 });
      const bitmap = { width: 3, height: 1 };
      const makeBitmap = vi.fn(async () => bitmap);
      const api = new Function(
        "loadUpng",
        "getFromZipFirst",
        "createImageBitmap",
        `${code.slice(start, end)}; return { loadPNG, loadPNGBitmap };`,
      )(
        async () => createRequire(import.meta.url)("upng-js"),
        async () => new Blob([png as BlobPart]),
        makeBitmap,
      );
      const raw = await api.loadPNG("fixture.png", { bitmap: false });
      expect(raw.data).toEqual(rgba);
      expect([raw.width, raw.height, raw.bitmap]).toEqual([3, 1, null]);
      expect(makeBitmap).not.toHaveBeenCalled();
      const normal = await api.loadPNG("fixture.png");
      expect(normal.data).toEqual(raw.data);
      expect(normal.bitmap).toBe(bitmap);
      expect(await api.loadPNGBitmap("fixture.png")).toBe(bitmap);
      expect(makeBitmap).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["noita-telescope"])(
    "rejects changed legacy PNG optimization boundaries in %s",
    async (fork) => {
      const path = resolve(root, `lib/${fork}/js/png_sanitizer.js`);
      const original = await readFile(path, "utf8");
      await expect(
        browserTelescopeSource(
          original.replace("loadPNG(url)", "loadPNG(sourceUrl)"),
          path,
        ),
      ).rejects.toThrow("loadPNG declaration");
      await expect(
        browserTelescopeSource(
          original.replace(
            "const blob = new Blob([sanitizedUint8]",
            "const blob = new Blob([otherData]",
          ),
          path,
        ),
      ).rejects.toThrow("optional bitmap decode");
      const scenePath = resolve(
        root,
        `lib/${fork}/js/pixel_scene_generation.js`,
      );
      const scene = await readFile(scenePath, "utf8");
      await expect(
        browserTelescopeSource(
          scene.replace("import { loadPNG }", "import { renamedLoadPNG }"),
          scenePath,
        ),
      ).rejects.toThrow("scene PNG import");
    },
  );

  it("preserves asynchronous atlas initialization instead of adding a static dependency cycle", async () => {
    const path = resolve(
      root,
      "lib/noita-telescope-vm/js/pixel_scene_generation.js",
    );
    const { code } = await browserTelescopeSource(
      await readFile(path, "utf8"),
      path,
    );
    expect(code).toMatch(/import\([^)]*scene-texture-entry\.ts/);
    expect(code).not.toContain("__noitamapAtlas");
    expect(code).not.toMatch(/import[^;]*from\s*["'][^"']*(?:material_atlas|band_select)/);
    expect(code).not.toMatch(/import\(["'][^"']*(?:material_atlas|band_select)\.js/);
  });
  it("keeps scene textures pending until the shared atlas is ready and reuses both modules", async () => {
    const path = resolve(root, "lib/noita-telescope-vm/js/pixel_scene_generation.js");
    const { code } = await browserTelescopeSource(await readFile(path, "utf8"), path);
    const initializer = code.match(/function initPixelSceneTextures\(\) \{[\s\S]*?\n\}/)?.[0];
    expect(initializer).toBeTruthy();
    let ready!: () => void;
    const atlasReady = new Promise<void>(resolve => { ready = resolve; });
    const atlas = { initMaterialAtlas: vi.fn(() => atlasReady) }, bands = {};
    const load = vi.fn(async () => ({ atlas, bands }));
    const init = new Function("load", `let sceneTextureModules = null, sceneTextureLoading = null;
      ${initializer!.replace(/import\([^)]*scene-texture-entry\.ts"\)/, 'load()')}
      return initPixelSceneTextures;`)(load);
    expect(load).not.toHaveBeenCalled();
    const first = init(), second = init();
    expect(second).toBe(first);
    await Promise.resolve();
    expect(load).toHaveBeenCalledOnce();
    expect(atlas.initMaterialAtlas).toHaveBeenCalledOnce();
    let completed = false;
    void first.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    ready();
    const result = await first;
    expect(result.atlas).toBe(atlas);
    expect(result.bands).toBe(bands);
    expect(await init()).toBe(result);
    expect(load).toHaveBeenCalledOnce();
  });
  it("rejects a changed upstream scene-texture import boundary", async () => {
    const path = resolve(root, "lib/noita-telescope-vm/js/pixel_scene_generation.js");
    const original = await readFile(path, 'utf8');
    await expect(browserTelescopeSource(original.replace(
      "import('./engine_resolve/band_select.js')", "import('./engine_resolve/other.js')"), path))
      .rejects.toThrow('scene texture imports');
  });
  it.each(["noita-telescope", "noita-telescope-vm"])(
    "keeps the upstream general-scene lookup in %s without rewriting its private function",
    async (fork) => {
      const path = resolve(root, `lib/${fork}/js/pixel_scene_generation.js`);
      const original = await readFile(path, "utf8");
      const { code } = await browserTelescopeSource(original, path);
      const keyFunction = code.match(
        /function getPixelSceneKey\([\s\S]*?\n\}/,
      )?.[0];
      expect(keyFunction).toBeTruthy();
      // Execute only the actual transformed pure key function; no mocked scene
      // image can make a missing cache lookup appear to succeed.
      const config = await readFile(
        resolve(root, `lib/${fork}/js/pixel_scene_config.js`),
        "utf8",
      );
      const general = config.match(
        /export const GENERAL_SCENES\s*=\s*({[\s\S]*?})\s*;?\s*export const OVERWORLD_SCENES/,
      )?.[1];
      expect(general).toBeTruthy();
      const names = new Function(
        `return (${general}).extras.map(scene => scene.name);`,
      )();
      expect(names).toEqual(expect.arrayContaining(["scale", "scale_old"]));
      const key = new Function(
        "GENERATOR_CONFIG",
        "GENERAL_SCENE_NAMES",
        `return (${keyFunction});`,
      )({ scale: {}, coalmine: {} }, names);
      expect(key("scale", "scale")).toBe("general/scale");
      expect(key("scale", "scale_old")).toBe("general/scale_old");
      expect(key("coalmine", "scale")).toBe("general/scale");
      expect(key("coalmine", "ordinary_scene")).toBe("coalmine/ordinary_scene");
      expect(code).toContain("Pixel scene data not found for key");
    },
  );
  it("does not fail when an upstream private scene-key helper is renamed", async () => {
    const result = await browserTelescopeSource(
      "export const value = 1;",
      "/fork/pixel_scene_generation.js",
    );
    expect(result.code).toContain("value");
  });
  it.each(["png_sanitizer.js", "utils.js", "pixel_scene_generation.js"])(
    "removes Node-only imports from %s without suppressing warnings",
    async (file) => {
      const path = resolve(root, "lib/noita-telescope-vm/js", file);
      const original = await readFile(path, "utf8");
      expect(original).toContain("node:fs/promises");
      const result = await browserTelescopeSource(original, path);
      expect(result.code).not.toMatch(/node:(fs|url)|readPngBufferNode/);
      expect(result.code).toContain(
        file === "png_sanitizer.js" ? "createImageBitmap(" : "fetch(",
      );
      expect(await readFile(path, "utf8")).toBe(original);
    },
  );

  it("bundles upstream icon sheets as literal asset imports", async () => {
    const path = resolve(root, "lib/noita-telescope-vm/js/icon_sheets.js");
    const { code } = await browserTelescopeSource(await readFile(path, "utf8"), path);
    for (const name of ["perk", "spell"]) {
      const asset = resolve(root, `lib/noita-telescope-vm/data/${name}_sprites.sheet.png`);
        expect(code).toContain(JSON.stringify(`${asset}?url`));
      expect((await readFile(asset)).byteLength).toBeGreaterThan(1000);
    }
    expect(code).not.toContain("new URL");
  });

  it("preserves every atlas entry and animation field in bounded lazy chunks", async () => {
    const atlas = JSON.parse(
      await readFile(resolve(root, "src/data/atlas.json"), "utf8"),
    );
    const parts = partitionAtlas(atlas);
    expect(parts.length).toBeGreaterThan(1);
    expect(Object.assign({}, ...parts)).toEqual(atlas);
    for (const part of parts)
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(180_000);
    expect(
      partitionAtlas(Object.fromEntries(Object.entries(atlas).reverse())),
    ).toEqual(parts);
  });

  it("builds without bundle warnings or eager telescope/sprite-atlas imports", async () => {
    // Vitest sets NODE_ENV=test, which makes Vite's DEV flag true even with
    // mode=production. Exercise the actual npm run build environment instead.
    vi.stubEnv("NODE_ENV", "production");
    const warnings: string[] = [];
    const logger = createLogger("warn");
    const recordWarning = (message: string) => {
      // Vite 8.2 adds hardware/load-dependent plugin timing diagnostics.
      // Those are not bundle/import warnings; keep every actual warning fatal.
      if (!message.includes("[PLUGIN_TIMINGS]")) warnings.push(message);
    };
    logger.warn = recordWarning;
    logger.warnOnce = recordWarning;
    const result: any = await build({
      configFile: resolve(root, "vite.config.ts"),
      customLogger: logger,
      plugins: [
        {
          name: "assert-production-test-build",
          configResolved(config) {
            expect(config.isProduction).toBe(true);
            expect(config.env.DEV).toBe(false);
          },
        },
      ],
      build: {
        write: false,
        outDir: resolve(tmpdir(), "noitamap-build-policy-dry-run"),
      },
    });
    expect(warnings).toEqual([]);
    const output = result.output as any[];
    for (const role of ['pw-worker', 'scene-art-worker', 'instant-terrain-worker', 'cpu-terrain-worker']) {
      const entries = output.filter(file => file.fileName.startsWith('build/' + role + '-'));
      expect(entries, role).toHaveLength(1);
      expect(entries[0].fileName, role).toMatch(/-initial-[\w-]+\.js$/);
      expect(entries[0].source.length, role).toBeGreaterThan(1000);
    }
    // Check the deployed stylesheet order, including unbundled public links.
    // Vite moves bundled CSS links to the end of <head>; that used to register
    // `custom` before Bootstrap's `components` and override badge sizing/theme.
    const html = String(output.find(file => file.fileName === 'index.html')?.source);
    const styles: string[] = [];
    for (const [link] of html.matchAll(/<link\b[^>]*>/g)) {
      if (!/\brel=["']stylesheet["']/.test(link)) continue;
      const href = link.match(/\bhref=["']([^"']+)["']/)?.[1];
      if (!href?.startsWith('/') || href.startsWith('//')) continue;
      const path = new URL(href, 'https://noitamap.com').pathname;
      const bundled = output.find(file => `/${file.fileName}` === path);
      styles.push(bundled ? String(bundled.source) : await readFile(resolve(root, `public${path}`), 'utf8'));
    }
    const css = styles.join('\n');
    // Icon boxes on the opening toolbar must not fetch the italic text face.
    expect(css).toMatch(/i\.bi:empty\s*\{[^}]*font-style:\s*normal/);
    expect(css).toContain('bootstrap-icons-map.woff2');
    expect(css).toContain('bootstrap-icons.woff2?');
    expect(css).toContain('NoitamapIcons');
    expect(html).toContain('/vendor/bootstrap-icons-1.13.1/bootstrap-icons.min.css');
    const layers = [...new Set([...css.matchAll(/@layer\s+([^;{]+)[;{]/g)]
      .flatMap(match => match[1].split(',').map(name => name.trim())))];
    expect(layers).toContain('components');
    expect(layers.indexOf('custom')).toBeGreaterThan(layers.indexOf('components'));
    expect(layers.indexOf('utilities')).toBeGreaterThan(layers.indexOf('custom'));
    expect([...css.matchAll(/--bs-bg-body:\s*([^;}]+)/g)].at(-1)?.[1]).toBe('var(--bg)');

    // Even when a private checkout exists locally, public production builds
    // must load hosted Pro on demand, never bundle the local private entry.
    const privateRoot = resolveLocalPro(root).root?.replace(/\\/g, '/');
    for (const file of output.filter((file) => file.type === "chunk")) {
      expect(
        Object.keys(file.modules).some((id) => id.includes("/noitamap-pro/") || privateRoot && id.startsWith(privateRoot + '/')),
        file.fileName,
      ).toBe(false);
    }
    for (const file of output) {
      if (file.fileName.endsWith(".js")) {
        const code = file.type === "chunk" ? file.code : file.source;
        expect(Buffer.byteLength(code), file.fileName).toBeLessThan(500_000);
      }
    }
    const chunks = new Map(
      output
        .filter((file) => file.type === "chunk")
        .map((file) => [file.fileName, file]),
    );
    const entry = output.find(
      (file) =>
        file.type === "chunk" &&
        file.isEntry &&
        file.facadeModuleId === resolve(root, "index.html").replaceAll('\\', '/'),
    );
    expect(entry).toBeTruthy();
    const coordinator = output.find(file => file.type === 'chunk' && file.name === 'tab-coordinator');
    expect(coordinator?.imports).toEqual([]);
    const probe = `import("/${coordinator.fileName}")`;
    expect(html.indexOf(probe)).toBeGreaterThan(html.indexOf('</script>'));
    expect(html.indexOf(probe)).toBeLessThan(html.indexOf('/vendor/openseadragon-'));
    expect(html).not.toContain(`src="/${coordinator.fileName}"`);
    const eager = new Set<string>();
    const visit = (name: string) => {
      if (eager.has(name)) return;
      eager.add(name);
      for (const dependency of chunks.get(name)?.imports ?? [])
        visit(dependency);
    };
    visit(entry.fileName);
    for (const name of eager) {
      const modules = Object.keys(chunks.get(name)?.modules ?? {});
      expect(modules.some(id => /\/src\/(?:main|i18n|dynamic-map|dynamic_ui)\.ts$/.test(id)), name).toBe(false);
      expect(
        modules.some((id) => /\/lib\/noita-telescope[^/]*\/js\//.test(id)),
        name,
      ).toBe(false);
      expect(
        modules.some((id) => id.includes("noitamap-sprite-atlas")),
        name,
      ).toBe(false);
    }
    const menu = output.find(file => file.facadeModuleId === resolve(root, 'src/main.ts').replaceAll('\\', '/'));
    expect(menu).toBeTruthy();
    visit(menu.fileName);
    // Older Daily tiles use the pixel-scene layer for Holy Mountain shelves.
    // Including its material-grid neighbours would load the generator on open.
    const scenes = output.find(file => file.modules?.[resolve(root, 'src/telescope/pixel-scene-tile-source.ts').replaceAll('\\', '/')]);
    expect(scenes).toBeTruthy();
    visit(scenes.fileName);
    for (const name of eager) {
      const modules = Object.keys(chunks.get(name)?.modules ?? {});
      expect(modules.filter(id => /\/lib\/noita-telescope[^/]*\/js\//.test(id)
        && !id.endsWith('/nolla_prng.js')), name).toEqual([]);
    }
    eager.clear();
    // Follow the real chunk graph, including recursive Vite groups. A shared
    // helper must not pull in the other edition or a second local scanner.
    for (const profile of ['classic', 'full']) for (const role of ['art', 'scanner']) {
      const source = resolve(root, 'src/worldgen/' + profile + '-' + role + '.ts').replaceAll('\\', '/');
      const chunk = output.find(file => file.modules?.[source]);
      expect(chunk, source).toBeDefined();
      visit(chunk.fileName);
      const modules = [...eager].flatMap(name => Object.keys(chunks.get(name)?.modules ?? {}));
      const other = profile === 'full' ? '/lib/noita-telescope/js/' : '/lib/noita-telescope-vm/js/';
      expect(modules.filter(id => id.includes(other)), source).toEqual([]);
      expect(modules.filter(id => /\/(?:app|biome_generator|terrain_renderer|render_hud|wand_config|spawn_config|poi_scanner|tile_generator|stbhw|biome_hacks|pathfinding|static_spawns|enemy_config|spawn_function_config|perks|image_processing|generator_config|pixel_scene_generation|png_sanitizer|pixel_scene_config|pixel_scene_visuals|pixel_scene_backgrounds|pixel_scene_edge_flags|chest_generation|temple_generation|heart_generation|wobble_flags|potion_config|engine_data|edge_data|unlocks|spell_generator|spawn_functions|(?:gun|wand|utility_box|potion|misc)_generation|textures|terrain_resources|atlas|indirection|engine_resources|chunk_textures|material_atlas|palette)\.js$/.test(id)), source).toEqual([]);
      if (role === 'art') {
        expect(modules.filter(id => /\/(?:gun_generation|wand_config|poi_scanner|static_spawns|tile_generator)\.js$/.test(id)), source).toEqual([]);
        expect(modules.filter(id => /\/src\/worldgen\/(?:scenes\/selection|spawn-callbacks|spawn-scanner|static-placements)\.ts$/.test(id)), source).toEqual([]);
      }
      eager.clear();
    }
    const guessr = output.find(file => file.facadeModuleId === resolve(root, 'guess/index.html').replaceAll('\\', '/'));
    visit(guessr.fileName);
    for (const name of eager) {
      const modules = Object.keys(chunks.get(name)?.modules ?? {});
      expect(modules.some(id => /\/src\/(?:app_osd|tab-coordinator)\.ts$/.test(id)), name).toBe(false);
    }
    expect(
      output.filter((file) => file.fileName.includes("sprite-atlas-part-"))
        .length,
    ).toBeGreaterThan(1);
  }, 120000);
});
