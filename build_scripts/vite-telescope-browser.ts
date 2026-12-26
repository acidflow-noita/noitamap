import { PYRAMID_SCENES, PIXEL_SCENE_LIST_OFFSETS } from '../src/worldgen/full-pools.ts';
import { exposeWangOverlay, useWangKernel } from "./wasm-wang.ts";
import { transform } from "esbuild";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Plugin } from "vite";
import { telescopeEnemySpawns } from "./telescope-enemy-spawns.ts";
import { textureMeans } from "./vite-terrain-textures.ts";

/** Preserve the exact fields used by the pinned runtime parser in a generated
 * browser payload. The original CSV and all game/submodule files stay untouched. */
export function compactTelescopeTranslations(csv: string): string {
  return csv.split('\n').flatMap(line => {
    const fields = line.split(',');
    return fields.length < 2 ? [] : [`${fields[0]},${fields[1]}`];
  }).join('\n');
}

function checkCoordinateGenerator(source: string, id: string) {
  const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
  if (hash !== 'b1ec3e634e8f8edbc77c6e026e2bc02ae93c268d20800a5afd4dc5dc96fc7cdb')
    throw new Error(`Review changed Telescope coordinate seeding: ${id}`);
}

/** Vite builds browser APIs, including the native baker's browser facade. Leave
 * the upstream Node entrypoints intact for tools importing them outside Vite. */
