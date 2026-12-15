import { ELEVATOR_AIR_FLAG } from "../src/telescope/terrain-elevator.ts";
import { pairStripeShift, pairTextureWidth } from '../src/telescope/terrain-upload-codec.ts';
import { PLANT_ROW_SHIFT } from "../src/telescope/plant-table.ts";
import { COLLAPSED_MINES_SLOT, GRASS_ID, SAND_STATIC_ID, SOIL_ID } from "../src/telescope/mine-grass.ts";
import { SHORE_DONOR_FLAG, WATER_SHORE_FLAG } from "../src/telescope/water-shore.ts";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import type { Plugin } from "vite";

/** Exact float32 values read from Noita's RarePolka hash implementation.
 * The upstream shader's decimal constants differ by hundreds of float ULPs;
 * multiplying by a ~5e8 hash base moves entire rare-material patches.
 * Keep the bits, rather than another rounded decimal transcription.
 * PK_SCALAR/PK_V0: .rdata 0105342c/01053430; PK_V1/PK_V2: immediates
 * at 0086fe8f/0086fe99; PK_INV71: .rdata 01053470. */
export const POLKA_FLOAT_BITS = {
  PK_INV71: 0x3c66c2b4,
  PK_SCALAR: 0x3a84cd4e,
  PK_V0: 0x3a89ce48,
  PK_V1: 0x3acbdc41,
  PK_V2: 0x3aa32fcf,
} as const;

/** Float32 encodings of BiomeNodeLookupCoord's actual coefficients.
 * Ghidra-MCP and the executable's .rdata agree: warp X/Y are the doubles
 * 0.13715 / 0.13717 at 010538c0 / 010538c8, and F2 is float(1/9)
 * widened to double at 010538b0. Upstream transcribed different values.
 * The game multiplies in double before converting to float; correcting these
 * constants does not make GLSL's float-only multiplication bit-identical. */
export const TOPOLOGY_WARP_FLOAT_BITS = {
  ENG_WARP_CX: 0x3e0c710d,
  ENG_WARP_CY: 0x3e0c764b,
  ENG_F2: 0x3de38e39,
} as const;

function replaceSurfaceRule(source: string, before: string, after: string) {
  if (source.includes(after)) return source;
  if (source.split(before).length !== 2) throw new Error('Review changed Telescope surface rule: ' + before);
  return source.replace(before, after);
}

/** Noita 9dbd52c, BiomeChunk_EvalSurfaceLine at 0x0087eaf0. Mode 2 runs
 * the top coordinates through float32 four-octave simplex (0x009296d0).
 * The bottom still uses the double-precision simplex call shared with mode 1. */
export function correctSurfaceResolver(source: string) {
  return replaceSurfaceRule(source,
    "if (cfg.edge === 2) throw new Error('topo0: mGradientAddNoise=2 (FBM top) not ported');\n\tconst topY = ComputeMagicValueFromDoubles(sx, topBase * cfg.freq) * cfg.low + topBase;",
    `const topNoise = cfg.edge === 2
        ? fbm4(F(sx), F(topBase * cfg.freq), ComputeMagicValueFromDoubles)
        : ComputeMagicValueFromDoubles(sx, topBase * cfg.freq);
    const topY = topNoise * cfg.low + topBase;`);
}

export function enableHills2MaterialField(source: string) {
  // Hills2 (0x33e311) uses the known hills material bands and bitmap grid.
  // The missing edge-2 height rule was the reason its table entry was disabled.
  const prefix = '{"color":3400465,"topo":0,"supported":';
  return replaceSurfaceRule(source, prefix + 'false,', prefix + 'true,');
}

/** CellNoise_EvaluateCaveBoundary (0x87e949) truncates the shifted pixel
 * center before its physical chunk and surface-blend lookups. At negative
 * coordinates this differs by one pixel from the biome wobble's lookup. */
