import { fitSurface, placeSurface, type NavigationSurface } from './navigation-surface';

// At fractional scales the software canvas can interpolate a reduction
// even with smoothing disabled. Use its own sample positions, including
// the subpixel coverage at the edge of each overlapping OSD tile.
type Axis = { length: number; size: number; reduced: boolean; offset: number };

function raster(width: number, height: number) {
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw Error('Tile sampler unavailable');
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

export class FilteredAxis {
  private source: OffscreenCanvas;
  private target: OffscreenCanvasRenderingContext2D;
  private samples = new Map<number, Axis>();

  constructor(private vertical: boolean, private limit: number) {
    const c = vertical ? raster(6, 516) : raster(516, 6);
    const image = c.createImageData(c.canvas.width, c.canvas.height);
    // A 0-to-240 ramp separates the sixteen weights by 15 byte values.
    // Shrink both axes together as the real two-dimensional draw does.
    for (let i = 0; i < 6 * 516; ++i) {
      image.data[i * 4] = ((vertical ? Math.floor(i / 6) : i) & 1) * 240;
      image.data[i * 4 + 3] = 255;
    }
    c.putImageData(image, 0, 0);
    this.source = c.canvas;
    // Firefox rounds the sample on an antialiased boundary differently
    // from a full row. Read the interior of a three-pixel strip.
    this.target = vertical ? raster(3, limit) : raster(limit, 3);
  }

  reset() { this.samples.clear(); }

  // The first tile in each row/column records a strip. The other tiles
  // share its coordinates. Only the tiny software strips are read back.
  project(table: { bytes: Uint8Array; count: number }, start: number, length: number, size: number, reduced: boolean) {
    const old = this.samples.get(start);
    if (old && old.length === length && old.size === size && old.reduced === reduced) return old.offset;
    const lo = Math.max(0, Math.floor(start)), hi = Math.min(this.limit, Math.ceil(start + length));
    const n = hi - lo, offset = table.count - lo;
    if (n < 1 || table.count + n > table.bytes.length / 4) throw Error('Tile axes exceed the frame budget');
    const ctx = this.target, cross = reduced ? 6 : 3;
    ctx.resetTransform();
    if (this.vertical) {
      ctx.clearRect(0, lo, 3, n);
      ctx.drawImage(this.source, 0, 0, cross, size, 0, start, 3, length);
    } else {
      ctx.clearRect(lo, 0, n, 3);
      ctx.translate(start + length / 2, 0);
      ctx.drawImage(this.source, 0, 0, size, cross, -length / 2, 0, length, 3);
    }
    const pixels = this.vertical ? ctx.getImageData(1, lo, 1, n).data : ctx.getImageData(lo, 1, n, 1).data;
    const scale = size / length;
    for (let j = 0; j < n; j++) {
      const p = (lo + j + .5 - start) * scale, k = 4 * j;
      let texel = Math.floor(p), weight = 0;
      if (reduced) {
        const t = p - .5;
        const tick = Math.round(pixels[k] / 15);
        // Odd source intervals reverse the ramp. Choose the closest
        // repetition, even when native rounding crosses a texel boundary.
        const value = (Math.floor(t) & 1) ? 32 - tick : tick;
        // On a partially covered edge the pixel centre can be more
        // than one texel outside the image. Canvas extends the edge.
        const position = Math.max(0, Math.min((size - 1) * 16,
          value + 32 * Math.round((16 * t - value) / 32)));
        texel = position >> 4;
        weight = position & 15;
      } else if ((texel & 1) !== Number(pixels[k] > 127)) {
        texel += p - texel > .5 ? 1 : -1;
      }
      const index = 4 * (table.count + j);
      texel = Math.max(0, Math.min(size - 1, texel));
      table.bytes[index] = texel;
      table.bytes[index + 1] = texel >> 8;
      table.bytes[index + 2] = weight;
      table.bytes[index + 3] = pixels[k + 3];
    }
    table.count += n;
    this.samples.set(start, { length, size, reduced, offset });
    return offset;
  }
}

const vertex = `#version 300 es
uniform vec4 area;
uniform vec2 screen;
void main() {
  vec2 point = mix(area.xy, area.zw, vec2(gl_VertexID & 1, gl_VertexID >> 1));
  gl_Position = vec4((point * 2. / screen - 1.) * vec2(1., -1.), 0., 1.);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
uniform vec2 size;
uniform vec2 screen;
uniform sampler2D image;
uniform highp usampler2D axes;
uniform ivec2 axis;
out vec4 color;
vec4 tap(vec2 p) { return texelFetch(image, ivec2(clamp(p, vec2(0.), size - 1.)), 0); }
vec4 lookup(int i) { return vec4(texelFetch(axes, ivec2(i & 1023, i >> 10), 0)); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.x, screen.y - gl_FragCoord.y) + axis;
  vec4 u = lookup(p.x), v = lookup(p.y);
  vec2 base = vec2(u.x, v.x) + 256. * vec2(u.y, v.y);
  vec2 weight = vec2(u.z, v.z) / 16.;
  vec4 a = mix(tap(base), tap(base + vec2(1., 0.)), weight.x);
  vec4 b = mix(tap(base + vec2(0., 1.)), tap(base + 1.), weight.x);
  vec4 bytes = floor(mix(a, b, weight.y) * 255. + .0001);
  float alpha = floor(u.w * v.w / 255.);
  color = floor(bytes * ((alpha + 1.) / 256.)) / 255.;
}`;

type Texture = { handle: WebGLTexture | null; pixels: number; frame: number };
type Tile = { handle: WebGLTexture; x: number; y: number; right: number; bottom: number;
  width: number; height: number; col: number; row: number };

const retired = new WeakMap<object, { tiles: FilteredTiles; timer: ReturnType<typeof setTimeout> }>();

/** Cache only immutable, opaque tiles. A new frame always uses OSD's
 * current tiles, order and bounds, including partial resolution changes. */
export class FilteredTiles {
  // The camera and both sample tables always cover the full drawer. Only
  // the backing store presented by the browser may be smaller.
  readonly width: number;
  readonly height: number;
  private left = 0;
  private top = 0;
  private fullStyle?: string;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private axes: WebGLTexture;
  private uniforms: Record<string, WebGLUniformLocation | null>;
  private horizontal: FilteredAxis;
  private vertical: FilteredAxis;
  private table = { bytes: new Uint8Array(1024 * 256 * 4), count: 0 };
  private queue: Tile[] = [];
  private sources = new WeakMap<object, Texture>();
  private textures = new Set<Texture>();
  private pixels = 0;
  private frame = 0;
  private limit: number;
  private uploaded = false;

  static acquire(viewer: object, width: number, height: number, reuseOnly: boolean) {
    const prior = retired.get(viewer);
    if (prior) {
      clearTimeout(prior.timer);
      retired.delete(viewer);
      const { tiles } = prior;
      if (tiles.width === width && tiles.height === height && !tiles.gl.isContextLost()) return tiles;
      prior.tiles.destroy();
    }
    if (reuseOnly) return;
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    return new FilteredTiles(canvas);
  }

  // The transition drawer takes over while the old seed is being
  // removed. Transfer the textures, never the old camera or its pixels.
  retire(viewer: object) {
    this.canvas.remove();
    this.restoreStyle();
    this.begin();
    if (this.gl.isContextLost() || retired.has(viewer)) return this.destroy();
    const timer = setTimeout(() => { retired.delete(viewer); this.destroy(); }, 2500);
    retired.set(viewer, { tiles: this, timer });
  }

  private constructor(readonly canvas: HTMLCanvasElement) {
    const { width, height } = canvas;
    this.width = width;
    this.height = height;
    this.horizontal = new FilteredAxis(false, width);
    this.vertical = new FilteredAxis(true, height);
    // A 2:1 reduction can need four source pixels per device pixel plus
    // a fringe of partial tiles. Cap the cache even during a level swap.
    this.limit = Math.min(40 * 1024 * 1024, width * height * 5);
    const gl = canvas.getContext('webgl2', { depth: false, stencil: false, antialias: false,
      preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: true });
    if (!gl || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) throw Error('No tile surface');
    this.gl = gl;
    const program = gl.createProgram();
    if (!program) throw Error('Tile shaders unavailable');
    this.program = program;
    for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(kind);
      if (!shader) throw Error('Tile shader unavailable');
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('Tile shader failed to link');
    gl.useProgram(program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DITHER);
    gl.uniform2f(gl.getUniformLocation(program, 'screen'), width, height);
    gl.uniform1i(gl.getUniformLocation(program, 'axes'), 1);
    this.uniforms = Object.fromEntries(['area', 'axis', 'size'].map(k => [k, gl.getUniformLocation(program, k)]));
    gl.activeTexture(gl.TEXTURE1);
    this.axes = this.texture();
    gl.activeTexture(gl.TEXTURE0);
  }

  private texture() {
    const gl = this.gl, handle = gl.createTexture();
    if (!handle) throw Error('Tile texture unavailable');
    gl.bindTexture(gl.TEXTURE_2D, handle);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return handle;
  }

  private evict(entry: Texture) {
    this.gl.deleteTexture(entry.handle);
    entry.handle = null;
    this.pixels -= entry.pixels;
    this.textures.delete(entry);
  }

  begin() {
    this.frame++;
    this.table.count = this.queue.length = 0;
    this.horizontal.reset();
    this.vertical.reset();
  }

  upload(image: HTMLCanvasElement) {
    const { width, height } = image;
    if (!(width > 0 && height > 0 && width <= 516 && height <= 516)) throw Error('Unsupported tile size');
    const gl = this.gl;
    let entry = this.sources.get(image);
    if (!entry?.handle) {
      const pixels = width * height;
      while (this.pixels + pixels > this.limit) {
        const oldest = this.textures.values().next().value;
        if (!oldest || oldest.frame === this.frame) throw Error('Visible tiles exceed texture budget');
        this.evict(oldest);
      }
      const handle = this.texture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.uploaded = true;
      entry = { pixels, handle, frame: this.frame };
      this.pixels += pixels;
      this.sources.set(image, entry);
    } else {
      this.textures.delete(entry);
      entry.frame = this.frame;
    }
    this.textures.add(entry);
    return entry.handle!;
  }

  add(image: HTMLCanvasElement, x: number, y: number, w: number, h: number, width: number, height: number) {
    if (x >= this.width || y >= this.height || x + w <= 0 || y + h <= 0) return;
    if (!(w > 0 && h > 0 && width === image.width && height === image.height)) throw Error('Unsupported tile region');
    const handle = this.upload(image);
    const reduced = w < width && h < height;
    const col = this.horizontal.project(this.table, x, w, width, reduced);
    const row = this.vertical.project(this.table, y, h, height, reduced);
    this.queue.push({ handle, x: Math.floor(x), y: Math.floor(y),
      right: Math.ceil(x + w), bottom: Math.ceil(y + h), width, height, col, row });
  }

  private restoreStyle() {
    if (this.fullStyle === undefined) return;
    this.canvas.style.cssText = this.fullStyle;
    this.fullStyle = undefined;
  }

  /** Include every tile's rasterized footprint and one pixel at the edges. */
  private fit(oneToOne: boolean) {
    const { width, height, canvas, gl } = this;
    let area: NavigationSurface | undefined;
    if (oneToOne && this.queue.length) {
      let l = width, t = height, r = 0, b = 0;
      for (const tile of this.queue) {
        l = Math.min(l, tile.x); t = Math.min(t, tile.y);
        r = Math.max(r, tile.right); b = Math.max(b, tile.bottom);
      }
      area = fitSurface(width, height, l, t, r, b, 1);
    }
    const w = area?.width ?? width, h = area?.height ?? height, left = area?.x ?? 0, top = area?.y ?? 0;
    const resize = canvas.width !== w || canvas.height !== h;
    if (!resize && left === this.left && top === this.top && !!area === (this.fullStyle !== undefined)) return;
    if (resize) {
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) throw Error('Tile surface resize failed');
    }
    if (area) {
      const style = canvas.style;
      this.fullStyle ??= style.cssText;
      style.position = 'absolute'; style.left = style.top = '0px';
      placeSurface(canvas, area);
    } else this.restoreStyle();
    this.left = left; this.top = top;
    // Move the viewport by whole pixels without changing vertex projection.
    // WebGL measures its vertical origin from the bottom of the surface.
    gl.viewport(-left, top + h - height, width, height);
  }

  snapshot(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) {
    ctx.drawImage(this.canvas, this.left, this.top);
  }

  finish(oneToOne = false) {
    const gl = this.gl, u = this.uniforms;
    this.fit(oneToOne);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.queue.length) {
      // Submit all the row and column choices together, before sampling.
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, 1024, Math.ceil(this.table.count / 1024), 0,
        gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, this.table.bytes);
      gl.activeTexture(gl.TEXTURE0);
      if (this.uploaded && gl.getError() !== gl.NO_ERROR) throw Error('Tile upload failed');
      this.uploaded = false;
      // Recover the original axis indices from local gl_FragCoord.
      const rowOffset = this.top + this.canvas.height - this.height;
      for (const tile of this.queue) {
        gl.bindTexture(gl.TEXTURE_2D, tile.handle);
        gl.uniform2i(u.axis, tile.col + this.left, tile.row + rowOffset);
        gl.uniform4f(u.area, tile.x, tile.y, tile.right, tile.bottom);
        gl.uniform2f(u.size, tile.width, tile.height);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }
    if (gl.isContextLost()) throw Error('Tile context lost');
  }

  destroy() {
    for (const entry of this.textures) this.evict(entry);
    this.gl.deleteTexture(this.axes);
    this.gl.deleteProgram(this.program);
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.queue.length = 0;
    this.canvas.width = this.canvas.height = 0;
  }
}
