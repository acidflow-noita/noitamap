import { bakedCutouts } from './baked-cutouts';

declare const OpenSeadragon: any;

const vertex = `#version 300 es
uniform vec2 screen;
uniform vec4 rect;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 pixel = rect.xy + corner * rect.zw;
  gl_Position = vec4((pixel * 2. / screen - 1.) * vec2(1., -1.), 0., 1.);
}`;

const fragment = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform vec2 screen;
uniform vec4 rect;
out vec4 color;
void main() {
  vec2 p = (vec2(gl_FragCoord.x, screen.y - gl_FragCoord.y) - rect.xy) / rect.zw;
  ivec2 size = textureSize(image, 0);
  vec2 texel = p * vec2(size);
  if (all(lessThan(rect.zw, vec2(size)))) {
    // Match the filtered canvas's four-bit weights on reductions.
    vec2 uv = (floor((texel - .5) * 16.) / 16. + .5) / vec2(size);
    color = texture(image, uv);
  } else {
    color = texelFetch(image, clamp(ivec2(ceil(texel)) - 1, ivec2(0), size - 1), 0);
  }
}`;

type Entry = { handle: WebGLTexture | null; pixels: number };
type Paint = (this: any, items: any[]) => void;

/** OSD continues choosing each visible level, including any fallback tiles.
 * When downscaling on software Canvas is expensive, combine the published
 * layers on the GPU for the duration of the search flight only. */
export function createFlightSurface(drawer: any) {
  const target = drawer.canvas as HTMLCanvasElement;
  const canvas = document.createElement('canvas');
  canvas.width = target.width;
  canvas.height = target.height;
  canvas.style.cssText = target.style.cssText;
  canvas.setAttribute('aria-hidden', 'true');
  const context = canvas.getContext('webgl2', { stencil: true, depth: false, antialias: false,
    failIfMajorPerformanceCaveat: true, premultipliedAlpha: true });
  if (!context) return;
  const gl = context;
  const program = gl.createProgram();
  if (!program || !gl.getContextAttributes()?.stencil || gl.drawingBufferWidth !== target.width ||
      gl.drawingBufferHeight !== target.height) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return;
  }
  for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) throw Error('No navigation shader');
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('Tile shader failed to link');
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.uniform2f(gl.getUniformLocation(program, 'screen'), canvas.width, canvas.height);
  const rect = gl.getUniformLocation(program, 'rect');
  const textures = new WeakMap<HTMLCanvasElement, Entry>();
  const lru = new Set<Entry>();
  const limit = Math.min(48 * 1024 * 1024, canvas.width * canvas.height * 8);
  let used = 0, uploaded = false;

  function bind(source: HTMLCanvasElement) {
    const old = textures.get(source);
    if (old?.handle) {
      lru.delete(old); lru.add(old);
      gl.bindTexture(gl.TEXTURE_2D, old.handle);
      return;
    }
    const pixels = source.width * source.height;
    while (used + pixels > limit) {
      const first = lru.values().next().value;
      if (!first) throw Error('Tile too large');
      lru.delete(first);
      gl.deleteTexture(first.handle);
      first.handle = null;
      used -= first.pixels;
    }
    const handle = gl.createTexture();
    if (!handle) throw Error('Tile upload unavailable');
    gl.bindTexture(gl.TEXTURE_2D, handle);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    const next = { handle, pixels };
    textures.set(source, next);
    lru.add(next);
    used += pixels;
    uploaded = true;
  }

  function beginOverlay(item: any, bit: number) {
    // Paint fine to coarse. Mark the entire tile, including transparent
    // pixels, so that holes reveal the background instead of an old level.
    // Each world and the sky use a separate bit of the same cleared stencil.
    gl.enable(gl.STENCIL_TEST);
    gl.stencilMask(bit);
    gl.stencilFunc(gl.EQUAL, 0, bit);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, item.source.__seededSkyDetail ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    const masks = bakedCutouts(item);
    if (!masks) return;
    const project = (p: { x: number; y: number }) =>
      drawer.viewportCoordToDrawerCoord(item.imageToViewportCoordinates(p.x, p.y, true));
    gl.enable(gl.SCISSOR_TEST);
    gl.clearStencil(bit);
    for (let i = 1; i < masks.length; i++) {
      const a = project(masks[i][0]), b = project(masks[i][2]);
      const x = Math.round(a.x), y = Math.round(a.y);
      const right = Math.round(b.x), bottom = Math.round(b.y);
      if (x >= canvas.width || y >= canvas.height || right <= 0 || bottom <= 0 || right <= x || bottom <= y) continue;
      gl.scissor(x, canvas.height - bottom, right - x, bottom - y);
      gl.clear(gl.STENCIL_BUFFER_BIT);
    }
    gl.clearStencil(0);
    gl.disable(gl.SCISSOR_TEST);
  }

  return {
    warm(tiles: any[], deadline: IdleDeadline) {
      const finish = performance.now() + 3;
      while (tiles.length && deadline.timeRemaining() > 1 && performance.now() < finish) {
        const tile = tiles.pop();
        if (!tile.loaded || tile.processing) continue;
        const source = drawer.getDataToDraw(tile)?.canvas;
        if (source?.width && source.height) bind(source);
      }
    },
    draw(items: any[], paint: Paint) {
      if (target.width !== canvas.width || target.height !== canvas.height || gl.isContextLost()) return false;
      const ratio = OpenSeadragon.pixelDensityRatio || 1;
      const above = [];
      let bit = 1;
      gl.stencilMask(255);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      for (const item of items) {
        if (!item.opacity) continue;
        const s = item.source;
        if (s.__drawViewport) { above.push(item); continue; }
        const overlay = s.__bakedDzi || s.__seededSkyDetail;
        const tiles = item.getTilesToDraw();
        if (!tiles.length) continue;
        if (overlay) {
          if (bit > 128) return false;
          beginOverlay(item, bit);
          bit *= 2;
        }
        else { gl.disable(gl.STENCIL_TEST); gl.disable(gl.BLEND); }
        for (let i = 0; i < tiles.length; i++) {
          const t = tiles[overlay ? tiles.length - i - 1 : i].tile;
          if (!t.loaded || t.opacity !== 1 || t.flipped) return false;
          let x = t.position.x * ratio, y = t.position.y * ratio;
          let w = t.size.x * ratio, h = t.size.y * ratio;
          if (s.__bakedDzi) {
            x = Math.round(x); y = Math.round(y);
            w = Math.round(w); h = Math.round(h);
          }
          if (x + w <= 0 || y + h <= 0 || x >= canvas.width || y >= canvas.height || !w || !h) continue;
          const source = drawer.getDataToDraw(t)?.canvas;
          if (!source || !source.width || !source.height) return false;
          bind(source);
          gl.uniform4f(rect, x, y, w, h);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      }
      if (gl.isContextLost() || (uploaded && gl.getError() !== gl.NO_ERROR)) return false;
      uploaded = false;
      paint.call(drawer, above);
      if (!canvas.parentElement) target.before(canvas);
      return true;
    },
    remove() {
      canvas.remove();
      for (const entry of lru) gl.deleteTexture(entry.handle);
      lru.clear();
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      canvas.width = canvas.height = 0;
    },
  };
}