export function correctSurfaceMaterialField(source: string) {
  source = replaceSurfaceRule(source, 'const sx = x + mapWidth * 256;',
    'const sx = Math.trunc(x + centerPx + 0.5);');
  return replaceSurfaceRule(source, '(y + 7168) >> 9', 'Math.trunc(y + 7168 + 0.5) >> 9');
}

type EdgeMaterial = {
  id: string; liquid_static: boolean; liquid_sand: boolean;
  liquid_sticks_to_ceiling: number; liquid_sand_never_box2d: boolean;
};

/** Both native painters age a fresh cell before comparing edge types
 * (0x881e70, 0x73b9ce). CLiquidCell includes its sand flag and settled
 * state in that comparison (0x70d1be, 0x70b160). Sticky soil thus has
 * the same edge class as rock_static; static water is a different class. */
export function correctEdgeMaterialTypes(source: string, materials: EdgeMaterial[]): string {
  const keys = '["air","static","sand","liquid","solid","gas","fire"]';
  const keyLine = 'export const MATERIAL_TYPE_KEYS = ' + keys + ';';
  const table = /^export const MATERIAL_TYPE_BY_NAME = (\{[^\n]+\});$/m;
  const match = source.match(table);
  if (!source.includes(keyLine) || !match) throw new Error('Review changed Telescope edge material types');
  const types: Record<string, number> = JSON.parse(match[1]);
  const byName = new Map(materials.map(material => [material.id, material]));
  const classes: string[] = JSON.parse(keys);
  const staticLiquid = classes.push('static-liquid') - 1;
  const looseSand = classes.push('sand-never-box2d') - 1;
  for (const [name, type] of Object.entries(types)) {
    if (type < 1 || type > 3) continue;
    const cell = byName.get(name);
    if (!cell) throw new Error('Missing material properties for ' + name);
    if (cell.liquid_static || cell.liquid_sticks_to_ceiling) types[name] = cell.liquid_sand ? 1 : staticLiquid;
    else if (cell.liquid_sand && cell.liquid_sand_never_box2d) types[name] = looseSand;
  }
  return source.replace(keyLine, 'export const MATERIAL_TYPE_KEYS = ' + JSON.stringify(classes) + ';')
    .replace(table, 'export const MATERIAL_TYPE_BY_NAME = ' + JSON.stringify(types) + ';');
}

/** Both output modes resolve exactly the same material. Keep one call site
 * for the large topology/noise tree so drivers need not compile it twice. */
export function shareTerrainMaterialResolve(source: string): string {
  const marker = '        // Noitamap: resolve once for color and material-id output.';
  if (source.includes(marker)) return source;
  const start = source.indexOf('        // Material-id output (edge-decal tiles, terrain_renderer.js');
  const end = source.indexOf('    }\n\n    ivec2 pos;', start);
  if (start < 0 || end < 0) throw new Error('Review changed Telescope material resolve');
  const original = source.slice(start, end);
  if (createHash('sha256').update(original.replace(/\r\n/g, '\n')).digest('hex') !==
      '27d5e2abc50e8ce427644cff925f7371f39cb0ba52b25dfbf2a40e9d63cb33ff')
    throw new Error('Review changed Telescope material resolve');
  return source.slice(0, start) + `${marker}
        int mat = -1;
        if ((info & 2048u) != 0u) {
            mat = 0;
        } else if (mode != 2u) {
            int slot = int(info & 0xffu);
            if (mode == 1u) {
                mat = engTopo2(slot, w);
            } else {
                int pcx = fdiv(w.x + u_centerPx, CHUNK);
                int pcy = fdiv(w.y + u_baseY, CHUNK);
                int physSlot = int(engInfoAt(pcx, pcy) & 0xffu);
                int leftSlot = int(engInfoAt(pcx - 1, pcy) & 0xffu);
                mat = engTopo0(slot, physSlot, leftSlot, w);
            }
            if (mat < 0) mat = 0;
        }
        if (u_materialIdOut) {
            int code = mat + 1;
            outColor = vec4(float(code & 0xff) / 255.0, float((code >> 8) & 0xff) / 255.0, 0.0, 1.0);
            return;
        }
        if (mat >= 0) {
            if (mat > 0) engMaterialColor(mat, w);
            return;
        }
` + source.slice(end);
}

