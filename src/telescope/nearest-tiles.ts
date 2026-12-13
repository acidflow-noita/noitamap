type Sample = [screen: number, texel: number];

function raster(width: number, height: number) {
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw Error('Software tile sampler unavailable');
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

/** A camera axis is shared by many tiles. Only samples nearly on a nearest
 * texel boundary are sensitive to rounding differences between GPU and CPU
 * Canvas. A one-dimensional alternating raster resolves those few ties with
 * the same source rectangle and transform as the stationary painter. */
class TileAxis {
  private readonly source: OffscreenCanvas;
  private readonly output: OffscreenCanvasRenderingContext2D;
  private readonly cache = new Map<number, { extent: number; size: number; samples: Sample[] }>();

  constructor(private vertical: boolean, private limit: number) {
    const ctx = raster(vertical ? 1 : 516, vertical ? 516 : 1);
    this.source = ctx.canvas;
    ctx.fillStyle = 'red';
    for (let i = 1; i < 516; i += 2) ctx.fillRect(vertical ? 0 : i, vertical ? i : 0, 1, 1);
    const test = ctx.getImageData(vertical ? 0 : 1, vertical ? 1 : 0, 1, 1).data;
    if (test[0] !== 255 || test[1] !== 0 || test[3] !== 255) throw Error('Unavailable tile samples');
    this.output = raster(vertical ? 1 : limit, vertical ? limit : 1);
  }

  reset() { this.cache.clear(); }

  samples(start: number, extent: number, size: number) {
    const cached = this.cache.get(start);
    if (cached?.extent === extent && cached.size === size) return cached.samples;
    const samples: Sample[] = [], factor = size / extent;
    const first = Math.round(start), last = Math.round(start + extent);
    for (let i = Math.max(first + 1, 0); i < Math.min(last - 1, this.limit); ++i) {
      const q = (i + .5 - start) * factor, nearest = Math.round(q);
      if (Math.abs(q - nearest) < 1 / 512 && nearest > 0 && nearest < size) samples.push([i, nearest]);
    }
    if (samples.length) {
      const ctx = this.output;
      ctx.resetTransform();
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      if (this.vertical) ctx.drawImage(this.source, 0, 0, 1, size, 0, start, 1, extent);
      else {
        ctx.translate(start + extent / 2, 0);
        ctx.drawImage(this.source, 0, 0, size, 1, -extent / 2, 0, extent, 1);
      }
      for (const sample of samples) {
        const [i, texel] = sample;
        const bit = ctx.getImageData(this.vertical ? 0 : i, this.vertical ? i : 0, 1, 1).data[0];
        if ((bit ? 1 : 0) !== (texel & 1)) sample[1]--;
      }
    }
    // Include the whole boundary texel where a GPU canvas would otherwise
    // blend the fractional rectangle edge with the neighbouring tile.
    if (first < start) samples.push([first, 0]);
    if (last > start + extent) samples.push([last - 1, size - 1]);
    this.cache.set(start, { extent, size, samples });
    return samples;
  }
}

export class NearestTiles {
  private readonly x: TileAxis;
  private readonly y: TileAxis;
  constructor(width: number, height: number) {
    this.x = new TileAxis(false, width);
    this.y = new TileAxis(true, height);
  }

  reset() { this.x.reset(); this.y.reset(); }

  paint(ctx: CanvasRenderingContext2D, image: HTMLCanvasElement, x: number, y: number, w: number, h: number) {
    const { width, height } = image;
    const left = Math.round(x), top = Math.round(y), origin = x + w / 2;
    const cols = this.x.samples(x, w, width), rows = this.y.samples(y, h, height);
    ctx.beginPath();
    ctx.rect(left, top, Math.round(x + w) - left, Math.round(y + h) - top);
    ctx.clip();
    ctx.translate(origin, 0);
    ctx.drawImage(image, 0, 0, width, height, -w / 2, y, w, h);
    for (const [col, sx] of cols) ctx.drawImage(image, sx, 0, 1, height, col - origin, y, 1, h);
    for (const [row, sy] of rows) ctx.drawImage(image, 0, sy, width, 1, -w / 2, row, w, 1);
    for (const [col, sx] of cols) for (const [row, sy] of rows)
      ctx.drawImage(image, sx, sy, 1, 1, col - origin, row, 1, 1);
  }
}
