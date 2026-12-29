import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { terrainShaderBitsPlugin } from '../build_scripts/vite-terrain-shaders';
import { retryVertex, singleEvaluation } from '../src/telescope/terrain-retry-shader';
import { terrainPointShader } from '../src/telescope/terrain-point-shader';
import { packedTerrainShader } from '../src/telescope/packed-terrain';
import { previewShader } from '../src/liquids/simulation/pages';
import { previewLighting } from '../src/liquids/simulation/preview-lighting';

async function shaderModule() {
  const plugin = terrainShaderBitsPlugin(resolve('lib/noita-telescope-vm/js')) as any;
  const source = plugin.load.call({ addWatchFile() {} }, plugin.resolveId('virtual:instant-terrain-shaders'));
  const prefix = 'const navigator = { userAgent: "Mozilla/5.0 (Windows NT 10.0) Firefox/145.0" };\n';
  const url = 'data:text/javascript;base64,' + Buffer.from(prefix + source).toString('base64');
  return await import(/* @vite-ignore */ url) as { TERRAIN_FS: string, TERRAIN_VS: string };
}

describe('direct terrain shader', () => {
  it('keeps one pixel per point and preserves material IDs before display edits', async () => {
    const base = singleEvaluation((await shaderModule()).TERRAIN_FS);
    const powder = previewShader(base), lit = previewShader(base, previewLighting);
    expect(powder).not.toContain('lightPreview');
    expect(lit).toContain('lightPreview');
    for (const source of [base, powder, lit]) {
      const { vertex, fragment } = terrainPointShader(source);
      expect(vertex).toContain('gl_PointSize = 1.0;');
      expect(vertex).not.toContain('gl_FragCoord');
      expect(vertex).toContain('floatBitsToUint(density)');
      expect(fragment).toContain('uintBitsToFloat(v_cell.x)');
      expect(fragment).toContain('int code = mat + 1;');
      if (source !== base) expect(fragment.indexOf('ivec2 localCell')).toBeGreaterThan(fragment.indexOf('int code = mat + 1;'));
    }
  });

  it('preserves the original camera, output modes and fragment sampler budget', async () => {
    const { TERRAIN_FS: source, TERRAIN_VS: vertex } = await shaderModule();
    // Exercise the actual generated source so an upstream edit cannot silently
    // leave a scalar lookup behind in the 2048px path.
    const packed = previewShader(packedTerrainShader(source));
    expect(packed).not.toContain('textureSize(u_latMatTex, 0)');
    expect(packed.match(/texelFetch\(u_(?:atlas|latMat|cov)Tex, packedCell\(i\), 0\)\[i & 3\]/g)).toHaveLength(3);
    expect(packed).toContain('ivec2 localCell');
    const shader = singleEvaluation(source);
    const budget = (s: string) => (s.match(/uniform\s+(?:\w+p\s+)?[iu]?sampler2D\s+/g) || []).length;
    expect(budget(shader)).toBe(16);
    expect(budget(shader)).toBe(budget(source));
    expect(shader).not.toContain('u_fgTex');
    expect(shader).not.toContain('pass < 5');
    expect(shader).not.toContain('grassProbe');
    expect(shader).toContain('prepareEdges(w);');
    expect(shader).not.toContain('engProbe(');
    expect(shader).toContain('ivec2(floor(warpedWorld)) >> 9');
    expect(shader).toContain('ivec2(warpedWorld) >> 9');
    expect(shader).toContain('if (u_retryBake) w = ivec2(gl_FragCoord.xy) + v_retry.xy;');
    expect(shader).toContain('flat in highp ivec3 v_retry;');
    expect(retryVertex(vertex)).toContain('flat out highp ivec3 v_retry;');
    const entry = source.indexOf('void main() {');
    const sub = 'g_sub = off - floor(off);';
    const tail = 'if (mat == 0 && u_verticalPlane == 0 && u_liquidRow > 0) {';
    expect(entry).toBeGreaterThan(0);
    expect(source.indexOf(sub)).toBeGreaterThan(entry);
    expect(source.indexOf(tail)).toBeGreaterThan(source.indexOf(sub));
    expect(shader).toContain(source.slice(entry, source.indexOf(sub) + sub.length));
    const colour = source.lastIndexOf('if (mat >= 0) {');
    expect(colour).toBeGreaterThan(source.indexOf(tail));
    expect(shader).toContain(source.slice(source.indexOf(tail), colour));
    expect(shader).toContain('if (mat == 0) return;');
    expect(shader).toContain('if (mat > 0) entry = engMaterialEntry(mat);');
    expect(shader).toContain('else entry = resolveOverlay(w, wFold);');
    expect(shader.match(/materialTexel\(int\(entry\), w, outColor\)/g)).toHaveLength(1);
  });

  it('retains the material and coverage rounding boundaries found by the GPU comparison', async () => {
    const { TERRAIN_FS: source } = await shaderModule();
    const shader = singleEvaluation(source);
    expect(shader).toContain('floatBitsToUint(v) ^ (uint(u_retryLiquidStart) >> 31)');
    for (const key of ['SCALAR', 'V0', 'V1', 'V2'])
      expect(shader).toContain('qaRound(base * PK_' + key + ')');
    // Changing the grouping across the addition of 0.1 changed material
    // IDs at (-237, -58), (-37182, 529) and (35322, 532) on seed 195331.
    for (const [axis, off] of [['x', 'z'], ['y', 'w']])
      expect(shader).toContain('qaRound(qaRound(w' + axis + ' * 0.05243442) * t3p.' + axis + ' + 0.1) + t3p.' + off);
    // Reassociating the final products of fade5 moved the material near
    // (-3179, 377) across a 0.95 threshold on Windows Firefox.
    expect(shader).toContain('a = a + 10.0; a = qaRound(a * t);');
    const chromium = singleEvaluation(source, true);
    const points = terrainPointShader(previewShader(chromium));
    expect(points.vertex).toContain('qaRound(M1 * y)');
    expect(points.fragment).toContain('ivec2 localCell');
    expect(chromium).toContain('qaRound(M1 * y)');
    expect(chromium).toContain('float n1 = qaRound(csCorner(x1, y1,');
    expect(chromium).toContain('dmid = qaRound(qaRound(qaRound(qaRound((edge.y * e3 + edge.x * e7)');
    expect(shader).not.toContain('qaRound(M1 * y)');
  });

  it('rejects an unrecognized source before attempting the alternative link', async () => {
    const { TERRAIN_FS: source } = await shaderModule();
    expect(() => singleEvaluation(source.replace('base * PK_SCALAR', 'PK_SCALAR * base'))).toThrow();
    expect(() => singleEvaluation(source.replace('if (pass == 0)', 'if (0 == pass)'))).toThrow();
    expect(() => singleEvaluation(source.replace('BAND = 42', 'BAND = 43'))).toThrow();
    expect(() => singleEvaluation(source + '\nfloat duplicate = base * PK_V0;')).toThrow();
  });
});
