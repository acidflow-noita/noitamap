import { drawTerrainRect } from './terrain-point-draw';

// Check the linked program itself. Different GPU compilers may still
// choose different floating-point contractions after removing the loop.
// Recheck on context restoration. No adapter identity or persistent state.
const checked = new WeakSet<WebGLProgram>();

// Coordinates, lower bound (inclusive), upper bound (exclusive). These
// bands separate the original program from known bad optimizations.
// Row zero exercises the full-coverage Wang material density. Rows 1–3
// isolate the material noise before the second octave or depth weighting.
const witnesses = [
  [-3179, 377, 0.95, 0.95001],
  [-237, -58, 0.1021761, 0.1021772],
  [-37182, 529, -0.55350, -0.55330],
  [35322, 532, -0.34529, -0.34525],
  // Four octaves and a cave boundary. Chromium can round a density
  // from just below -0.25 to exactly -0.25, changing the rock.
  [-50565, 23825, -0.25, 3.5],
  [-46209, 23411, -32, -0.25],
  [-14818, 20402, -32, -0.25],
  [-6734, 37588, -32, -0.25],
] as const;

type ProbeRenderer = {
  gl: WebGL2RenderingContext;
  uniforms: Record<string, WebGLUniformLocation | null>;
  program: WebGLProgram;
  chromiumTerrain?: boolean;
  begin(w: number, h: number, zoom: number, edge: boolean, material: boolean, engine: boolean): void;
};

/** Run only during initial resource setup, immediately before the normal
 * support bake. Its next begin() rebinds every ordinary terrain input. */
export function checkTerrainArithmetic(renderer: ProbeRenderer) {
  const { gl, program, uniforms: u } = renderer;
  if (checked.has(program)) return;
  const count = renderer.chromiumTerrain ? witnesses.length : 4;
  const chunks = new Uint16Array(count * 2);
  const table = new Float32Array(count * 54 * 4);
  for (let i = 0; i < count; i++) {
    const base = i * 54 * 4;
    chunks[2 * i] = i === 0 ? 256 : i;
    table.set([-32, 32, 1, 0, witnesses[i][2], witnesses[i][3], 0, 0, 54 + i], base);
    if (i >= 4) {
      table.set([0, -1024, 1024, 0, 0, 0, 0, 0,
        0.871429, 0.642857, 0, 0, 1, 1, 0, 0,
        9, 0.057143, 2, 5, 1, 1, -1, 0], base + 48 * 4);
      continue;
    }
    table.set([0, -10000, -9999, 0, 0, 0, 0, 0, 0, 1, 0, 3,
      0.9999, 0.9999, 0, 0, 0, 0, 0, 5], base + 48 * 4);
  }

  const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  const rb = gl.getParameter(gl.RENDERBUFFER_BINDING);
  const viewport: Int32Array = gl.getParameter(gl.VIEWPORT);
  const clipped = gl.isEnabled(gl.SCISSOR_TEST);
  const textures: WebGLTexture[] = [];
  const fb = gl.createFramebuffer();
  const color = gl.createRenderbuffer();
  let begun = false;
  function bind(name: string, format: number, external: number, type: number,
    width: number, height: number, data: Uint16Array | Float32Array) {
    if (!u[name]) throw Error('Terrain check sampler unavailable');
    const tex = gl.createTexture();
    if (!tex) throw Error('Terrain check texture unavailable');
    textures.push(tex);
    gl.activeTexture(gl.TEXTURE0 + gl.getUniform(program, u[name]));
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, external, type, data);
  }
  try {
    if (!fb || !color) throw Error('Terrain check target unavailable');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, count, 1);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw Error('Terrain check target incomplete');
    if (clipped) gl.disable(gl.SCISSOR_TEST);
    renderer.begin(1, 1, 1, true, false, true);
    begun = true;
    bind('u_engTableTex', gl.RGBA32F, gl.RGBA, gl.FLOAT, 54, count, table);
    bind('u_engChunkTex', gl.R16UI, gl.RED_INTEGER, gl.UNSIGNED_SHORT, 2, count, chunks);
    bind('u_covTex', gl.R32F, gl.RED, gl.FLOAT, 1, 1, new Float32Array([1]));
    bind('u_latMatTex', gl.R16UI, gl.RED_INTEGER, gl.UNSIGNED_SHORT, 1, 1, new Uint16Array([1]));
    gl.uniform1i(u.u_mapWidth, 1);
    gl.uniform1i(u.u_maxRow, count - 1);
    gl.uniform1i(u.u_verticalPlane, 0);
    gl.uniform1i(u.u_liquidRow, 0);
    gl.uniform1i(u.u_materialIdOut, 1);
    gl.uniform1i(u.u_liquidMaskOut, 0);
    gl.uniform2f(u.u_originFrac, 0, 0);
    for (let i = 0; i < count; i++) {
      const [x, y] = witnesses[i];
      gl.uniform1i(u.u_baseY, i * 512 - y);
      gl.uniform2i(u.u_vpOrigin, i, 0);
      gl.uniform2i(u.u_originInt, x, y);
      drawTerrainRect(gl, u.u_pointRect, i, 0, 1, 1);
    }
    const bytes = new Uint8Array(4 * count);
    gl.readPixels(0, 0, count, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    if (gl.getError() || gl.isContextLost()) throw Error('Terrain arithmetic readback failed');
    for (let i = 0; i < count; i++) {
      const p = 4 * i;
      if (bytes[p] !== 55 + i || bytes[p + 1] || bytes[p + 2] || bytes[p + 3] !== 255)
        throw Error('Terrain arithmetic check failed');
    }
    checked.add(program);
  } catch (error) {
    // The caller checked GL immediately before this isolated setup.
    // An allocation failure here must not poison the ordinary fallback.
    if (!gl.isContextLost()) gl.getError();
    throw error;
  } finally {
    if (begun) {
      gl.uniform1i(u.u_materialIdOut, 0);
      gl.uniform2i(u.u_vpOrigin, 0, 0);
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    if (clipped) gl.enable(gl.SCISSOR_TEST);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteFramebuffer(fb);
    gl.deleteRenderbuffer(color);
  }
}
