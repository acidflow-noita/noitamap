import { terrainPointShader } from "./terrain-point-shader";
import { retryVertex, singleEvaluation } from "./terrain-retry-shader";
import { materialPreview, settleMaterials } from '../liquids/simulation/mode';
import { previewShader } from '../liquids/simulation/pages';
import { TERRAIN_FS, TERRAIN_VS } from "virtual:instant-terrain-shaders";
import { linkTerrainProgram } from "./terrain-shader-program";

const pending = new WeakMap<object, Promise<void>>();

/** A discrete adapter preference is a hint, not a terrain requirement. Let
 * the browser choose its default adapter if the preferred one is unavailable. */
export function createTerrainWebGL2Context(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  preference: WebGLPowerPreference = "high-performance",
): WebGL2RenderingContext | null {
  const attributes: WebGLContextAttributes = {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: preference,
  };
  const gl = canvas.getContext(
    "webgl2",
    attributes,
  ) as WebGL2RenderingContext | null;
  return (
    gl ||
    (preference === "high-performance"
      ? (canvas.getContext("webgl2", {
          ...attributes,
          powerPreference: "default",
        }) as WebGL2RenderingContext | null)
      : null)
  );
}

function initializeTerrainContext(renderer: any): boolean {
  if (renderer.initContext()) return true;
  if (renderer.gl || typeof document === "undefined") return false;
  // The upstream renderer already tried high-performance and retains a failed
  // flag. Recover with a default-adapter context on its ordinary canvas path.
  const canvas = document.createElement("canvas");
  const gl = createTerrainWebGL2Context(canvas, "default");
  if (!gl) return false;
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    renderer.contextLost = true;
    renderer.textures = null;
    renderer.program = null;
  });
  canvas.addEventListener("webglcontextrestored", () => {
    renderer.contextLost = false;
    renderer.sourceKey = null;
  });
  renderer.canvas = canvas;
  renderer.gl = gl;
  renderer.contextLost = false;
  renderer.failed = null;
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  return true;
}

/** Compile/link the real program before seed work starts.
 * First-use driver specialization remains on the first real draw: dummy draws
 * measured two specializations and increased cold startup on Mesa. */
export function prewarmTerrainShader(renderer: any): Promise<void> {
  const existing = pending.get(renderer);
  if (existing) return existing;
  const warm = warmShader(renderer, renderer.directTerrain === true).finally(() => {
    // Keep only in-flight compilation. A restored context has no program and
    // must not reuse a resolved promise from the context it replaced.
    if (pending.get(renderer) === warm) pending.delete(renderer);
  });
  pending.set(renderer, warm);
  return warm;
}

async function warmShader(renderer: any, direct: boolean, allowPoints = true, edits = settleMaterials): Promise<void> {
  if (!initializeTerrainContext(renderer))
    throw new Error(renderer.failed || "WebGL2 unavailable");
  const gl = renderer.gl;
  if (renderer.program) return;
  const ua = globalThis.navigator?.userAgent ?? "";
  const chromium = /\bChrome\/\d/.test(ua);
  const maximum = renderer.terrainTextureLimit;
  const sparse = direct && /\bWindows NT\b/.test(ua) &&
    (chromium || /\bFirefox\/\d/.test(ua)) &&
    !/Android|iPhone|iPad|Mobile|Tablet|Windows Phone/i.test(ua) &&
    typeof gl.drawArraysInstanced === "function" &&
    (maximum ?? gl.getParameter(gl.MAX_TEXTURE_SIZE)) >= 4096;
  const started = performance.now();
  const program = gl.createProgram();
  let points = false;
  try {
    // We only arrive here on a new or restored context without a program.
    let vertex = sparse ? retryVertex(TERRAIN_VS) : TERRAIN_VS;
    let fragment = sparse ? singleEvaluation(TERRAIN_FS, chromium) : TERRAIN_FS;
    if (maximum >= 2048 && maximum < 4096) {
      const { packedTerrainShader } = await import('./packed-terrain');
      fragment = packedTerrainShader(fragment);
    }
    if (direct && edits) {
      // No async import, extra sampler or glow calculations for normal maps.
      const lighting = materialPreview === 'settled'
        ? (await import('../liquids/simulation/preview-lighting')).previewLighting : undefined;
      fragment = previewShader(fragment, lighting);
    }
    // Split only after applying this browser's density rounding rules.
    if (sparse && allowPoints) {
      points = true;
      ({ vertex, fragment } = terrainPointShader(fragment));
    }
    await linkTerrainProgram(gl, program, vertex, fragment, { initializeCanvas: true });
    const uniforms: Record<string, any> = {};
    for (const match of (sparse ? vertex + "\n" + fragment : fragment).matchAll(
      /uniform\s+(?:(?:highp|mediump|lowp)\s+)?\w+\s+(\w+)\s*;/g,
    ))
      if (!(match[1] in uniforms)) uniforms[match[1]] = gl.getUniformLocation(program, match[1]);
    if (points && !uniforms.u_pointRect) throw new Error("Terrain point uniform unavailable");
    const error = gl.getError();
    if (error)
      throw new Error(`Terrain shader warmup failed: 0x${error.toString(16)}`);
    if (sparse && !(uniforms.u_retryTex && uniforms.u_retryBake &&
        uniforms.u_retrySize && uniforms.u_retryLiquidStart))
      throw new Error("Terrain support uniforms unavailable");
    renderer.chromiumTerrain = sparse && chromium;
    renderer.program = program;
    renderer.uniforms = uniforms;
    renderer.shaderWarmupMs = performance.now() - started;
  } catch (error) {
    gl.deleteProgram(program);
    // Try the existing sparse triangle program first when the alternate
    // point path is unavailable. Retain the ordinary fallback as well.
    if (!gl.isContextLost()) {
      if (points) return warmShader(renderer, direct, false, edits);
      if (direct && edits) return warmShader(renderer, direct, false, false);
      if (sparse) return warmShader(renderer, false, false, false);
    }
    throw error;
  }
}
