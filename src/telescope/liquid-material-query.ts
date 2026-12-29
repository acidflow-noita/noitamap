import type { VerticalPlane } from './terrain-policy';
// Three vertical strips of eight 256px tiles. At most 6 MiB per opening read.
export const OPENING_MATERIAL_BLOCKS = 24;
export interface LiquidMaterialRect { x0: number; y0: number; w: number; h: number }

/** Read native material IDs for the opening view and newly exposed blocks.
 * An installed animation never needs a per-frame material query. */
export function queryLiquidMaterials(renderer: any, resources: { setPlane(plane: VerticalPlane): void },
  rects: readonly LiquidMaterialRect[], plane: VerticalPlane): Promise<Uint8Array[] | null> {
  if (![-1, 0, 1].includes(plane) || !rects.length || rects.length > (renderer.uniforms?.u_previewBounds ? OPENING_MATERIAL_BLOCKS : 2) || rects.some(rect =>
    ![rect.x0, rect.y0, rect.w, rect.h].every(Number.isSafeInteger) ||
    Math.abs(rect.x0) > 0x3fffffff || Math.abs(rect.y0) > 0x3fffffff || rect.w < 1 || rect.h < 1 || rect.w > 256 || rect.h > 256 ||
    rect.w !== rects[0].w || rect.h !== rects[0].h)) throw new Error('Invalid liquid material query');
  if (!renderer.engineReady || renderer.contextLost) return Promise.resolve(null);
  if (renderer.uniforms?.u_retryTex)
    for (const rect of rects) renderer.ensureTerrainSpan(rect.x0, rect.w);
  resources.setPlane(plane);
  const gl: WebGL2RenderingContext = renderer.gl;
  gl.useProgram(renderer.program);
  const uniform = gl.getUniformLocation(renderer.program, 'u_liquidMaskOut');
  if (uniform === null) return Promise.resolve(null);
  gl.uniform1i(uniform, 1);
  try { return renderer.resolveMaterialTiles(rects); }
  finally { gl.uniform1i(uniform, 0); }
}