/** Mirror the bake's narrow liquid/air correction, without a CPU readback or
 * another texture unit. Legacy/bake renderers leave u_liquidRow at zero. */
export function levelTerrainLiquids(source: string): string {
  if (source.includes('uniform int u_liquidRow;')) return source;
  const replaceOnce = (before: string, after: string) => {
    if (source.split(before).length !== 2) throw new Error('Review changed terrain liquid integration');
    source = source.replace(before, after);
  };
  replaceOnce('uniform bool u_engineTerrain;', 'uniform bool u_engineTerrain;\nuniform int u_liquidRow;\nuniform bool u_liquidMaskOut;');
  replaceOnce('void main() {\n    // Screen pixel center', `
vec4 nmLiquidRecord(int index) {
    int width = textureSize(u_engTableTex, 0).x;
    if (width == 512) return engTable(index & 511, u_liquidRow + (index >> 9));
    return engTable(index % width, u_liquidRow + index / width);
}
vec4 nmLiquidChunk(ivec2 w) {
    int y = fdiv(w.y - u_verticalPlane * 24576 + u_baseY, CHUNK);
    if (y < 0 || y >= 48) return vec4(0.0);
    int x = pmod(fdiv(w.x + u_centerPx, CHUNK), u_mapWidth);
    return nmLiquidRecord(y * u_mapWidth + x);
}
bool nmLiquidOwned(ivec2 w) {
    return (int(nmLiquidChunk(w).z) & (1 << (u_verticalPlane + 1))) != 0;
}
ivec3 nmLiquidSurface(ivec2 w, out int plantRow) {
    plantRow = 0;
    if (u_liquidRow == 0 || (u_materialIdOut && !u_liquidMaskOut)) return ivec3(0);
    vec4 chunk = nmLiquidChunk(w);
    plantRow = int(chunk.z) >> ${PLANT_ROW_SHIFT};
    if ((int(chunk.z) & (1 << (u_verticalPlane + 1))) == 0) return ivec3(0);
    if ((int(chunk.w) & (1 << (pmod(w.y + u_baseY, CHUNK) / 32))) == 0) return ivec3(0);
    int x = pmod(w.x + u_centerPx, u_worldWidth) - u_centerPx;
    int y = w.y - u_verticalPlane * 24576;
    int reach = (int(chunk.z) & 255) >> 3;
    for (int n = 0; n < int(chunk.y); n++) {
        int record = int(chunk.x) + n * 2;
        ivec4 s = ivec4(nmLiquidRecord(record));
        if (x < s.x || x >= s.y) continue;
        int sourceY = int(nmLiquidRecord(record + 1).x);
        int bottom = max(s.z, sourceY) + reach;
        if (y >= min(s.z, sourceY) - reach && y < bottom)
            return ivec3(s.z + u_verticalPlane * 24576, s.w, bottom + u_verticalPlane * 24576);
    }
    return ivec3(0);
}

void main() {
    // Screen pixel center`);
  const start = source.indexOf('        // Noitamap: resolve once for color and material-id output.');
  const end = source.indexOf('        if (u_materialIdOut) {', start);
  if (start < 0 || end < 0) throw new Error('Review changed shared terrain material resolve');
  const resolve = source.slice(start, end);
  // Keep one topology call site. A leveled pool can sample its source below.
  // Only air in a covered Collapsed Mines chunk can probe the grass support.
  source = source.slice(0, start) + `        // Noitamap: resolve once for color and material-id output.
        ivec2 originalW = w;
        int plantRow;
        ivec3 liquid = nmLiquidSurface(w, plantRow);
        int mat = -1;
        bool mine = false;
        int grassProbe = 0;
        for (int pass = 0; pass < 5; pass++) {
            mat = -1;
            uint physicalInfo;
            uint info = engResolveCell(w, physicalInfo);
            if (pass == 0) {
                bool elevatorAir = u_verticalPlane == 1 && (physicalInfo & ${ELEVATOR_AIR_FLAG}u) != 0u;
                bool protectedWater = (physicalInfo & ${WATER_SHORE_FLAG}u) != 0u && (info & ${SHORE_DONOR_FLAG}u) == 0u;
                if (elevatorAir || protectedWater) {
                    if (u_materialIdOut) outColor = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);
                    return;
                }
                mine = (physicalInfo & 1023u) == ${256 + COLLAPSED_MINES_SLOT}u &&
                    u_verticalPlane == 0 && !u_materialIdOut;
            }
            uint mode = (info >> 8) & 3u;
${resolve.slice(resolve.indexOf('        if ((info & 2048u)')).trimEnd().replace(/^/gm, '    ')}
            if (grassProbe != 0) {
                if (grassProbe == 1) {
                    if (mat == ${SOIL_ID}) { mat = ${GRASS_ID}; break; }
                    if (mat != ${SAND_STATIC_ID}) { mat = 0; break; }
                    w.x--; // left of the support
                } else {
                    if (mat <= 0) { mat = 0; break; }
                    if (grassProbe == 3) { mat = ${GRASS_ID}; break; }
                    w.x += 2; // right of the support
                }
                grassProbe++;
                continue;
            }
            if (pass != 0) {
                // A failed pool fill leaves the original air available to grass.
                if (mat == liquid.y) break;
                w = originalW;
                mat = 0;
            } else if (mat != 0) {
                if (mat == liquid.y && w.y < liquid.x) mat = 0;
                break;
            } else if (liquid.y != 0 && w.y >= liquid.x && nmLiquidOwned(ivec2(w.x, liquid.z))) {
                w.y = liquid.z;
                continue;
            }
            if (!mine || (w.x & 511) == 0 || (w.x & 511) == 511 || (w.y & 511) == 511) break;
            grassProbe = 1;
            w.y++;
        }
        w = originalW;
        if (mat == 0 && u_verticalPlane == 0 && u_liquidRow > 0) {
            // The material ID pass skips the liquid lookup but still needs plants.
            int row = (u_materialIdOut && !u_liquidMaskOut) ? int(nmLiquidChunk(w).z) >> ${PLANT_ROW_SHIFT} : plantRow;
            int pw = fdiv(w.x + u_centerPx, u_worldWidth);
            if (row > 0 && abs(pw) <= 2) {
                ivec4 root = ivec4(engTable(pmod(w.x, CHUNK), row));
                int y = (root[abs(pw)] >> (pw > 0 ? 10 : 0)) & 1023;
                if (y == pmod(w.y, CHUNK) + 1) mat = root.w;
            }
        }
` + source.slice(end);
  return source;
}

