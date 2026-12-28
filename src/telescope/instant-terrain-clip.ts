import Flatbush from "flatbush";
import { WORLD_TOP, WORLD_HEIGHT, type TerrainOwnership } from "./terrain-metadata";
import type { StaticTerrainMask } from "./static-terrain-mask";

export interface InstantClipView {
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
}

/** Only the main page needs an HTML canvas. Workers draw directly on
 * OffscreenCanvas without publishing a synthetic document or window. */
export function terrainSurface(width = 1, height = 1) {
  if (typeof document === 'undefined') return new OffscreenCanvas(width, height);
  const surface = document.createElement('canvas');
  surface.width = width;
  surface.height = height;
  return surface;
}

export function terrain2D(surface: HTMLCanvasElement | OffscreenCanvas, options?: CanvasRenderingContext2DSettings) {
  const context = surface.getContext('2d', options);
  if (!context || !('putImageData' in context)) throw new Error('Terrain 2D context unavailable');
  return context;
}

const MASK_PAGE_SIZE = 256;
const MASK_CACHE_BYTES = 32 * 1024 * 1024;

/** Preserve the existing static-map ownership and the exact authored scene
 * material/force-air masks. Empty PNG pixels do not erase a rectangular room. */
export function createInstantClip(
  owners: Pick<TerrainOwnership, 'width' | 'owners'>[],
  masks: StaticTerrainMask[],
) {
  // Direct GPU views query ownership but clip with their own packed texture.
  // Build the spatial index only when a software tile actually draws.
  let index: Flatbush | undefined;
  const bitmaps = new Map<string, HTMLCanvasElement | OffscreenCanvas>();
  const identities = new WeakMap<Uint8Array, number>();
  let nextIdentity = 0;
  const identity = (bits: Uint8Array | undefined) => {
    if (!bits) return 0;
    let id = identities.get(bits);
    if (id === undefined) identities.set(bits, id = ++nextIdentity);
    return id;
  };
  let bytes = 0;
  const bitmap = (mask: StaticTerrainMask, x = 0, y = 0,
    width = mask.width, height = mask.height) => {
    const key = `${identity(mask.bits)}/${identity(mask.airBits)}/${mask.width}/${mask.height}/${x}/${y}/${width}/${height}`;
    let canvas = bitmaps.get(key);
    if (canvas) {
      bitmaps.delete(key);
      bitmaps.set(key, canvas);
      return canvas;
    }
    canvas = terrainSurface(width, height);
    const ctx = terrain2D(canvas);
    const image = ctx.createImageData(width, height);
    for (let row = 0; row < height; row++)
      for (let column = 0; column < width; column++) {
        const source = (y + row) * mask.width + x + column;
        if (((mask.bits[source >> 3] ?? 0) | (mask.airBits?.[source >> 3] ?? 0)) & (1 << (source & 7)))
          image.data[(row * width + column) * 4 + 3] = 255;
      }
    ctx.putImageData(image, 0, 0);
    bitmaps.set(key, canvas);
    bytes += width * height * 4;
    while (bytes > MASK_CACHE_BYTES && bitmaps.size > 1) {
      const [key, old] = bitmaps.entries().next().value!;
      bytes -= old.width * old.height * 4;
      bitmaps.delete(key);
      old.width = old.height = 0;
    }
    return canvas;
  };
  return {
    hasTerrain(view: InstantClipView) {
      for (let p = 0; p < owners.length; p++) {
        const owner = owners[p], planeY = WORLD_TOP + (p - 1) * WORLD_HEIGHT;
        const cy0 = Math.max(0, Math.floor((view.y - planeY) / 512));
        const cy1 = Math.min(47, Math.ceil((view.y + view.height * view.scale - planeY) / 512) - 1);
        const cx0 = Math.floor((view.x + owner.width * 256) / 512);
        const cx1 = Math.ceil((view.x + view.width * view.scale + owner.width * 256) / 512) - 1;
        for (let cy = cy0; cy <= cy1; cy++)
          for (let cx = cx0; cx <= cx1; cx++)
            if (owner.owners[cy * owner.width + ((cx % owner.width) + owner.width) % owner.width] >= 0)
              return true;
      }
      return false;
    },
    draw(
      ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
      image: CanvasImageSource,
      view: InstantClipView,
    ) {
      const { x, y, scale, width, height } = view;
      // Raster bounds for overlap; world bounds keep source crops stable
      // across subpixel camera changes and translated parallel worlds.
      const coverage: Array<[number, number, number, number, number, number, number, number]> = [];
      ctx.save();
      ctx.beginPath();
      for (let p = 0; p < owners.length; p++) {
        const owner = owners[p],
          planeY = WORLD_TOP + (p - 1) * WORLD_HEIGHT;
        const cy0 = Math.max(0, Math.floor((y - planeY) / 512));
        const cy1 = Math.min(
          47,
          Math.ceil((y + height * scale - planeY) / 512) - 1,
        );
        const cx0 = Math.floor((x + owner.width * 256) / 512);
        const cx1 = Math.ceil((x + width * scale + owner.width * 256) / 512) - 1;
        for (let cy = cy0; cy <= cy1; cy++) {
          let start = -Infinity;
          for (let cx = cx0; cx <= cx1 + 1; cx++) {
            const localX = ((cx % owner.width) + owner.width) % owner.width;
            const owns =
              cx <= cx1 && owner.owners[cy * owner.width + localX] >= 0;
            if (owns && start === -Infinity) start = cx;
            if (!owns && start !== -Infinity) {
              // Match the shader's ownership at each display pixel's center.
              // Fractional Canvas clips antialias chunk edges, exposing square
              // outlines around isolated terrain during animated zooms.
              const left = Math.max(0, Math.ceil((start * 512 - owner.width * 256 - x) / scale - .5));
              const right = Math.min(width, Math.ceil((cx * 512 - owner.width * 256 - x) / scale - .5));
              const top = Math.max(0, Math.ceil((planeY + cy * 512 - y) / scale - .5));
              const bottom = Math.min(height, Math.ceil((planeY + (cy + 1) * 512 - y) / scale - .5));
              if (right > left && bottom > top) {
                ctx.rect(left, top, right - left, bottom - top);
                coverage.push([left, top, right, bottom,
                  start * 512 - owner.width * 256, planeY + cy * 512,
                  cx * 512 - owner.width * 256, planeY + (cy + 1) * 512]);
              }
              start = -Infinity;
            }
          }
        }
      }
      ctx.clip();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(image, 0, 0);
      ctx.restore();
      ctx.save();
      ctx.globalCompositeOperation = "destination-out";
      ctx.imageSmoothingEnabled = false;
      if (!index && masks.length) {
        const built = new Flatbush(masks.length);
        for (const mask of masks) built.add(mask.x, mask.y, mask.x + mask.width, mask.y + mask.height);
        built.finish();
        index = built;
      }
      for (const id of index?.search(
        x,
        y,
        x + width * scale,
        y + height * scale,
      ) ?? []) {
        const mask = masks[id];
        // Static scenes often span millions of pixels but have no generated
        // terrain beneath them. They cannot erase this draw. Test the actual
        // raster footprint, padded for fractional bitmap edges, so nearby
        // masks retain exactly the same antialiasing as the original pass.
        const left = Math.floor((mask.x - x) / scale) - 1;
        const top = Math.floor((mask.y - y) / scale) - 1;
        const right = Math.ceil((mask.x + mask.width - x) / scale) + 1;
        const bottom = Math.ceil((mask.y + mask.height - y) / scale) + 1;
        const padding = Math.ceil((scale + 1) / MASK_PAGE_SIZE) * MASK_PAGE_SIZE;
        let cropLeft = mask.width, cropTop = mask.height, cropRight = 0, cropBottom = 0;
        for (const [l, t, r, b, wl, wt, wr, wb] of coverage) {
          if (left >= r || right <= l || top >= b || bottom <= t) continue;
          cropLeft = Math.min(cropLeft, wl - mask.x - padding);
          cropTop = Math.min(cropTop, wt - mask.y - padding);
          cropRight = Math.max(cropRight, wr - mask.x + padding);
          cropBottom = Math.max(cropBottom, wb - mask.y + padding);
        }
        if (cropRight <= cropLeft || cropBottom <= cropTop) continue;
        // Native cooking touches at most 512px at a time. Expanding a complete
        // scene here used to allocate tens of MiB and scan millions of pixels
        // for a single leaf, repeatedly evicting the other large scene masks.
        // Fixed pages share work between neighbouring leaves and placements.
        if (scale === 1 && width <= 512 && height <= 512) {
          const left = Math.max(0, x - mask.x), top = Math.max(0, y - mask.y);
          const right = Math.min(mask.width, x + width - mask.x);
          const bottom = Math.min(mask.height, y + height - mask.y);
          const dx = mask.x - x, dy = mask.y - y;
          if (right <= left || bottom <= top) continue;
          if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
            // Fractional destination-out draws blend their outer edges. One
            // tight crop preserves that coverage without introducing internal
            // page seams. A native request needs at most 513x513 source pixels.
            const cropX = Math.floor(left), cropY = Math.floor(top);
            ctx.drawImage(bitmap(mask, cropX, cropY, Math.ceil(right) - cropX, Math.ceil(bottom) - cropY),
              dx + cropX, dy + cropY);
            continue;
          }
          for (let py = Math.floor(top / MASK_PAGE_SIZE) * MASK_PAGE_SIZE; py < bottom; py += MASK_PAGE_SIZE)
            for (let px = Math.floor(left / MASK_PAGE_SIZE) * MASK_PAGE_SIZE; px < right; px += MASK_PAGE_SIZE) {
              const page = bitmap(mask, px, py,
                Math.min(MASK_PAGE_SIZE, mask.width - px), Math.min(MASK_PAGE_SIZE, mask.height - py));
              ctx.drawImage(page, dx + px, dy + py);
            }
          continue;
        }
        // Cache one page-aligned crop of the generated footprint, with enough
        // halo for a display pixel. Keep the original source/destination
        // mapping so fractional nearest sampling and outer edges are unchanged.
        const cropX = Math.max(0, Math.floor(cropLeft / MASK_PAGE_SIZE) * MASK_PAGE_SIZE);
        const cropY = Math.max(0, Math.floor(cropTop / MASK_PAGE_SIZE) * MASK_PAGE_SIZE);
        cropRight = Math.min(mask.width, Math.ceil(cropRight / MASK_PAGE_SIZE) * MASK_PAGE_SIZE);
        cropBottom = Math.min(mask.height, Math.ceil(cropBottom / MASK_PAGE_SIZE) * MASK_PAGE_SIZE);
        if (cropRight <= cropX || cropBottom <= cropY) continue;
        ctx.drawImage(
          bitmap(mask, cropX, cropY, cropRight - cropX, cropBottom - cropY),
          -cropX, -cropY, mask.width, mask.height,
          (mask.x - x) / scale,
          (mask.y - y) / scale,
          mask.width / scale,
          mask.height / scale,
        );
      }
      ctx.restore();
    },
    dispose() {
      for (const canvas of bitmaps.values()) canvas.width = canvas.height = 0;
      bitmaps.clear();
      index = undefined;
      bytes = 0;
    },
  };
}
