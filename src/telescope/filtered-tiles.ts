import { fitSurface, placeSurface, type NavigationSurface } from './navigation-surface';

// At fractional scales the software canvas can interpolate a reduction
// even with smoothing disabled. Use its own sample positions, including
// the subpixel coverage at the edge of each overlapping OSD tile.
type Axis = { length: number; size: number; reduced: boolean; sky: boolean; offset: number };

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
      const texel = vertical ? Math.floor(i / 6) : i % 516;
      image.data[i * 4] = (texel & 1) * 240;
      image.data[i * 4 + 1] = (texel & 2) * 120;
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
  project(table: { bytes: Uint8Array; count: number }, start: number, length: number, size: number, reduced: boolean, sky = false) {
    const old = this.samples.get(start);
    if (old && old.length === length && old.size === size && old.reduced === reduced && old.sky === sky) return old.offset;
    const lo = Math.max(0, Math.floor(start)), hi = Math.min(this.limit, Math.ceil(start + length));
    const n = hi - lo, offset = table.count - lo;
    if (n < 1 || table.count + n > table.bytes.length / 4) throw Error('Tile axes exceed the frame budget');
    const ctx = this.target, cross = reduced ? 6 : 3, edge = sky && !this.vertical && reduced;
    ctx.resetTransform();
    if (this.vertical) {
      ctx.clearRect(0, lo, 3, n);
      ctx.drawImage(this.source, 0, 0, cross, size, 0, start, 3, length);
    } else {
      ctx.clearRect(lo, 0, n, 3);
      ctx.translate(start + length / 2, 0);
      ctx.drawImage(this.source, 0, 0, size, cross, -length / 2, edge ? 1 / 16 : 0, length, 3);
    }
    const strip = this.vertical ? ctx.getImageData(1, lo, 1, n).data :
      edge ? ctx.getImageData(lo, 0, n, 2).data : ctx.getImageData(lo, 1, n, 1).data;
    const pixels = edge ? strip.subarray(4 * n) : strip;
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
        let position = Math.max(0, Math.min((size - 1) * 16,
          value + 32 * Math.round((16 * t - value) / 32)));
        // On either side of a ramp extremum red has the same value.
        // Green changes only on one side and resolves a one-tick tie.
        const tie = sky && pixels[k + 3] === 255 && (tick === 1 || tick === 15) && Math.abs(t - Math.round(t)) < .1;
        if (tie) {
          const center = Math.round(t);
          const changed = Math.abs(pixels[k + 1] - (center & 2) * 120) > 7.5;
          const before = changed === ((center & 1) === 0);
          position = Math.max(0, Math.min((size - 1) * 16, center * 16 + (before ? -1 : 1)));
        }
        texel = position >> 4;
        weight = position & 15;
        // Firefox samples the first and last antialiased rows in a
        // separate span. Record their horizontal offset in spare bits.
        if (edge && pixels[k + 3] === 255) {
          const step = (Math.round(strip[k] / 15) - tick) * ((texel & 1) ? -1 : 1);
          if (step === 1) weight |= 32;
          else if (step === -1) weight |= 64;
        }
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
    this.samples.set(start, { length, size, reduced, sky, offset });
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
#ifdef SKY
uniform highp sampler2D prior;
uniform ivec2 corner;
uniform ivec2 origin;
uniform ivec4 limits;
uniform bool resolveSky;
#endif
out vec4 color;
vec4 tap(vec2 p) { return texelFetch(image, ivec2(clamp(p, vec2(0.), size - 1.)), 0); }
vec4 lookup(int i) { return vec4(texelFetch(axes, ivec2(i & 1023, i >> 10), 0)); }
void main() {
#ifdef SKY
  ivec2 xy = ivec2(gl_FragCoord.xy) - corner;
  if (resolveSky) { color = texelFetch(image, xy, 0); return; }
#endif
  ivec2 p = ivec2(gl_FragCoord.x, screen.y - gl_FragCoord.y) + axis;
  vec4 u = lookup(p.x), v = lookup(p.y);
  vec2 base = vec2(u.x, v.x) + 256. * vec2(u.y, v.y);
  vec2 weight = vec2(u.z, v.z) / 16.;
#ifdef SKY
  if (u.w == 0. || v.w == 0.) discard;
  float wx = mod(u.z, 32.);
  if (v.w < 255.) {
    wx += u.z >= 64. ? -1. : u.z >= 32. ? 1. : 0.;
    if (wx < 0.) { wx = 15.; base.x -= 1.; }
    if (wx > 15.) { wx = 0.; base.x += 1.; }
  }
  weight.x = wx / 16.;
#endif
  vec4 a = mix(tap(base), tap(base + vec2(1., 0.)), weight.x);
  vec4 b = mix(tap(base + vec2(0., 1.)), tap(base + 1.), weight.x);
  vec4 bytes = floor(mix(a, b, weight.y) * 255. + .0001);
  float alpha = floor(u.w * v.w / 255.);
#ifdef SKY
  // A fractional corner combines two 8-bit spans. An actual span
  // can quantize to zero here even though both its axes were drawn.
  ivec2 at = p - origin;
  if ((at.x == limits.x || at.x == limits.z) && (at.y == limits.y || at.y == limits.w)
      && (u.w < 255. || v.w < 255.)) alpha = floor(u.w * v.w / 256.);
  // Canvas blends the previous tile and this one before rounding.
  // Ordinary GL source-over rounds them separately on thin joins.
  vec4 prev = alpha >= 255. ? vec4(0.) : floor(texelFetch(prior, xy, 0) * 255. + .5);
  color = floor((bytes * (alpha + 1.) + prev * (255. - alpha)) / 256.) / 255.;
#else
  color = floor(bytes * ((alpha + 1.) / 256.)) / 255.;
#endif
}`;

type Texture = { handle: WebGLTexture | null; pixels: number; frame: number; detail: boolean };
type Tile = { handle: WebGLTexture; x: number; y: number; right: number; bottom: number;
  width: number; height: number; col: number; row: number; limits?: number[] };

type Uniforms = Record<string, WebGLUniformLocation | null>;
type Sky = { program: WebGLProgram; uniforms: Uniforms; target: WebGLFramebuffer;
  detail: WebGLTexture; prior: WebGLTexture; w: number; h: number; priorWidth: number; priorHeight: number };

// A span within half of a fixed-point step of an integer edge is
// fully covered. Its 8-bit alpha alone cannot distinguish the two.
function low(value: number) {
  const x = Math.fround(value);
  return Math.round((x - Math.floor(x)) * 256) > 0 ? Math.floor(x) : -1;
}
function high(value: number) {
  const x = Math.fround(value);
  // Round the position itself. At exactly half a step below a whole
  // pixel, rounding its complement would mark a nonexistent corner.
  return Math.round(x * 256) < Math.ceil(x) * 256 ? Math.ceil(x) - 1 : -1;
}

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
  private uniforms: Uniforms;
  private sky?: Sky;
  private skyAt = -1;
  private skyPixels = 0;
  private clip?: NavigationSurface;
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
    this.releaseSky();
    // Only static captures are reusable across seeded layers.
    for (const entry of this.textures) if (entry.detail) this.evict(entry);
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
    const program = this.program = this.link(false);
    this.uniforms = Object.fromEntries(['area', 'axis', 'size'].map(k => [k, gl.getUniformLocation(program, k)]));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DITHER);
    gl.activeTexture(gl.TEXTURE1);
    this.axes = this.texture();
    // Allocate once for the bounded CPU table. A pan only changes its rows.
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8UI, 1024, this.table.bytes.length / (4 * 1024));
    gl.activeTexture(gl.TEXTURE0);
  }

  private link(sky: boolean) {
    const gl = this.gl, program = gl.createProgram();
    if (!program) throw Error('Tile shaders unavailable');
    const code = sky ? fragment.replace('#version 300 es', '#version 300 es\n#define SKY') : fragment;
    for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, code]] as const) {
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
    gl.uniform2f(gl.getUniformLocation(program, 'screen'), this.width, this.height);
    gl.uniform1i(gl.getUniformLocation(program, 'axes'), 1);
    if (sky) gl.uniform1i(gl.getUniformLocation(program, 'prior'), 2);
    return program;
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

  private reserve(pixels: number) {
    while (this.pixels + this.skyPixels + pixels > this.limit) {
      const oldest = this.textures.values().next().value;
      if (!oldest || oldest.frame === this.frame) {
        // Never let buffers from an earlier sky displace this frame's captures.
        if (this.skyAt < 0 && this.sky) { this.releaseSky(); continue; }
        throw Error('Visible tiles exceed texture budget');
      }
      this.evict(oldest);
    }
  }

  begin() {
    this.frame++;
    this.table.count = this.queue.length = 0;
    this.skyAt = -1;
    this.clip = undefined;
    this.horizontal.reset();
    this.vertical.reset();
  }

  upload(image: HTMLCanvasElement, detail = false) {
    const { width, height } = image;
    if (!(width > 0 && height > 0 && width <= 516 && height <= 516)) throw Error('Unsupported tile size');
    const gl = this.gl;
    let entry = this.sources.get(image);
    if (!entry?.handle) {
      const pixels = width * height;
      this.reserve(pixels);
      const handle = this.texture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.uploaded = true;
      entry = { pixels, handle, frame: this.frame, detail };
      this.pixels += pixels;
      this.sources.set(image, entry);
    } else {
      this.textures.delete(entry);
      entry.frame = this.frame;
      if (!detail) entry.detail = false;
    }
    this.textures.add(entry);
    return entry.handle!;
  }

  add(image: HTMLCanvasElement, x: number, y: number, w: number, h: number, width: number, height: number, sky = false) {
    if (sky && this.skyAt < 0) this.skyAt = this.queue.length;
    if (!sky && this.skyAt >= 0) throw Error('Unexpected tile after additive sky');
    if (x >= this.width || y >= this.height || x + w <= 0 || y + h <= 0) return;
    if (!(w > 0 && h > 0 && width === image.width && height === image.height)) throw Error('Unsupported tile region');
    const handle = this.upload(image, sky);
    const reduced = w < width && h < height;
    const col = this.horizontal.project(this.table, x, w, width, reduced, sky);
    const row = this.vertical.project(this.table, y, h, height, reduced, sky);
    this.queue.push({ handle, x: Math.floor(x), y: Math.floor(y),
      right: Math.ceil(x + w), bottom: Math.ceil(y + h), width, height, col, row,
      limits: sky ? [low(x), low(y), high(x + w), high(y + h)] : undefined });
  }

  /** Decide before redirecting the first sky tile. OSD has already filled
   * lastDrawn for this draw. Do not ask it to advance the tile list again.
   * Bound the two temporary textures by the aligned canvas. Cached entries
   * from other frames can still be evicted. The original sketch handles a
   * crowded frame without permanently disabling the static GPU tile cache. */
  canFitSky(count: number) {
    if (this.skyAt >= 0) return true;
    if (!/Windows.*Firefox\//.test(globalThis.navigator?.userAgent ?? '')) return false;
    if (!Number.isSafeInteger(count) || count < 1) return false;
    const aligned = Math.ceil(this.width / 64) * Math.ceil(this.height / 64) * 4096;
    return (this.queue.length + count) * 516 * 516 + 2 * aligned <= this.limit &&
      this.table.count + count * (this.width + this.height) <= this.table.bytes.length / 4;
  }

  completeSky(bounds?: NavigationSurface) {
    if (this.skyAt < 0) return false;
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger))
      throw Error('Missing integer sky bounds');
    this.clip = bounds;
    return true;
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

  private draw(tile: Tile, u: Uniforms, left: number, bottom: number) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tile.handle);
    gl.uniform2i(u.axis, tile.col + left, tile.row + bottom - this.height);
    gl.uniform4f(u.area, tile.x, tile.y, tile.right, tile.bottom);
    gl.uniform2f(u.size, tile.width, tile.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private createSky(): Sky {
    const gl = this.gl, target = gl.createFramebuffer();
    if (!target) throw Error('No sky framebuffer');
    const program = this.link(true);
    const keys = ['axis', 'area', 'size', 'corner', 'origin', 'limits', 'resolveSky'];
    const uniforms = Object.fromEntries(keys.map(k => [k, gl.getUniformLocation(program, k)]));
    return { target, program, uniforms, detail: this.texture(), prior: this.texture(),
      w: 0, h: 0, priorWidth: 0, priorHeight: 0 };
  }

  private releaseSky() {
    if (!this.sky) return;
    this.gl.deleteFramebuffer(this.sky.target);
    this.gl.deleteTexture(this.sky.detail);
    this.gl.deleteTexture(this.sky.prior);
    this.gl.deleteProgram(this.sky.program);
    this.sky = undefined;
    this.skyPixels = 0;
  }

  /** Resolve the current OSD sketch before adding its light exactly once.
   * The buffers cover only the visible sky and one projected tile. They
   * share the texture budget with captures and never retain a camera. */
  private drawSky() {
    const { clip, gl, canvas, left, top, height, width, queue, skyAt } = this;
    if (!clip) throw Error('Incomplete sky');
    const x = Math.max(left, clip.x), y = Math.max(top, clip.y);
    const right = Math.min(left + canvas.width, clip.x + clip.width);
    const bottom = Math.min(top + canvas.height, clip.y + clip.height);
    if (skyAt === queue.length || x >= right || y >= bottom) return;
    const align = (value: number) => Math.ceil(value / 64) * 64;
    // Keep storage through a pan. Shrinking and then growing the framebuffer
    // forces a driver sync on each resize. Both textures still fit the two
    // aligned viewport bounds in canFitSky, and reserve can evict them.
    const w = Math.max(this.sky?.w ?? 0, align(right - x));
    const h = Math.max(this.sky?.h ?? 0, align(bottom - y));
    let pw = 0, ph = 0;
    for (let i = skyAt; i < queue.length; i++) {
      const tile = queue[i];
      pw = Math.max(pw, Math.min(w, tile.right - tile.x));
      ph = Math.max(ph, Math.min(h, tile.bottom - tile.y));
    }
    pw = Math.max(this.sky?.priorWidth ?? 0, align(pw));
    ph = Math.max(this.sky?.priorHeight ?? 0, align(ph));
    const pixels = w * h + pw * ph;
    this.reserve(pixels - this.skyPixels);
    this.skyPixels = pixels;
    const sky = this.sky ??= this.createSky();
    const u = sky.uniforms, resize = w !== sky.w || h !== sky.h;
    const resizePrior = pw !== sky.priorWidth || ph !== sky.priorHeight;
    gl.useProgram(sky.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sky.target);
    if (resize) {
      gl.bindTexture(gl.TEXTURE_2D, sky.detail);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sky.detail, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('No sky surface');
      sky.w = w; sky.h = h;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, sky.prior);
    if (resizePrior) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pw, ph, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      sky.priorWidth = pw; sky.priorHeight = ph;
    }
    gl.activeTexture(gl.TEXTURE0);
    if ((resize || resizePrior) && gl.getError() !== gl.NO_ERROR) throw Error('Sky allocation failed');

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, y + h - bottom, right - x, bottom - y);
    gl.disable(gl.BLEND);
    gl.viewport(-x, y + h - height, width, height);
    gl.uniform1i(u.resolveSky, 0);
    for (let i = skyAt; i < queue.length; i++) {
      const tile = queue[i], limits = tile.limits!;
      const l = Math.max(x, tile.x), b = Math.min(bottom, tile.bottom);
      const tw = Math.min(right, tile.right) - l, th = b - Math.max(y, tile.y);
      if (tw <= 0 || th <= 0) continue;
      gl.activeTexture(gl.TEXTURE2);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, l - x, y + h - b, tw, th);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform2i(u.corner, l - x, y + h - b);
      gl.uniform2i(u.origin, tile.col, tile.row);
      gl.uniform4i(u.limits, limits[0], limits[1], limits[2], limits[3]);
      this.draw(tile, u, x, y + h);
    }

    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(-left, top + canvas.height - height, width, height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.bindTexture(gl.TEXTURE_2D, sky.detail);
    gl.uniform1i(u.resolveSky, 1);
    gl.uniform2i(u.corner, x - left, top + canvas.height - y - h);
    gl.uniform4f(u.area, x, y, right, bottom);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
  }

  finish(oneToOne = false) {
    const gl = this.gl, u = this.uniforms;
    this.fit(oneToOne);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.queue.length) {
      // Submit all the row and column choices together, before sampling.
      gl.activeTexture(gl.TEXTURE1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, Math.ceil(this.table.count / 1024),
        gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, this.table.bytes);
      gl.activeTexture(gl.TEXTURE0);
      if (this.uploaded && gl.getError() !== gl.NO_ERROR) throw Error('Tile upload failed');
      this.uploaded = false;
      // Recover the original axis indices from local gl_FragCoord.
      const count = this.skyAt < 0 ? this.queue.length : this.skyAt;
      for (let i = 0; i < count; i++) this.draw(this.queue[i], u, this.left, this.top + this.canvas.height);
      if (this.skyAt >= 0) this.drawSky();
    }
    if (gl.isContextLost()) throw Error('Tile context lost');
  }

  destroy() {
    for (const entry of this.textures) this.evict(entry);
    this.releaseSky();
    this.gl.deleteTexture(this.axes);
    this.gl.deleteProgram(this.program);
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.queue.length = 0;
    this.canvas.width = this.canvas.height = 0;
  }
}