export async function browserTelescopeSource(code: string, id: string) {
  // Node passes native paths in fixture builds. The pinned submodules can
  // also be checked out with CRLF even when the parent project uses LF.
  id = id.replace(/\\/g, '/');
  code = code.replace(/\r\n/g, '\n');
  let source = code;
  if (id.endsWith('/spawn_functions.js')) return { code: telescopeEnemySpawns(code, id), map: null };
  if (id.endsWith('/spell_generator.js')) {
    if (createHash('sha256').update(code.replace(/\r\n/g, '\n')).digest('hex') !==
        '358c7c62357123a86f675c03551a9a34207abcf82f9f64c583c1a0c34100cd77')
      throw new Error(`Review changed Telescope spell pools: ${id}`);
    const helper = resolve(import.meta.dirname, '../src/telescope/spawn-lookups.ts');
    source = `import { chooseSpell } from ${JSON.stringify(helper)};\n` + source
      .replace('prng.SetRandomSeed(worldSeed + offset, x, y);',
        '$&\n    if (Number.isInteger(level) && level >= 0) return chooseSpell(ALL_SPELLS, unlockedSpells, level, true, type, prng.Next());')
      .replace('prng.SetRandomSeed(ws + offset, x, y);',
        '$&\n    if (Number.isInteger(level) && level >= 0) return chooseSpell(ALL_SPELLS, unlockedSpells, level, false, 0, prng.Next());');
  }
  if (id.endsWith('/gun_generation.js')) {
    const scoring = source.match(/function (?:wandDiff|getWandSprite)\([\s\S]*?\n\}/g);
    if (createHash('sha256').update((scoring ?? []).join('\n').replace(/\r\n/g, '\n')).digest('hex') !==
        'd205a2fed7d18b33a5c084436baffc1d3d6637a57cdc19d432ee4bfb9f293a29')
      throw new Error(`Review changed Telescope wand scoring: ${id}`);
    const helper = resolve(import.meta.dirname, '../src/telescope/spawn-lookups.ts');
    source = `import { nearbyShape } from ${JSON.stringify(helper)};\n` + source
      .replace('for (let i = 0; i < WAND_SHAPES.length; i++) {',
        'bestWand = nearbyShape(WAND_SHAPES, gunInWandSpace, wandDiff, prng);\n    if (!bestWand) $&');
  }
  if (id.endsWith('/nolla_prng.js')) {
    // Noita 9dbd52c SetRandomSeed calls the same integer conversion on
    // both coordinate products. 0xdfde89 returns 0 for either signed zero.
    // The pinned forks substitute 2 in the forward Y and both inverse words.
    checkCoordinateGenerator(source, id);
    source = source.replace(/let ([ef]) = r \? \(r & 0xffffffff\) >>> 0 : 2;/g, 'let $1 = r >>> 0;');
    // Clear the sign bit of each coordinate without going through BigInt.
    // At 32-bit seeds both products in Next stay below 2^47, hence exact.
    // Nonintegral quotients differ from an integer by at least 1 / 127773,
    // comfortably above the division error. Retain the general path outside.
    source = source.replace(/let _x = NollaPrng\.f2i\(x_\)[\s\S]*?if \(NollaPrng\.i2f\(_y\) >= 102400\.0 \|\| NollaPrng\.i2f\(_x\) <= 1\.0\)/g,
      'if (Math.abs(y_) >= 102400.0 || Math.abs(x_) <= 1.0)')
      .replace('let s = BigInt(Math.floor(this.Seed));', `const n = Math.floor(this.Seed);
        if (n >= -4294967295 && n <= 4294967295) {
            const value = 16807 * n - 2147483647 * Math.trunc(n / 127773);
            this.Seed = value <= 0 ? value + 2147483647 : value;
            return this.Seed / 2147483647;
        }
        let s = BigInt(n);`);
    return { code: source, map: null };
  }
  if (id.endsWith('/image_processing.js')) {
    const writes = /ctx\.putImageData\((outImageData|imageData), 0, 0\);/g;
    const count = [...source.matchAll(writes)].length;
    if (count !== 4 && count !== 6) throw new Error(`Review changed Telescope image outputs: ${id}`);
    source = source.replace(writes, 'putTelescopeImageData(ctx, $1);');
    source = `import { putTelescopeImageData } from ${JSON.stringify(resolve(import.meta.dirname, '../src/telescope/telescope-canvas-pixels.ts'))};\n` + source;
  }

  const replaceExpected = (
    pattern: RegExp,
    replacement: string,
    boundary: string,
  ) => {
    const matches = source.match(new RegExp(pattern.source, "g"));
    if (matches?.length !== 1)
      throw new Error(
        `Telescope browser boundary changed (${boundary}): ${id}; expected one match, found ${matches?.length ?? 0}`,
      );
    source = source.replace(pattern, replacement);
  };
  if (id.endsWith('/image_processing.js')) {
    // The two palette lookups need only RGB bytes. On every page load upstream
    // decodes the base PNG twice and creates four GPU bitmaps it never uses.
    replaceExpected(/createBiomeColorLookup\(mapPath\) \{/, 'createBiomeColorLookup(mapPath, baseImage) {', 'biome palette input');
    replaceExpected(/loadPNG\('\.\.\/data\/biome_maps\/biome_map\.png'\),\s*loadPNG\(mapPath\)/,
      "baseImage ?? loadPNG('../data/biome_maps/biome_map.png', { bitmap: false }), loadPNG(mapPath, { bitmap: false })",
      'raw biome palette pixels');
    replaceExpected(/\[BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP\] = await createBiomeColorLookup\('([^']+)'\);\s*\[TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS\] = await createBiomeColorLookup\('([^']+)'\);/,
      `const baseImage = loadPNG('../data/biome_maps/biome_map.png', { bitmap: false });
       [[BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP], [TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS]] =
         await Promise.all([createBiomeColorLookup('$1', baseImage), createBiomeColorLookup('$2', baseImage)]);`,
      'shared biome palette initialization');
  }
  if (id.endsWith('/biome_hacks.js')) source = exposeWangOverlay(source, id);
  if (id.endsWith('/stbhw.js')) {
    const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
    if (hash !== '5622a9f6ffbd7a49d939cbd0400f779e110b6067c5fda046b45a2229f36fc74c')
      throw new Error(`Review changed Telescope Wang tiles: ${id}`);
    // Only corner mode is active. Its first pass writes the complete grid
    // consumed by later passes, including the overscan, on every attempt.
    replaceExpected(/c_color\.fill\(-1\); h_color\.fill\(-1\); v_color\.fill\(-1\);/, '', 'Wang scratch reset');
    replaceExpected(/let v_color = [^;]+;\s*let h_color = [^;]+;/, '', 'unused edge grids');
    replaceExpected(/function stbhw__draw_h_tile\([\s\S]*?\n\}/,
      'function stbhw__draw_h_tile(out, stride, w, h, x, y, tile, sz) { copyWangTile(out, stride, w, h, x, y, tile.pixels, sz * 2, sz); }', 'horizontal tile draw');
    replaceExpected(/function stbhw__draw_v_tile\([\s\S]*?\n\}/,
      'function stbhw__draw_v_tile(out, stride, w, h, x, y, tile, sz) { copyWangTile(out, stride, w, h, x, y, tile.pixels, sz, sz * 2); }', 'vertical tile draw');
    const helper = resolve(import.meta.dirname, '../src/telescope/wang-layout.ts');
    source = `import { copyWangTile } from ${JSON.stringify(helper)};\n` + source;
  }
  if (id.endsWith('/pathfinding.js')) {
    const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
    if (hash !== 'b0a1c3535e9a6118169c4d99a9268cca4534e6706e8124e8bb5332a9492f9c73')
      throw new Error(`Review changed Telescope pathfinding: ${id}`);
    // Keep the two forks' opening/forced-start rules and replace only the BFS.
    replaceExpected(/const directions = \[\[0, 1\],[\s\S]*?\n\}/,
      'return traceWangPath(pixels, width, height, topSequences, bottomSequences);\n}', 'Wang path traversal');
    const helper = resolve(import.meta.dirname, '../src/telescope/wang-layout.ts');
    source = `import { traceWangPath } from ${JSON.stringify(helper)};\n` + source;
  }
  if (id.endsWith('/tile_generator.js')) {
    // Preserve upstream generation order when inserting cooperative yield points.
    const pattern = /export async function generateBiomeTiles\([\s\S]*?\n\}/;
    const original = source.match(pattern)?.[0];
    const upstreamHash = '3ea653eb501e9070e438552bec8c75c734e120b15bb3f6b00a328cbb4b96792b';
    const fullDetailHash = 'f7e4e9ad9c7727faa0b0de1f4d89cd7c956cece22e8bfacf15abd23fd392b9ef';
    const fingerprint = (body: string) => createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex');
    const hash = original && fingerprint(original);
    if (!original || (hash !== upstreamHash && hash !== fullDetailHash))
      throw new Error(`Review changed Telescope tile generation scheduling: ${id}`);
    let generator = original;
    if (hash === fullDetailHash) {
      // render-perf still masks each connected component separately. Use the
      // pinned upstream fix (628d14c) at the same successful-layer boundary.
      const canonical = await readFile(resolve(import.meta.dirname, '../lib/noita-telescope/js/tile_generator.js'), 'utf8');
      const upstream = canonical.match(pattern)?.[0];
      const claims = upstream?.match(/const \[bx0, by0, bx1, by1\] = bboxes\[i\];[\s\S]*?paintedBoxes\.push\(bboxes\[i\]\);/)?.[0];
      if (!upstream || fingerprint(upstream) !== upstreamHash || !claims)
        throw new Error('Review upstream Telescope Wang rectangle ownership');
      const groups = 'const { regions, bboxes } = findBiomeRegions(biomePixels, width, height, conf.color);';
      generator = generator.replace(groups, '$&\n        const paintedBoxes = [];')
        .replace('const validChunks = new Set(regions[i].map(p => `${p[0]},${p[1]}`));', () => claims);
    }
    const checkpoint = '\n            const resume = yieldControl?.(); if (resume) await resume;';
    const scheduled = generator
      .replace("gameMode = 'normal') {", "gameMode = 'normal', yieldControl = null) {")
      .replace('for (let biomeName of Object.keys(biomeConfig)) {', '$&' + checkpoint)
      .replace('for (let i = 0; i < regions.length; i++) {', '$&' + checkpoint)
      .replace('while (!valid && attempts < MAX_PATHFINDING_ATTEMPTS) {', '$&' + checkpoint);
    source = source.replace(original, () => scheduled);
    // Each retry re-seeds the same stream, then advances it one extra draw.
    // At the PRNG fixed point the other 99 candidates are identical. Use
    // the exact failed-layout fallback immediately, including its empty path.
    const raw = /function generateRawTileBuffer\([\s\S]*?\n\}/;
    if (fingerprint(source.match(raw)?.[0] ?? '') !== 'f78398402eacd2d91d068cee48b7b293bd955c89338641d59ce42903f4bc3749')
      throw new Error(`Review changed Telescope Wang rerolls: ${id}`);
    replaceExpected(/prng\.Seed = prng\.NextU\(\);/, 'const fixedReroll = prng.Seed === 2147483647;\n    $&', 'fixed reroll');
    replaceExpected(/pathStart: pathStart/, 'fixedReroll, $&', 'fixed reroll result');
    replaceExpected(/else \{ currentRerolls\+\+; attempts\+\+; \}/,
      'else if (rawResult.fixedReroll) { valid = true; finalPath = []; }\n                $&', 'fixed reroll fallback');
    replaceExpected(/applyPostprocessingHacks\(rawResult\.buffer,[^;]+;/, `$&
                const mineContacts = biomeName === 'coalmine' ? minePathContacts(rawResult) : undefined;`, 'mine connectivity');
    replaceExpected(/pixelSceneRooms: rawResult\.pixelSceneRooms/,
      '...(mineContacts && { mineContacts }), $&', 'mine layout contacts');
    // The generated layer retains RGB data and ownership only. Drop the
    // original viewer's temporary canvas and skip copying all claimed pixels.
    const mask = /function applyMasking\([\s\S]*?\n\}/;
    const fixed = /function generateStaticTile\([\s\S]*?\n\}/;
    if (fingerprint(source.match(mask)?.[0] ?? '') !== '6d05f7424a8f4d3405ac8778ea6b56ad5d97afaa017a929d7553a550249ea209' ||
        fingerprint(source.match(fixed)?.[0] ?? '') !== 'f29847cbc6004799c3e6f25b07265344ae0ad1f60cb9fcbb62bc48bf720e8aef')
      throw new Error(`Review changed Telescope tile buffers: ${id}`);
    replaceExpected(mask, '', 'Wang masking');
    replaceExpected(/const canvas = document\.createElement\('canvas'\);\s*canvas.width = mapW;[\s\S]*?const imgData = ctx\.createImageData\(mapW, renderH\);/, '', 'temporary Wang image');
    replaceExpected(/applyMasking\(rawResult.buffer, imgData, mapW, bboxes\[i\], validChunks\);\s*ctx\.putImageData\(imgData, 0, 0\);/,
      'maskUnclaimedChunks(rawResult.buffer, mapW, bboxes[i], validChunks);', 'RGB ownership');
    replaceExpected(/const canvas = document\.createElement\('canvas'\);[\s\S]*?ctx\.putImageData\(imgData, 0, 0\);/, `
    const buffer = new Uint8Array(wangData.width * (wangData.height + 4) * 3);
    for (let src = 0, dst = wangData.width * 12; dst < buffer.length; src += 4) {
        buffer[dst++] = wangData.data[src];
        buffer[dst++] = wangData.data[src + 1];
        buffer[dst++] = wangData.data[src + 2];
    }`, 'static Wang tile');
    const helper = resolve(import.meta.dirname, '../src/telescope/wang-layout.ts');
    source = `import { maskUnclaimedChunks, minePathContacts } from ${JSON.stringify(helper)};\n` + source;
  }
  if (id.endsWith('/tile_generator.js')) source = useWangKernel(source);
  if (id.endsWith('/utils.js')) {
    const rules = code.match(/export function (?:tileToWorldCoordinates|getWorldSize|getWorldCenter|bandBiomeMap|getBiomeAtWorldCoordinates|getResolvedBiome)\([\s\S]*?\n\}/g);
    const rulesHash = createHash('sha256').update((rules ?? []).join('\n').replace(/\r\n/g, '\n')).digest('hex');
    const fullPixelRules = rulesHash === '0b32a5975b1cc5770fb028c13365a66d40185d849077b139f92c008e87a18fde';
    if (!fullPixelRules && rulesHash !== '3b902b1a94015d83e8270118fda0328bbad09971e1ab3b12a3dbd80a5e953abe')
      throw new Error(`Review changed Telescope spawn biome lookup: ${id}`);
    // Build the table once per layer so
    // later seeds and settings see the current table, including inactive and
    // duplicate entries (the first occurrence always wins).
  }
  if (id.endsWith('/noita-telescope-vm/js/gl/engine_resources.js')) {
    if (createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex') !==
        '5d2f48e48c5870d7ac4ecd20dfbc1be82d2b36858ec3b5ee34015f0d86069cb1')
      throw Error('Review changed Telescope modifier texture layout');
    replaceExpected(/function buildSinHashAndGrids\(worldSeed\)/,
      'function buildSinHashAndGrids(worldSeed, walk, sines)', 'modifier texture');
    replaceExpected(/const sh = buildSinHashTable\(\);/,
      'const sh = sines ? {data: sines} : buildSinHashTable();', 'modifier table');
    replaceExpected(/getModifierGrid\(worldSeed, key\)/,
      'getModifierGrid(worldSeed, key, walk)', 'modifier grid');
    return { code: source, map: null };
  }
  if (id.endsWith("/engine_resolve/bitmap_caves.js")) {
    const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
    if (hash !== '712888529fd4892039d1a0cde02a9df4e258b0dc4b1e78dad1bc5b756accc412')
      throw new Error(`Review changed Telescope cave caches: ${id}`);
    // 0x869b67..0x869b7b multiplies by a negative unit before subtracting.
    // This gives the same 2..6 extra branches as cave_walk.rs.
    replaceExpected(/childs\.v \+= 2 - Math\.trunc\(u\(st\) \* 5\.0\)/,
      'childs.v += 2 + Math.trunc(u(st) * 5.0)', 'surface cave branch count');
    // The game narrows the spawn draw before comparing it at 0x8689dc.
    // The child roll also rounds the product (MULSS at 0x868cd7).
    replaceExpected(/!globalThis\.NOSPAWN && u\(st\) < 0\.05/,
      '!globalThis.NOSPAWN && F(u(st)) < F(0.05)', 'cave spawn roll');
    replaceExpected(/F\(u\(st\)\) \* 100 < 2\.0/,
      'F(F(u(st)) * 100) < 2.0', 'cave child roll');
    // Run the deterministic passes in a single call, retaining the original
    // generation path for older kernels, custom inputs and trace hooks.
    const helper = resolve(import.meta.dirname, '../src/telescope/cave-walker.ts');
    source = `import { tryNativeModifierGrid } from ${JSON.stringify(helper)};\n` + source;
    replaceExpected(/function getModifierGrid\(worldSeed, key\)/,
      'function getModifierGrid(worldSeed, key, walk)', 'cave grid');
    replaceExpected(/generate\(cfg, g, st\);/,
      'if (!tryNativeModifierGrid(cfg, g, st)) generate(cfg, g, st, walk);', 'cave generator');
    replaceExpected(/function generate\(cfg, g, st\)/, 'function generate(cfg, g, st, walk)', 'cave settings');
    replaceExpected(/const nCaves = intRange/, 'if (!walk?.(cfg, g, st)) {\n\t$&', 'cave walker');
    replaceExpected(/if \(globalThis\.PHASE_HOOK\) globalThis\.PHASE_HOOK\('A', g\);/,
      '}\n\t$&', 'cave walker end');
    // Pages and persistent workers can visit arbitrarily many seeds. Keep two
    // complete sets of grids (currently 4 MiB per realm) and noise offsets.
    // Evict only on insertion so pixel sampling remains a plain Map lookup.
    replaceExpected(/const gridCache = new Map\(\);/,
      'const gridLimit = 2 * Object.keys(CAVES_SETUP).length;\n$&', 'cave grid capacity');
    replaceExpected(/gridCache\.set\(ck, g\);/,
      'if (gridCache.size >= gridLimit) gridCache.delete(gridCache.keys().next().value);\n\t\t$&', 'cave grids');
    replaceExpected(/_bnCache\.set\(worldSeed, v\);/,
      'if (_bnCache.size >= 2) _bnCache.delete(_bnCache.keys().next().value);\n\t$&', 'cave noise offsets');
    return { code: source, map: null };
  }
  if (id.endsWith('/gl/terrain_resources.js')) {
    // The kernel retains the fork's layout and palette semantics, including
    // its header rows, grayscale collapse and the 256-entry wrap case.
    const [palette, atlas] = await Promise.all(['palette.js', 'atlas.js']
      .map(file => readFile(resolve(dirname(id), file), 'utf8')));
    const hash = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
    if (hash(source) !== 'aa726a6c42c9ef7fcaf49d62302ba35d1961b32add265049b45a279694b2d4c2' ||
        hash(palette) !== 'fdf42ad46d5e3e747d957358a40f73cfde4a35b538d21ffeb056d0af96829fe8' ||
        hash(atlas) !== '0248dd53ad71411ccf60a80a536a204e87bfb58cba10bf10fca6f3c45c832113')
      throw new Error(`Review changed Telescope terrain atlas: ${id}`);
    replaceExpected(/const palette = buildPalette\(layers\);/,
      'const packed = terrainAtlas(layers, atlasWidth);\n    const palette = packed?.palette ?? buildPalette(layers);', 'atlas palette');
    replaceExpected(/const atlas = buildRegionAtlas/, 'const atlas = packed?.atlas ?? buildRegionAtlas', 'texture atlas');
    const helper = resolve(import.meta.dirname, '../src/telescope/terrain-atlas.ts');
    source = `import { terrainAtlas } from ${JSON.stringify(helper)};\n` + source;
  }
  if (id.endsWith("/engine_resolve/lattice_builder.js")) {
    // Keep the submodule intact. Audit again if upstream changes the vote's
    // semantics; applying an old replacement to a new implementation is unsafe.
    const pattern = /function neighbourMajority\(cov, mat, w, h\) \{[\s\S]*?\n\}/;
    const original = source.match(pattern)?.[0];
    if (!original || createHash('sha256').update(original.replace(/\r\n/g, '\n')).digest('hex') !==
        'f1b5b558c4c78a4b6860c90fcec946677f2995c9ff5f60c3226959c509555d7a')
      throw new Error(`Review changed Telescope lattice neighbour vote: ${id}`);
    const region = source.slice(source.indexOf('const F ='), source.indexOf('// The skipSmoothing')).trim();
    const chunks = source.match(/const rp = regionPlanes\([\s\S]*?\n    \}/)?.[0] ?? '';
    const hash = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
    if (hash(region) !== '156903c4795212aacf844996e8dfef3e7ad1f82c20a6ad623139f75d1d364c14' ||
        hash(chunks) !== 'f9eb1618b6db5d0abb754b3737f5242d52e46d7895fff64f7a295637a729316f')
      throw new Error(`Review changed Telescope material region: ${id}`);
    replaceExpected(/const rp = regionPlanes\(layer, spawn\);/,
      'const rp = materialRegion(layer, COLOR_TO_ID, spawn) ?? regionPlanes(layer, spawn);', 'material region');
    replaceExpected(/let wrote = false;[\s\S]*?if \(wrote\)/,
      'if (copyMaterialChunk(rp, cov, mat, GW, GH, rox, roy, dx0, dy0, dx1, dy1))', 'claimed chunk copy');
    // The streaming compiler consumes the exact same claims and palettes.
    // Keep these definitions in the pinned fork, including ALL_SPAWN fallbacks.
    replaceExpected(/export \{ ENGINE_BY_COLOR \};/,
      'export { ENGINE_BY_COLOR, claimedChunks, COLOR_TO_ID, SPAWN_BY_BIOME, ALL_SPAWN };', 'material tables');
    const native = resolve(import.meta.dirname, '../src/telescope/material-region.ts');
    source = `import { materialRegion, copyMaterialChunk } from ${JSON.stringify(native)};\n` + source;
    replaceExpected(pattern, 'function neighbourMajority(cov, mat, w, h) { applyTerrainLatticeMajority(cov, mat, w, h); }',
      'lattice neighbour vote');
    const helper = resolve(import.meta.dirname, '../src/telescope/terrain-lattice-majority.ts');
    source = `import { applyTerrainLatticeMajority } from ${JSON.stringify(helper)};\n` + source;
    return { code: source, map: null };
  }
  if (id.endsWith("/gl/terrain_renderer.js")) {
    // Partial viewport draws retain the parent's camera/pixel origin. Merely
    // moving camX/camY changes float rounding at cell and texture boundaries.
    // The viewport compositor draws owned rectangles straight into its color
    // attachment. A crop must neither resize the canvas nor clear its neighbors.
    replaceExpected(/if \(this\.canvas\.width !== width \|\| this\.canvas\.height !== height\) \{/,
      'if (!view.target && (this.canvas.width !== width || this.canvas.height !== height)) {', 'terrain render target size');
    replaceExpected(/gl\.viewport\(0, 0, width, height\);\n        gl\.clearColor\(0, 0, 0, 0\);\n        gl\.clear\(gl\.COLOR_BUFFER_BIT\);/,
      `gl.viewport(view.target?.x ?? 0, view.target?.y ?? 0, width, height);
        if (!view.target) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }`, 'terrain target viewport');
    replaceExpected(/const q = this\.gpuTimerBegin\(\);\n        gl\.drawArrays\(gl\.TRIANGLES, 0, 3\);/,
      `const q = this.gpuTimerBegin();
        if (view.target) view.target.draw(); else gl.drawArrays(gl.TRIANGLES, 0, 3);`, 'owned terrain draws');
    replaceExpected(/camX - \(width \/ 2\) \/ camZ/,
      'camX - ((view.sampleWidth ?? width) / 2) / camZ', 'cropped terrain camera X');
    replaceExpected(/camY - \(height \/ 2\) \/ camZ/,
      'camY - ((view.sampleHeight ?? height) / 2) / camZ', 'cropped terrain camera Y');
    replaceExpected(/gl\.uniform2i\(u\.u_vpOrigin, 0, 0\);\n        gl\.uniform1i\(u\.u_materialIdOut, 0\);/,
      'gl.uniform2i(u.u_vpOrigin, (view.target?.x ?? 0) - (view.sampleOffsetX ?? 0), (view.target?.y ?? 0) + (view.sampleOffsetY ?? 0));\n        gl.uniform1i(u.u_materialIdOut, 0);', 'cropped terrain pixel origin');
    // This host replaces Telescope's app and never enables its standalone HUD.
    // Upstream's permanent poller captures each renderer, retaining contexts
    // and lattices after our seed lifecycle releases them. Keep host metrics
    // and renderer lifetime independent of that unused global subscription.
    replaceExpected(
      /renderHud\.addPoller\(\(\) => this\.pollGpuTimers\(\)\);/,
      "",
      "standalone terrain HUD subscription",
    );
  }
  if (id.endsWith("/png_sanitizer.js") && source.includes("const IS_NODE =")) {
    // The seed generator consumes RGBA bytes; eagerly decoding a second copy
    // into an ImageBitmap for every scene/template only to discard it delays
    // startup. Keep upstream's bitmap default for its actual bitmap consumers.
    if (!source.includes("bitmap: wantBitmap")) {
      replaceExpected(
      /export async function loadPNG\(url\) \{/,
      "export async function loadPNG(url, options = {}) {",
      "loadPNG declaration",
    );
    replaceExpected(
      /if \(!IS_NODE\) \{(\s*const blob = new Blob\(\[sanitizedUint8\])/,
      "if (!IS_NODE && options.bitmap !== false) {$1",
      "optional bitmap decode",
    );
    }
    // Inline this private environment flag before Vite resolves imports, so
    // unreachable fs/url imports never become browser-external stubs.
    source = source
      .replace(/^const IS_NODE = [^\n]+;\r?$/m, "")
      .replace(/\bIS_NODE\b/g, "false");
  }
  if (id.endsWith("/pixel_scene_generation.js")) {
    // Keep both painters independent of the world scanner. Its original
    // implementation remains the comparison oracle for each fork.
    if (source.includes("prescanPixelScene")) {
      const path = resolve(import.meta.dirname, '../src/telescope/pixel-scene-spawns.ts');
      replaceExpected(/import \{ prescanPixelScene \} from '\.\/poi_scanner\.js';/,
        'import { scanSceneSpawns } from ' + JSON.stringify(path) + ';\n' +
        'import { BIOME_SPAWN_FUNCTION_MAP } from "./spawn_function_config.js";\n' +
        'function prescanPixelScene(image, biome) { return scanSceneSpawns(image, biome, BIOME_SPAWN_FUNCTION_MAP[biome], appSettings.clearSpawnPixels); }',
        'scene spawn scan');
    }
    source = source.replace(
      /PIXEL_SCENE_META_URL\.protocol === ['"]file:['"]/g,
      "false",
    );
    if (source.includes("export async function loadPixelSceneData") &&
        !source.includes("export function ensureScenePixels")) {
      replaceExpected(
        /import \{ loadPNG \} from (['"]\.\/png_sanitizer\.js['"]);/,
        "import { loadPNG as loadPNGWithBitmap } from $1;\nconst loadPNG = url => loadPNGWithBitmap(url, { bitmap: false });",
        "scene PNG import",
      );
      // The approximate fork lists the Pyramid shell only. Its four room
      // pools use Crypt images, scanned with the Pyramid callback table.
      const hash = createHash('sha256').update(code.replace(/\r\n/g, '\n')).digest('hex');
      if (hash !== '69e13ffdac37ef0f5d44b247c24c811c77c57e4b2c39f6021fed7c178f632770')
        throw new Error(`Review changed Telescope Pyramid rooms: ${id}`);
      const { extras: _shell, ...rooms } = PYRAMID_SCENES;
      const offsets = Object.entries(PIXEL_SCENE_LIST_OFFSETS.pyramid).map(([name, [x, y]]) =>
        `if (scene_list === pyramidRooms.${name}) { x += ${x}; y += ${y}; }`).join('\n');
      replaceExpected(/getBiomeAlias\(biome\)/,
        "(biome === 'pyramid' && scene.dir ? scene.dir : getBiomeAlias(biome))", 'Pyramid room folder');
      // pyramid.lua adjusts the callback position before the scene roll.
      replaceExpected(/export function loadRandomPixelScene\([^\n]*\) \{/,
        `$&\n    if (biomeName === 'pyramid') { ${offsets} }`, 'Pyramid room placement');
      source += `\nconst pyramidRooms = ${JSON.stringify(rooms)};
Object.assign(PIXEL_SCENE_BIOME_MAP.pyramid, pyramidRooms);\n`;
    }
    if (/import\(['"]\.\/gl\/material_atlas\.js['"]\)/.test(source)) {
      // This import MUST stay dynamic. utils -> pixel_scene_generation ->
      // material_atlas -> potion_config otherwise forms a static cycle, and
      // the atlas iterates MATERIAL_DATA before its top-level await completes.
      // Load the atlas and band selector through one feature entry. Their
      // underlying modules are also static dependencies of terrain rendering;
      // separate dynamic imports cannot split them into independent chunks.
      const entry = resolve(
        import.meta.dirname,
        "../src/telescope/scene-texture-entry.ts",
      );
      replaceExpected(
        /const \[atlas, bands\] = await Promise\.all\(\[\s*import\(['"]\.\/gl\/material_atlas\.js['"]\),\s*import\(['"]\.\/engine_resolve\/band_select\.js['"]\),?\s*\]\);/,
        `const { atlas, bands } = await import(${JSON.stringify(entry)});`,
        "scene texture imports",
      );
    }
  }
  if (id.endsWith("/icon_sheets.js")) {
    // Vite cannot resolve upstream's table-driven URL at build time. Literal
    // imports ensure the sprite sheets ship with the tooltip module.
    source = ["perk", "spell"].map((name) =>
      `import __${name}Sheet from ${JSON.stringify(resolve(dirname(id), `../data/${name}_sprites.sheet.png`) + "?url")};`,
    ).join("\n") + "\n" + source.replace(
      'new URL(`../${sheet.url}`, import.meta.url).href',
      '({ perk_sprites: __perkSheet, spell_sprites: __spellSheet })[folder]',
    );
  }
  const result = await transform(source, {
    sourcefile: id,
    format: "esm",
    define: { process: "undefined" },
    treeShaking: true,
    minifySyntax: true,
    sourcemap: true,
  });
  if (/import\s*\(['"]node:/.test(result.code)) {
    throw new Error(
      `Unpruned Node-only import in telescope browser module: ${id}`,
    );
  }
  return { code: result.code, map: result.map };
}

// Share the allowlist with Vite's native hook filter. A transform registered
// only inside the plugin would otherwise be silently skipped in production.
const browserModules = [
  'image_processing', 'translations', 'png_sanitizer', 'utils', 'pixel_scene_generation', 'edge_decals',
  'icon_sheets', 'biome_hacks', 'stbhw', 'tile_generator', 'pathfinding', 'gl/terrain_renderer', 'gl/terrain_resources', 'gl/material_atlas',
  'engine_resolve/lattice_builder', 'engine_resolve/bitmap_caves', 'gl/engine_resources', 'nolla_prng', 'spawn_functions', 'gun_generation', 'spell_generator',
];
const separator = String.raw`[/\\]`;
export const telescopeBrowserFilter = new RegExp(separator + '(?:' +
  browserModules.map(name => name.replaceAll('/', separator)).join('|') + ')\\.js$');

/** Bind only the four network reads used by the headless painter. No global
 * fetch wrapper or mutation of HTMLImageElement.prototype is necessary. */
export function bindTerrainAssets(code: string, id: string) {
  if (!id.includes('/noita-telescope-vm/js/')) return code;
  const reads = id.endsWith('/gl/material_atlas.js') ? [
    ["fetch('../data/material_atlas.json')", 'material_atlas.json'],
    ["fetch('../data/material_atlas.bin')", 'material_atlas.bin'],
  ] : id.endsWith('/edge_decals.js') ? [
    ["fetch(new URL('../data/edge_atlas.bin', import.meta.url))", 'edge_atlas.bin'],
  ] : id.endsWith('/pixel_scene_generation.js') ? [
    ['fetch(PIXEL_SCENE_META_URL)', 'pixel_scene_meta.json'],
  ] : undefined;
  if (!reads) return code;
  for (const [read, name] of reads) {
    if (code.split(read).length !== 2) throw new Error('Review changed terrain input ' + name);
    code = code.replace(read, "fetchWorldAsset('../data/" + name + "')");
  }
  const reader = resolve(import.meta.dirname, '../src/worldgen/terrain-assets.ts');
  return 'import { fetchWorldAsset } from ' + JSON.stringify(reader) + ';\n' + code;
}

export function telescopeBrowserPlugin(directories: string[]): Plugin {
  let production = false;
  const files = new Set(
    directories.flatMap((dir) =>
      browserModules.map(
        (name) => resolve(dir, name + '.js').replace(/\\/g, "/"),
      ),
    ),
  );
  return {
    name: "telescope-browser-entrypoints",
    enforce: "pre",
    configResolved(config) { production = config.command === 'build'; },
    async transform(code, id) {
      id = id.replaceAll("\\", "/");
      if (!files.has(id)) return null;
      if (id.endsWith('/nolla_prng.js')) {
        // Both forks and the map use one constructor per bundle. Keep the
        // transformed upstream class in browserTelescopeSource for parity tests.
        checkCoordinateGenerator(code, id);
        const generator = resolve(import.meta.dirname, '../src/worldgen/nolla.ts');
        return { code: `export { NollaPrng } from ${JSON.stringify(generator)};`, map: null };
      }
      code = bindTerrainAssets(code, id);
      if (production && id.endsWith('/noita-telescope-vm/js/gl/material_atlas.js')) {
        // Both page and worker imports refer to this exact, revisioned atlas.
        // Keep the original functions for other callers and custom atlases.
        const base = resolve(dirname(id), '../../data/material_atlas');
        this.addWatchFile(base + '.bin');
        this.addWatchFile(base + '.json');
        const [bytes, layout] = await Promise.all([readFile(base + '.bin'), readFile(base + '.json', 'utf8')]);
        const means = textureMeans(bytes, JSON.parse(layout));
        code = 'const nmMeans = ' + JSON.stringify(means) + ';\n' + code;
        for (const [kind, op] of [['RGB', '& 0xffffff'], ['Alpha', '>>> 24']]) {
          const hook = 'export function atlasEntryMean' + kind + '(atlas, entry) {';
          if (!code.includes(hook)) throw Error('Review changed material texture averages');
          code = code.replace(hook, hook + '\n    if (atlas && atlas === _atlas && nmMeans[entry - 1] !== undefined) return nmMeans[entry - 1] ' + op + ';');
        }
      }
      if (production && id.endsWith('/translations.js')) {
        const path = resolve(dirname(id), '../data/translations.csv');
        const original = /new URL\(['"]\.\.\/data\/translations\.csv['"],\s*import\.meta\.url\)/g;
        if (!original.test(code)) throw new Error(`Unknown telescope translation URL in ${id}`);
        this.addWatchFile(path);
        const reference = this.emitFile({ type: 'asset', name: 'translations-en.csv',
          source: compactTelescopeTranslations(await readFile(path, 'utf8')) });
        code = code.replace(original, `new URL(import.meta.ROLLUP_FILE_URL_${reference}, import.meta.url)`);
      }
      return browserTelescopeSource(code, id);
    },
  };
}