export function correctTerrainShaderBits(source: string): string {
  source = replaceSurfaceRule(source,
    'return magicNoise(sx, topB * t0.w) * t1.x + topB;',
    `float topNoise = edge == 2 ? engFbm4(sx, topB * t0.w, 5) : magicNoise(sx, topB * t0.w);
    return topNoise * t1.x + topB;`);
  for (const [name, bits] of Object.entries({
    ...POLKA_FLOAT_BITS,
    ...TOPOLOGY_WARP_FLOAT_BITS,
  })) {
    const pattern = new RegExp(`const float ${name}\\s*=\\s*[^;]+;`, "g");
    const matches = source.match(pattern);
    if (matches?.length !== 1)
      throw new Error(
        `Review updated Telescope terrain shader: expected one ${name} constant`,
      );
    source = source.replace(
      pattern,
      `const float ${name} = uintBitsToFloat(0x${bits.toString(16)}u);`,
    );
  }
  // The native coverage lookup rounds (coordinate + 0.5) / 10 once.
  // Split the integer and fractional parts so a float32 reciprocal cannot
  // accumulate a world-position-dependent error, including at negative X/Y.
  source = replaceSurfaceRule(source, 'vec2 engLookupCoord(float scale, ivec2 w) {',
    `float engTenth(int coord) {
    int numerator = 2 * coord + 1;
    int magnitude = abs(numerator);
    float value = float(magnitude / 20) + float(magnitude % 20) / 20.0;
    return numerator < 0 ? -value : value;
}
vec2 engLookupCoord(float scale, ivec2 w) {`);
  source = replaceSurfaceRule(source, 'float gx = (X + 0.5) * 0.1;', 'float gx = engTenth(w.x + u_centerPx);');
  source = replaceSurfaceRule(source, 'float gy = (Y + 0.5) * 0.1;', 'float gy = engTenth(w.y + u_baseY);');
  // Each vertical plane reuses the main Wang lattice, with a broadcast biome
  // map. Translate chunk rows only. The coverage texture wraps its own 2,457
  // sample rows and uses the same absolute coordinates as the CPU resolver.
  if (!source.includes("uniform int u_verticalPlane;")) {
    const replaceOnce = (before: string, after: string) => {
      if (source.split(before).length !== 2)
        throw new Error(
          "Review updated Telescope terrain shader: vertical-plane integration changed",
        );
      source = source.replace(before, after);
    };
    replaceOnce(
      "uniform float u_surfacePhase;",
      "uniform int u_verticalPlane;\nuniform float u_surfacePhase;",
    );
    replaceOnce(
      "clamp(cy, 0, u_maxRow)), 0).r;",
      "clamp(cy - u_verticalPlane * 48, 0, u_maxRow)), 0).r;",
    );
  }
  // Both physical and displaced cell records are already fetched while
  // resolving the border. Return the record itself instead of reloading it.
  if (!source.includes('uint engResolveCell(')) {
    const start = source.indexOf('ivec2 engResolveCell(ivec2 w) {');
    const end = source.indexOf('\n}', start);
    const resolver = source.slice(start, end);
    if (start < 0 || end < start || resolver.split('return ivec2(cx, cy);').length !== 5)
      throw new Error('Review changed terrain cell lookup');
    const direct = resolver.replace('ivec2 engResolveCell(ivec2 w)', 'uint engResolveCell(ivec2 w, out uint physicalInfo)')
      .replace('if ((engInfoAt(cx, cy) & 1024u)', 'physicalInfo = engInfoAt(cx, cy);\n    if ((physicalInfo & 1024u)')
      .replaceAll('return ivec2(cx, cy);', 'return physicalInfo;');
    source = source.replace(resolver, replaceSurfaceRule(direct,
      'if ((engInfoAt(wCx, wCy) & 1024u) == 0u) return physicalInfo;\n    return ivec2(wCx, wCy);',
      'uint candidate = engInfoAt(wCx, wCy);\n    return (candidate & 1024u) == 0u ? physicalInfo : candidate;'));
    // The shared retry loop now resolves the first sample as well.
    const lookup = `        ivec2 cell = engResolveCell(w);
        uint info = engInfoAt(cell.x, cell.y);
        uint mode = (info >> 8) & 3u;
`;
    if (source.split(lookup).length !== 2) throw new Error('Review changed terrain chunk lookup');
    source = source.replace(lookup, '');
  }
  source = shareTerrainMaterialResolve(source);
  source = replaceSurfaceRule(source, 'float engDepthRatio(', `int engSurfacePixel(int shifted) {
    return shifted + int(shifted < 0);
}
float engDepthRatio(`);
  source = replaceSurfaceRule(source, 'float subX = float(pmod(w.x + u_centerPx, CHUNK));',
    'float subX = float(pmod(engSurfacePixel(w.x + u_centerPx), CHUNK));');
  source = replaceSurfaceRule(source, 'int pcx = fdiv(w.x + u_centerPx, CHUNK);',
    'int pcx = fdiv(engSurfacePixel(w.x + u_centerPx), CHUNK);');
  source = replaceSurfaceRule(source, 'int pcy = fdiv(w.y + u_baseY, CHUNK);',
    'int pcy = fdiv(engSurfacePixel(w.y + u_baseY), CHUNK);');
  return levelTerrainLiquids(source);
}

