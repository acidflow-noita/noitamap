/** Present the resident world directly. Keep the worker renderer for browsers
 * without a display context and for the explicit worker diagnostic. */
export function mayUseDirectTerrain(): boolean {
  return typeof WebGL2RenderingContext !== 'undefined' && typeof Worker !== 'undefined' &&
    typeof document !== 'undefined' &&
    new URLSearchParams(globalThis.location?.search ?? '').get('terrain-presentation') !== 'worker';
}

function probe(): any | undefined {
  if (!mayUseDirectTerrain()) return;
  const canvas = document.createElement('canvas');
  const attributes: WebGLContextAttributes = { alpha: true, antialias: false, depth: false,
    stencil: false, premultipliedAlpha: true, preserveDrawingBuffer: true,
    powerPreference: 'high-performance' };
  const gl = (canvas.getContext('webgl2', attributes) ?? canvas.getContext('webgl2', { ...attributes, powerPreference: 'default' })) as WebGL2RenderingContext | null;
  if (!gl) return;
  const renderer = String(gl.getParameter(gl.RENDERER) ?? '');
  canvas.addEventListener('webglcontextlost', event => event.preventDefault());
  gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
  return { canvas, gl, initContext: () => !gl.isContextLost(), device: renderer };
}

export function probeDirectTerrainContext(): any | undefined {
  try { return probe(); } catch { return undefined; }
}
