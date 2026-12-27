import type { ViewportArtBounds } from './viewport-art';
import type { NavigationSurface } from './navigation-surface';
import { navigationSpriteShaders } from './navigation-sprite-shaders';

/** A small view only touches a handful of indexed sprites. Avoid submitting
 * the whole world and copying a screen-sized surface for a close-up. */
export function useSpriteBatch(bounds: ViewportArtBounds, width: number, height: number) {
  const area = (bounds.right - bounds.left) * (bounds.bottom - bounds.top);
  return area * 32 >= width * height;
}

/** Batch the actual sprite rectangles, in paint order, independently of camera
 * and zoom. The second rectangle is in atlas pixels, with a negative width
 * indicating a quarter turn about the centre (living wand sprites). */
export type SpriteBatch = {
  vertices: Float32Array;
  atlas: Array<{ image: ImageBitmap | HTMLImageElement | ImageData; x: number; y: number }>;
  width: number;
  height: number;
};
type Sprite = { x: number; y: number; width: number; height: number; bitmap: ImageBitmap };

/** Shelf packing with a hard byte ceiling. Never scale or crop oversized art.
 * Repeated instances of an image share one slot. */
export function packScenes(sprites: Sprite[], limit: number, maxBytes: number): SpriteBatch | undefined {
  const unique = [...new Set(sprites.map(s => s.bitmap))].sort((a, b) => b.height - a.height);
  if (!unique.length || unique.some(i => !i.width || !i.height || i.width > limit || i.height > limit)) return;
  const area = unique.reduce((total, image) => total + image.width * image.height, 0);
  if (area * 4 > maxBytes) return;
  const rowWidth = Math.min(limit, Math.max(Math.ceil(Math.sqrt(area)), ...unique.map(i => i.width)));
  const slots = new Map<ImageBitmap, SpriteBatch['atlas'][number]>();
  let x = 0, y = 0, width = 0, height = 0;
  for (const image of unique) {
    if (x + image.width > rowWidth) { x = 0; y = height; }
    slots.set(image, { image, x, y });
    x += image.width;
    width = Math.max(width, x);
    height = Math.max(height, y + image.height);
    if (height > limit || width * height * 4 > maxBytes) return;
  }
  const vertices = new Float32Array(sprites.length * 8);
  for (let i = 0; i < sprites.length; ++i) {
    const s = sprites[i], slot = slots.get(s.bitmap)!;
    vertices.set([s.x, s.y, s.width, s.height, slot.x, slot.y, s.bitmap.width, s.bitmap.height], i * 8);
  }
  return { vertices, atlas: [...slots.values()], width, height };
}

const vertex = `#version 300 es
layout(location=0) in vec4 rect;
layout(location=1) in vec4 region;
uniform mat3 camera;
out vec2 texel;
flat out vec4 bounds;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 offset = (corner - .5) * rect.zw;
  if (region.z < 0.) offset = vec2(offset.y, -offset.x);
  vec2 p = rect.xy + .5 * rect.zw + offset;
  gl_Position = vec4((camera * vec3(p, 1.)).xy, 0., 1.);
  bounds = vec4(region.xy, abs(region.zw));
  texel = bounds.xy + corner * bounds.zw;
}`;
const fragment = `#version 300 es
precision highp float;
uniform sampler2D sheet;
in vec2 texel;
flat in vec4 bounds;
out vec4 color;
void main() {
  ivec2 p = ivec2(clamp(floor(texel), bounds.xy, bounds.xy + bounds.zw - 1.));
  color = texelFetch(sheet, p, 0);
}`;

/** One context per drawer. Replacing a seed releases the old vertex buffers.
 * The 2D fallback remains available throughout a context loss or failed upload. */
export class SpriteRenderer {
  private canvas = document.createElement('canvas');
  private gl?: WebGL2RenderingContext | null;
  private program?: WebGLProgram;
  private camera?: WebGLUniformLocation;
  private screen?: WebGLUniformLocation;
  private origin?: WebGLUniformLocation;
  projected?: NavigationSurface;
  static readonly patchSide = 258;
  private patch?: SpriteBatch;
  private layers = new Map<SpriteBatch, { texture: WebGLTexture; buffer: WebGLBuffer; next: number }>();
  private failed = new WeakSet<SpriteBatch>();