/** Divisors are positive. Flipping the bits of a negative input computes
 * -1-a without negating INT_MIN. Only unsigned values reach division.
 * Let the compiler fold constant divisors. Testing for powers of two here
 * expands every inlined call and slows first-use shader compilation. */
function compactTerrainCoordinates(source: string) {
  source = replaceSurfaceRule(source,
    'int pmod(int a, int b) { return a >= 0 ? a % b : b - 1 - ((-1 - a) % b); }',
    `int pmod(int a, int b) {
    int bits = a < 0 ? -1 : 0;
    return (int(uint(a ^ bits) % uint(b)) ^ bits) + (bits & b);
}`);
  source = replaceSurfaceRule(source,
    'int fdiv(int a, int b) { return a >= 0 ? a / b : -1 - ((-1 - a) / b); }',
    `int fdiv(int a, int b) {
    int bits = a < 0 ? -1 : 0;
    return int(uint(a ^ bits) / uint(b)) ^ bits;
}`);
  return replaceSurfaceRule(source,
    'return texelFetch(u_engChunkTex, ivec2(pmod(cx, u_mapWidth), clamp(cy - u_verticalPlane * 48, 0, u_maxRow)), 0).r;',
    `int xx = u_mapWidth == 70 ? pmod(cx, 70) : u_mapWidth == 64 ? (cx & 63) : pmod(cx, u_mapWidth);
    return texelFetch(u_engChunkTex, ivec2(xx, clamp(cy - u_verticalPlane * 48, 0, u_maxRow)), 0).r;`);
}

