import { createHash } from 'node:crypto';

/**
 * The WebGL driver inlines every call. Sharing the noise, band and atlas
 * lookups keeps them from being repeated inside the retry loop. Keep the
 * scalar arithmetic order at contour thresholds. The original shader
 * remains available to the native pixel-comparison tests.
 */
export function compactTerrainProgram(source: string) {
  function change(before: string | RegExp, after: string, expected = 1) {
    const matches = typeof before === 'string'
      ? source.split(before).length - 1 : [...source.matchAll(before)].length;
    if (matches !== expected) throw Error('Review changed terrain shader rule: ' + before);
    source = source.replaceAll(before, after);
  }
  function block(start: string, end: string, hash: string, replacement: string) {
    const from = source.indexOf(start), to = source.indexOf(end, from);
    if (from < 0 || to < 0 || createHash('sha256').update(source.slice(from, to)).digest('hex') !== hash)
      throw Error('Review changed terrain shader block: ' + start);
    source = source.slice(0, from) + replacement + source.slice(to);
  }

  // One coverage/material fetch per adjacent pair. Both edge modes need
  // just the center, two axes and one extra neighbor. In the material test
  // the second diagonal always shares one axis with the first.
  block('float engBilinear(', '// BiomeMaterials_ComputeMaterialNoiseDensity',
    '1d95788b8db17ad1bfc179fd928551e79b1c2d35cf455e284f5574657d73d2b0',
    `float sampleCoverage(vec2 c, int kind) {
    vec2 p = kind == 1 || kind == 2 ? c + 0.5 : c;
    ivec2 a = ivec2(floor(p));
    vec2 f = p - vec2(a);
    int dx = f.x >= 0.5 ? 1 : -1;
    int dy = f.y >= 0.5 ? 1 : -1;
    int d = 1.0 - f.x >= f.y ? -1 : 1;
    if (kind == 2) {
        dx = f.x >= f.y ? 1 : -1;
        dy = -dx;
    } else if (kind != 1) {
        dx = 1; dy = 1;
    }
    vec2 z = pairAt(a.x, a.y);
    if ((kind == 1 || kind == 2) && z.x > 0.5) return 1.0;
    vec2 x = pairAt(a.x + dx, a.y);
    vec2 y = pairAt(a.x, a.y + dy);
    int bx = kind == 2 ? (d == dx ? 0 : d) : dx;
    int by = kind == 2 ? (d == dy ? 0 : d) : dy;
    vec2 t = pairAt(a.x + bx, a.y + by);
    if (kind == 1) {
        bool alongX = f.x >= f.y ? 1.0 - f.x <= f.y : 1.0 - f.x > f.y;
        if ((alongX ? x.x : y.x) >= 0.5) return 1.0;
        return t.x >= 0.5 && (x.x >= 0.5 || y.x >= 0.5) ? 1.0 : 0.0;
    }
    if (kind == 2) {
        bool matchX = x.x >= 0.5 && x.y == z.y;
        bool matchY = y.x >= 0.5 && y.y == z.y;
        return (matchX && matchY) || ((d == dx ? matchX : matchY) && t.x >= 0.5 && t.y == z.y) ? 1.0 : 0.0;
    }
    float u = sstep2(f.x);
    float bottom = (x.x - z.x) * u + z.x;
    float top = (t.x - y.x) * u + y.x;
    return (top - bottom) * sstep2(f.y) + bottom;
}
`);
  change('stype == 1 ? engCoverageEdge(c) : stype == 2 ? engMaterialEdge(c) : engBilinear(c)',
    'sampleCoverage(c, stype)');

  // Zero is air and positives are final materials. Only a negative result
  // needs the common band walk.
  change('int engTopo2(int slot, ivec2 w)', 'int engTopo2(int slot, ivec2 w, out float density)');
  change('int engTopo0(int slot, int physSlot, int leftSlot, ivec2 w)',
    'int engTopo0(int slot, int physSlot, int leftSlot, ivec2 w, out float density)');
  change('return engBandSelect(slot, w, engMatNoiseDensity(w, cov));',
    'density = engMatNoiseDensity(w, cov); return -1;');
  change('return engBandSelect(slot, w, engEvalCaveMat(slot, physSlot, leftSlot, w));',
    'density = engEvalCaveMat(slot, physSlot, leftSlot, w); return -1;');
  change('if (mode == 1u) {', 'float density;\n                if (mode == 1u) {');
  change('mat = engTopo2(slot, w);', 'mat = engTopo2(slot, w, density);');
  change('mat = engTopo0(slot, physSlot, leftSlot, w);', 'mat = engTopo0(slot, physSlot, leftSlot, w, density);');
  change('if (mat < 0) mat = 0;', 'if (mat < 0) mat = max(0, engBandSelect(slot, w, density));');

  // The two carve rules hash the same four corners. Only their domain,
  // interpolation weights and final warp differ.
  block('float engCarveVN(', 'float engCarveBlend(',
    'f7f3c2f56b13b33936c54ff2afafdb04cf68c1905cb7e06ed4b83d15f74a01af',
    `float engCarveVN(float x, float y, bool smoothMode) {
    int ix = int(floor(x)), iy = int(floor(y));
    float fx = x - float(ix), fy = y - float(iy);
    float u = (3.0 - fx * 2.0) * (fx * fx);
    float v = (3.0 - fy * 2.0) * (fy * fy);
    if (!smoothMode) {
        float u0 = (ix & 1) == 0 ? u : fx, u1 = (ix & 1) == 0 ? fx : u;
        u = (u1 - u0) * fx + u0;
        float v0 = (iy & 1) == 0 ? v : fy, v1 = (iy & 1) == 0 ? fy : v;
        v = (v1 - v0) * fy + v0;
    }
    float n = float(iy) * 57.0 + float(ix);
    float h57 = engSinHash(n + 57.0), h58 = engSinHash(n + 58.0);
    float h0 = engSinHash(n), h1 = engSinHash(n + 1.0);
    float hTop = (h58 - h57) * u + h57;
    float hBot = (h1 - h0) * u + h0;
    return (hTop - hBot) * v + hBot;
}
`);
  block('float engCarveDensity(', 'const int ENG_TOPO0_COL',
    'dcdca033ecaf16eedd2fb288e051f5f60433371e332286f281c77caf4515fbf9',
    `float engCarveDensity(float wx, float wy, float density, bool smoothMode) {
    float vn = engCarveVN(wx * (smoothMode ? 0.02 : 0.025), wy * (smoothMode ? 0.021 : 0.025), smoothMode);
    float a = vn * 0.05 + 0.05;
    if (smoothMode) {
        float sx = cos(wx * 0.0009765625) * 1024.0 * 0.5 * 0.06 * a;
        float sy = sin(wy * 0.0009765625) * 1024.0 * 0.5 * 0.06 * a;
        return engCarveBlend(magicNoise(sx, sy), density);
    }
    float sx = a * ((wx * 0.5) * 0.02);
    float sy = ((wy * 0.5) * 0.02) * a;
    return engCarveBlend(carveSimplex(sx, sy), density);
}
`);
  change(/density = int\(t2p\.w\) == 3 \? engCarveDensity3\(wx, wy, density\)\s+: engCarveDensity\(wx, wy, density\);/g,
    'density = engCarveDensity(wx, wy, density, int(t2p.w) == 3);');

  // Evaluate the bottom and the one or four top octaves at a single
  // simplex call site. Only a seam pixel needs the left-slot iteration.
  block('    botY = magicNoise(sx, botB * t0.w)', '    return topNoise * t1.x',
    '27adf6bb601149bcd8adc8289c8fa9be7a959df259d60e76c9a3905fec38d635',
    `    float topNoise = 0.0;
    float x = sx, y = botB * t0.w, weight = 0.5;
    int count = edge == 2 ? 5 : 2;
    for (int k = 0; k < count; ++k) {
        float n = magicNoise(x, y);
        if (k == 0) { botY = n * t1.y + botB; y = topB * t0.w; }
        else if (edge != 2) { topNoise = n; }
        else {
            topNoise = topNoise + n * weight;
            float scale = k == 1 ? 2.02 : k == 2 ? 2.33 : 2.01;
            vec2 next = vec2((0.84147 * x) + (0.5403 * y), (0.5403 * x) + (-0.84147 * y)) * scale;
            x = next.x; y = next.y;
            weight *= 0.5;
        }
    }
    if (edge == 2) topNoise /= 0.9375;
`);
  block('    float botY;\n    float topY = engSurfaceTop', '    if (wy <= topY)',
    '256561ddd9c432d1d08e215793cd88bfff053920804aa27ff1f2e70809b4e5e6',
    `    int passes = wy <= 380.0 && subX < 42.0 ? 2 : 1;
    float botY = 0.0, topY = 0.0;
    for (int i = 0; i < passes; ++i) {
        int row = i == 0 ? base : leftSlot;
        float bottom;
        float top = engSurfaceTop(engTable(ENG_TOPO0_COL + 0, row), engTable(ENG_TOPO0_COL + 1, row), wx, bottom);
        if (i == 0) { topY = top; botY = bottom; }
        else {
            float f = 1.0 - subX / 41.0;
            topY = (top - topY) * f + topY;
            botY = (bottom - botY) * f + botY;
        }
    }
`);
  change('    vec4 t0 = engTable(ENG_TOPO0_COL + 0, base);\n    vec4 t1 = engTable(ENG_TOPO0_COL + 1, base);\n', '');

  // At most two edge neighbors and one diagonal can be reached. Original
  // left/up/right/down priority visits Y first only at the top right.
  block('        ivec2 probes[8];', '    if (skip) {',
    '682a096cb9c1bb0ce616e8528c5953ee66ff9101355f0a7a9759289559a175b6',
    `        int dx = sbx < BAND ? -1 : sbx > CHUNK - BAND ? 1 : 0;
        int dy = sby < BAND ? -1 : sby > CHUNK - BAND ? 1 : 0;
        bool firstY = dy == -1 && dx == 1;
        ivec2 p = o + (firstY ? ivec2(0, dy) : ivec2(dx, 0));
        ivec2 q = o + (firstY ? ivec2(dx, 0) : ivec2(0, dy));
        uvec4 col = chunkAt(p);
        if (all(equal(col.rgb, oc.rgb))) col = chunkAt(q);
        if (all(equal(col.rgb, oc.rgb))) col = chunkAt(o + ivec2(dx, dy));
        if (nearX || nearY) skip = all(equal(col.rgb, oc.rgb)) || (col.a & \${CHUNK_FLAG_NOISE_INELIGIBLE}u) != 0u;
    }
`);
  block('    if (subX < 42) engProbe', '    if (!hit || (engInfoAt',
    '54bc83985a101b517ae59d994b467be9ba8f08a20e7970add1da71d02569e91f',
    `    int dx = subX < 42 ? -1 : subX > 470 ? 1 : 0;
    int dy = subY < 42 ? -1 : subY > 470 ? 1 : 0;
    bool firstY = dy == -1 && dx == 1;
    engProbe(cx + (firstY ? 0 : dx), cy + (firstY ? dy : 0), oc, nc, npos, hit);
    if (!hit) engProbe(cx + (firstY ? dx : 0), cy + (firstY ? 0 : dy), oc, nc, npos, hit);
    if (!hit && dx != 0 && dy != 0) engProbe(cx + dx, cy + dy, oc, nc, npos, hit);
`);
  block('    bool adjEx = false;', '    ivec2 fpos;',
    '9912a3c0bab0d17fd59894ee80fdf073b56d288d81d7351647e7be66b6f34926',
    `    int dx = int(scx > CHUNK - BAND) - int(scx < BAND);
    int dy = int(scy > CHUNK - BAND) - int(scy < BAND);
    if ((dx != 0 && exceptionAt(unwob(wx + dx * CHUNK, wy))) ||
        (dy != 0 && exceptionAt(unwob(wx, wy + dy * CHUNK)))) {
        ignored = true; return;
    }
`);
  change('int dY = pmod(t - o, 2);', 'int dY = (t ^ o) & 1;');
  change('int dX = pmod(fdiv(t, 2) - fdiv(o, 2), 2);', 'int dX = ((t ^ o) >> 1) & 1;');
  change('pmod(x, 2) * 2 + pmod(y, 2)', '(x & 1) * 2 + (y & 1)');
  change('int px = pmod(x, 512);', 'int px = x & 511;');
  change('int py = pmod(y, 256);', 'int py = y & 255;');
  change(/int m12 = (noiseAt\([^;]+\)) % 12;/g, 'int m12 = int(uint($1) % 12u);', 3);

  // Clamp the compact support before multiplying. Sampling a zero-weight
  // corner cannot affect the other two and all three indices are in range.
  change(/int u2 = int\(d6\);[^]*?float dd =/g,
    'int u2 = int(floor(d6));\n    d7 = d7 + y;\n    int u1 = int(floor(d7));\n    float dd =');
  change(/float (dm|dmid|d8) = 0\.0;\s+float (d5b?|d3) = ([^;]*);\s+if \(\2 >= 0\.0\) \{/g,
    'float $1;\n    float $2 = max($3, 0.0);\n    {', 3);
  change('if (tt < 0.0) return 0.0;', 'tt = max(tt, 0.0);');

  // Both legacy fallback branches return an optional atlas entry. Resolve
  // the material filter once at the end of the fallback, after early exits.
  const fs = source.indexOf('export const TERRAIN_FS');
  const main = source.indexOf('void main() {', fs);
  const fallback = source.indexOf('    ivec2 pos;', main);
  const end = source.indexOf('\n}\n`', fallback);
  const body = source.slice(fallback, end);
  const filter = 'materialTexel(int(entry), w, outColor); return;';
  if (fs < 0 || main < 0 || fallback < 0 || end < 0 || body.split(filter).length !== 3)
    throw Error('Review changed terrain overlay shader');
  const overlay = body.replaceAll(filter, 'return entry;').replaceAll('return;', 'return 0u;');
  source = source.slice(0, main) + `uint resolveOverlay(ivec2 w, ivec2 wFold) {
${overlay}
    return 0u;
}
` + source.slice(main, fallback) + `    uint entry = resolveOverlay(w, wFold);
    if (entry != 0u) materialTexel(int(entry), w, outColor);` + source.slice(end);

  // Only compact GLSL. Other modules also import the generic filter helper.
  source = source.slice(0, fs) + source.slice(fs).replace(/\/\/[^\n]*/g, '').replace(/^[ \t]+/gm, '').replace(/\n+/g, '\n');

  // The 512-pixel grid repeats through negative world coordinates. A
  // signed shift rounds down and the low bits give a positive remainder.
  // Keep generic division for arbitrary texture dimensions and tile sizes.
  if (!source.includes('const int CHUNK = 512;') || !source.includes('const int TRUE_CHUNK_MODULUS = 70;'))
    throw Error('Review changed terrain chunk dimensions');
  change('int bits = -int(uint(a) >> 31);', 'int bits = a >> 31;', 2);
  change(/fdiv\(([^,;\n]+), CHUNK\)/g, '(($1) >> 9)', 17);
  change(/pmod\(([^,;\n]+), CHUNK\)/g, '(($1) & 511)', 12);
  // Reducing modulo an even width never changes the parity bit.
  change('parity(pmod(((sx) >> 9), TRUE_CHUNK_MODULUS),', 'parity(((sx) >> 9),');
  return source;
}