  constructor(private redraw: () => void, private overlay = false) {
    this.canvas.addEventListener('webglcontextlost', this.lost);
    this.canvas.addEventListener('webglcontextrestored', this.restored);
  }

  private lost = (event: Event) => {
    event.preventDefault();
    this.program = this.camera = this.screen = this.origin = undefined;
    this.layers.clear();
    this.patch = undefined;
    this.redraw();
  };
  private restored = () => { this.failed = new WeakSet(); this.redraw(); };

  private init(gl: WebGL2RenderingContext) {
    const program = gl.createProgram();
    if (!program) throw Error('Could not allocate sprite program');
    try {
      const [vs, fs] = this.overlay ? navigationSpriteShaders() : [vertex, fragment];
      for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
        const shader = gl.createShader(type);
        if (!shader) throw Error('Could not allocate sprite shader');
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) ?? 'Sprite program failed');
      gl.useProgram(program);
      this.camera = gl.getUniformLocation(program, 'camera')!;
      if (this.overlay) {
        this.screen = gl.getUniformLocation(program, 'screen')!;
        this.origin = gl.getUniformLocation(program, 'viewportOrigin')!;
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      this.program = program;
    } catch (error) { gl.deleteProgram(program); throw error; }
  }

  private allocate(gl: WebGL2RenderingContext, batch: SpriteBatch) {
    const texture = gl.createTexture(), buffer = gl.createBuffer();
    if (!texture || !buffer || Math.max(batch.width, batch.height) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
      gl.deleteBuffer(buffer);
      gl.deleteTexture(texture);
      throw Error('Sprite batch exceeds device limits');
    }
    const layer = { texture, buffer, next: 0 };
    this.layers.set(batch, layer);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, batch.width, batch.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.vertices, gl.STATIC_DRAW);
    return layer;
  }

  get surface() { return this.canvas; }

  /** A partial first upload makes Firefox zero the entire atlas inside
   * texSubImage2D. Clear the gaps on the GPU using this renderer's own
   * context and its default transparent clear colour. */
  private clearAtlas(gl: WebGL2RenderingContext, texture: WebGLTexture) {
    const target = gl.createFramebuffer();
    if (!target) throw Error('Could not initialize sprite atlas');
    try {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } finally {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.deleteFramebuffer(target);
    }
  }

  /** Idle callers can pause between images. Only complete batches are drawn.
   * Drawing resumes a pending upload at the first unfinished image. */
  prepare(batch: SpriteBatch, pause?: () => boolean): boolean | undefined {
    if (this.failed.has(batch)) return false;
    if (this.gl === undefined) {
      this.gl = this.canvas.getContext('webgl2', {
        alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true,
        preserveDrawingBuffer: this.overlay,
      });
    }
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return false;
    try {
      if (!this.program) {
        if (pause?.()) return;
        this.init(gl);
        if (pause?.()) return;
      }
      const layer = this.layers.get(batch) ?? this.allocate(gl, batch);
      if (layer.next === batch.atlas.length) return true;
      gl.bindTexture(gl.TEXTURE_2D, layer.texture);
      while (layer.next < batch.atlas.length && !pause?.()) {
        const { image, x, y } = batch.atlas[layer.next];
        if (layer.next === 0 && (x || y || image.width !== batch.width || image.height !== batch.height))
          this.clearAtlas(gl, layer.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image);
        layer.next++;
      }
      if (gl.getError() !== gl.NO_ERROR) throw Error('Sprite batch upload failed');
      return layer.next === batch.atlas.length ? true : undefined;
    } catch (error) {
      this.failed.add(batch);
      this.release(batch);
      console.warn('[Map drawer] Using Canvas sprites', error);
      return false;
    }
  }

  draw(ctx: CanvasRenderingContext2D, batch: SpriteBatch, mode: 'copy' | 'first' | 'over' = 'copy'): boolean {
    const { width, height } = ctx.canvas;
    if (!width || !height || width * height > 8 * 1024 * 1024 || !this.prepare(batch)) return false;
    const gl = this.gl!, layer = this.layers.get(batch)!;
    try {
      const area = this.overlay ? this.projected : undefined;
      const w = area?.width ?? width, h = area?.height ?? height, x = area?.x ?? 0, y = area?.y ?? 0;
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
      if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) return false;
      // Keep the full vertex projection and restore the drawer's fragment
      // coordinates. The WebGL viewport starts at the lower left.
      gl.viewport(-x, y + h - height, width, height);
      if (mode !== 'over') gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindTexture(gl.TEXTURE_2D, layer.texture);
      gl.bindBuffer(gl.ARRAY_BUFFER, layer.buffer);
      for (let i = 0; i < 2; i++) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, i * 16);
        gl.vertexAttribDivisor(i, 1);
      }
      const { a, b, c, d, e, f } = ctx.getTransform();
      if (this.overlay) {
        if (b || c || a <= 0 || d <= 0) return false;
        gl.uniform2f(this.origin!, x, y + h - height);
        // Canvas inverts the float transform. A GPU reciprocal may differ
        // by one bit at the exact texel boundary of a distant marker.
        gl.uniform4f(this.screen!, width, height, 1 / Math.fround(a), 1 / Math.fround(d));
        gl.uniformMatrix3fv(this.camera!, false, [a, 0, 0, 0, d, 0, e, f, 1]);
      } else {
        const sx = 2 / width, sy = -2 / height;
        gl.uniformMatrix3fv(this.camera!, false, [a * sx, b * sy, 0, c * sx, d * sy, 0, e * sx - 1, f * sy + 1, 1]);
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.vertices.length / 8);
      if (gl.isContextLost()) return false;
      if (mode !== 'copy') return true;
      // Keep clips, opacity, and the caller's exact place between other layers.
      ctx.save();
      try { ctx.resetTransform(); ctx.drawImage(this.canvas, x, y); }
      finally { ctx.restore(); }
      return true;
    } catch (error) {
      this.failed.add(batch);
      this.release(batch);
      console.warn('[Map drawer] Using Canvas sprites', error);
      return false;
    }
  }

  /** A native 256px patch and its 1:8 overview both fit at their display
   * scales. Reuse one texture and one quad, with a pixel margin for clipping. */
  paintPatch(ctx: CanvasRenderingContext2D, pixels: ImageData, left: number, top: number, mode: 'first' | 'over' = 'over'): boolean {
    const gl = this.gl, side = SpriteRenderer.patchSide;
    if (!this.overlay || gl === null || gl?.isContextLost() || pixels.width > side || pixels.height > side) return false;
    const area = this.projected;
    // Use the native replay if a live patch reaches outside the projection.
    if (area && (Math.max(0, left) < area.x || Math.max(0, top) < area.y
      || Math.min(ctx.canvas.width, left + pixels.width) > area.x + area.width
      || Math.min(ctx.canvas.height, top + pixels.height) > area.y + area.height)) return false;
    const batch = this.patch ??= { width: side, height: side,
      vertices: new Float32Array(8), atlas: [{ image: pixels, x: 0, y: 0 }] };
    batch.vertices.set([left, top, pixels.width, pixels.height, 0, 0, pixels.width, pixels.height]);
    batch.atlas[0].image = pixels;
    const layer = this.layers.get(batch);
    if (layer && gl) {
      gl.bindTexture(gl.TEXTURE_2D, layer.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      gl.bindBuffer(gl.ARRAY_BUFFER, layer.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, batch.vertices);
    }
    ctx.save();
    try { ctx.resetTransform(); return this.draw(ctx, batch, mode); }
    finally { ctx.restore(); }
  }

  release(batch: SpriteBatch) {
    const layer = this.layers.get(batch);
    if (!layer) return;
    this.gl?.deleteTexture(layer.texture);
    this.gl?.deleteBuffer(layer.buffer);
    this.layers.delete(batch);
  }

  /** Keep the program and its uniform locations. Drop even the small
   * live patch, which may still reference a previous room's pixels. */
  resetForTransfer() {
    const gl = this.gl;
    if (!this.overlay || !gl || !this.program || gl.isContextLost()) return false;
    for (const batch of this.layers.keys()) this.release(batch);
    this.patch = undefined;
    this.projected = undefined;
    this.failed = new WeakSet();
    gl.clear(gl.COLOR_BUFFER_BIT);
    return true;
  }

  destroy() {
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.canvas.removeEventListener('webglcontextrestored', this.restored);
    for (const batch of this.layers.keys()) this.release(batch);
    if (this.program) this.gl?.deleteProgram(this.program);
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
    this.gl = null;
    this.patch = undefined;
    this.canvas.width = this.canvas.height = 1;
  }
}