/** Each gradient component is -1, 0 or +1. Two bits per component let the
 * shader select a direction without indexing arrays in the noise loop. */
function packTerrainGradients(source: string) {
  const table = source.match(/const vec2 GRAD8\[8\] = vec2\[8\]\(([^;]+)\);/)?.[1] ?? '';
  const rows = [...table.matchAll(/vec2\((-?[01])\.,(-?[01])\.\)/g)];
  if (rows.length !== 8) throw new Error('Review changed terrain gradients');
  for (const axis of [0, 1]) {
    const edge = 'float(SIGNS[m12 * 4' + (axis ? ' + 1' : '') + '])';
    if (source.split(edge).length !== 4) throw new Error('Review changed edge gradients');
    // The generated module and standalone prewarm both supply EDGE_SIGNS.
    const signs = '${EDGE_SIGNS.reduce((bits, v, i) => i % 4 === ' + axis
      + ' ? bits | ((v + 1) << ((i >> 2) * 2)) : bits, 0)}';
    source = source.replaceAll(edge, `float(((${signs} >> (m12 * 2)) & 3) - 1)`);
    const bits = rows.reduce((value, row, i) => value | ((Number(row[axis + 1]) + 1) << (i * 2)), 0);
    for (const name of ['g00', 'g01', 'g10', 'g11'])
      source = replaceSurfaceRule(source, `GRAD8[${name}].${'xy'[axis]}`, `float(((${bits} >> (${name} * 2)) & 3) - 1)`);
  }
  return source;
}

/** Telescope spells out four copies of both simplex implementations. Drivers
 * inline them at every call site. The biome already provides the octave count,
 * so one loop can preserve the sample order, weights and float operations. */
export function compactTerrainNoise(source: string): string {
  source = packTerrainGradients(compactTerrainCoordinates(source));
  // The main world and its immediate neighbors need at most one wrap in
  // either direction. Retain the full modulus beyond those three worlds.
  const wrap = `ivec2 p = ivec2(x, y);
    p += s * ivec2(lessThan(p, ivec2(0)));
    p -= s * ivec2(greaterThanEqual(p, s));
    if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, s)))
        p = ivec2(pmod(x, s.x), pmod(y, s.y));`;
  // Dense, whole-world and per-stripe tables share the two samplers.
  // Wrap world coordinates before selecting the local palette.
  source = replaceSurfaceRule(source, `float covAt(int x, int y) {
    ivec2 s = textureSize(u_covTex, 0);
    return texelFetch(u_covTex, ivec2(pmod(x, s.x), pmod(y, s.y)), 0).r;
}
int latMatAt(int x, int y) {
    ivec2 s = textureSize(u_latMatTex, 0);
    return int(texelFetch(u_latMatTex, ivec2(pmod(x, s.x), pmod(y, s.y)), 0).r);
}`, `int pairRow(ivec2 p, int columns) {
    ivec2 tableSize = textureSize(u_covTex, 0);
    if (tableSize == ivec2(256, 2 * (((columns - 1) >> ${pairStripeShift}) + 1)))
        return (p.x >> ${pairStripeShift}) * 2;
    return tableSize == ivec2(${pairTextureWidth}, 2) ? 0 : -1;
}
float covAt(int x, int y) {
    ivec2 s = textureSize(u_latMatTex, 0);
    ${wrap}
    int row = pairRow(p, s.x);
    if (row >= 0) p = ivec2(int(texelFetch(u_latMatTex, p, 0).r), row);
    return texelFetch(u_covTex, p, 0).r;
}
int latMatAt(int x, int y) {
    ivec2 s = textureSize(u_latMatTex, 0);
    ${wrap}
    int i = int(texelFetch(u_latMatTex, p, 0).r);
    int row = pairRow(p, s.x);
    if (row >= 0) return int(texelFetch(u_covTex, ivec2(i, row + 1), 0).r);
    return i;
}`);
  const start = source.indexOf('float engFbm4(');
  const end = source.indexOf('// Sin-hash value noise', start);
  if (start < 0 || end < 0 || createHash('sha256').update(source.slice(start, end).replace(/\r\n/g, '\n')).digest('hex') !==
      'ed9fda5a3193301f18af40036d42bb3e266b3a859f9bcfb429afc70865568055')
    throw new Error('Review changed Telescope octave sampling');
  source = source.slice(0, start) + `float engOctaveNoise(float x, float y, int variant, int count) {
    const float M0 = 0.84147, M1 = 0.5403;
    float acc = 0.0, weight = 0.5;
    for (int octave = 0; octave < count; ++octave) {
        float noise = engBaseNoise(x, y, variant);
        if (count == 1) return noise;
        acc = acc + noise * weight;
        float scale = octave == 0 ? 2.02 : octave == 1 ? 2.33 : 2.01;
        vec2 next = vec2((M0 * x) + (M1 * y), (M1 * x) + (-M0 * y)) * scale;
        x = next.x;
        y = next.y;
        weight *= 0.5;
    }
    return acc / 0.9375;
}
` + source.slice(end);
  source = replaceSurfaceRule(source,
    'edge == 2 ? engFbm4(sx, topB * t0.w, 5) : magicNoise(sx, topB * t0.w)',
    'engOctaveNoise(sx, topB * t0.w, 5, edge == 2 ? 4 : 1)');
  source = replaceSurfaceRule(source,
    '(ifl & 1) != 0 ? engFbm4(msx, msy, inoise)\n                            : engBaseNoise(msx, msy, inoise)',
    'engOctaveNoise(msx, msy, inoise, (ifl & 1) != 0 ? 4 : 1)');
  return replaceSurfaceRule(source,
    'for (int b = 0; b < 8; b++) {\n        if (b >= nBands) break;',
    'for (int b = 0; b < min(nBands, 8); b++) {');
}

export function terrainShaderBitsPlugin(directory: string): Plugin {
  const path = resolve(directory, "gl/shaders.js").replace(/\\/g, "/");
  const resolver = resolve(directory, "engine_resolve/topo0_resolve.js").replace(/\\/g, "/");
  const materialField = resolve(directory, "engine_resolve/material_field.js").replace(/\\/g, "/");
  const table = resolve(directory, "engine_resolve/engine_data.js").replace(/\\/g, "/");
  const edges = resolve(directory, "engine_resolve/edge_data.js").replace(/\\/g, "/");
  const materials = resolve(directory, "../../../public/assets/full_materials.json");
  const standalone = "\0virtual:instant-terrain-shaders";
  return {
    name: "noita-exact-terrain-shader-constants",
    enforce: "pre",
    resolveId(id) {
      if (id === "virtual:instant-terrain-shaders") return standalone;
    },
    load(id) {
      if (id !== standalone) return null;
      return compactTerrainNoise(standaloneTerrainShaders(directory, (file) =>
        this.addWatchFile(file),
      ));
    },
    transform(source, id) {
      if (id === edges) {
        this.addWatchFile(materials);
        return { code: correctEdgeMaterialTypes(source, JSON.parse(readFileSync(materials, 'utf8'))), map: null };
      }
      if (id === resolver) return { code: correctSurfaceResolver(source), map: null };
      if (id === materialField) return { code: correctSurfaceMaterialField(source), map: null };
      if (id === table) return { code: enableHills2MaterialField(source), map: null };
      if (id !== path) return null;
      return { code: compactTerrainNoise(correctTerrainShaderBits(source)), map: null };
    },
  };
}

/** Shader imports normally transitively evaluate the generator and archive
 * loaders. Prewarm needs only their numeric constants. Copy these literals
 * from the pinned source at build time, never maintain a second coefficient
 * table and never execute the generator just to start shader compilation. */
export function standaloneTerrainShaders(
  directory: string,
  watch: (file: string) => void = () => {},
): string {
  const read = (file: string) => {
    watch(file);
    return readFileSync(file, "utf8");
  };
  const imports = /^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/gm;
  function literal(
    file: string,
    name: string,
    seen = new Set<string>(),
  ): string {
    const key = `${file}:${name}`;
    if (seen.has(key)) throw new Error(`Cyclic terrain shader constant ${key}`);
    seen.add(key);
    const source = read(file);
    const found = source.match(
      new RegExp(`export const ${name}\\s*=\\s*([^;]+);`),
    );
    if (found) {
      const value = found[1].trim();
      if (!/^(?:0x[0-9a-f]+|\d+|[\s,[\]()<>+\-])+$/i.test(value))
        throw new Error(
          `Terrain shader constant is no longer a numeric literal: ${key}`,
        );
      return value;
    }
    for (const match of source.matchAll(imports))
      if (
        match[1]
          .split(",")
          .map((item) => item.trim())
          .includes(name)
      )
        return literal(resolve(dirname(file), match[2]), name, seen);
    throw new Error(`Missing terrain shader constant ${key}`);
  }
  const file = resolve(directory, "gl/shaders.js");
  return correctTerrainShaderBits(read(file)).replace(
    imports,
    (_statement, names: string, relative: string) =>
      names
        .split(",")
        .map((name) => {
          name = name.trim();
          if (!/^\w+$/.test(name))
            throw new Error("Review changed shader imports");
          return `const ${name} = ${literal(resolve(dirname(file), relative), name)};`;
        })
        .join("\n"),
  );
}
