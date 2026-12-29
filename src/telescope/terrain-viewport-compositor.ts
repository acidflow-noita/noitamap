import { createInstantClip, terrain2D, terrainSurface } from './instant-terrain-clip';
import { WORLD_HEIGHT, WORLD_TOP, type TerrainOwnership, type VerticalPlane } from './terrain-metadata';
import type { StaticTerrainMask } from './static-terrain-mask';

export interface TerrainViewportPlan {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
  /** A padded frame during outward movement. Never used as a resting view. */
  temporaryView?: boolean;
  /** The camera is crossing this area once on its way to a search result. */
  inFlight?: boolean;
  /** A crop uses its parent's pixel coordinates so floating-point shader
   * sampling remains identical to rendering the complete parent viewport. */
  samplingPlan?: { x: number; y: number; pixelWidth: number; pixelHeight: number };
}

export interface TerrainViewportInputs {
  worldCacheKey?: string;
  clippingVariant?: string;
  labFloors?: readonly import('../liquids/lab-floor').LabFloor[];
  owners: Pick<TerrainOwnership, 'width' | 'owners'>[];
  masks: StaticTerrainMask[];
  center: number;
}

/** Horizontal wrapping and absolute-world noise already belong to the shader.
 * One viewport therefore needs at most three draws, not one job per OSD tile
 * or parallel world. Every adjacent strip uses the same integer screen edge. */
export function terrainViewportStrips(plan: TerrainViewportPlan, center: number) {
  const strips = [];
  for (const plane of [-1, 0, 1] as VerticalPlane[]) {
    const top = WORLD_TOP + plane * WORLD_HEIGHT;
    const sample = plan.samplingPlan, grid = sample ?? plan;
    const sampleStart = Math.max(0, Math.min(grid.pixelHeight, Math.ceil((top - grid.y) / plan.scale - 0.5)));
    const sampleEnd = Math.max(0, Math.min(grid.pixelHeight, Math.ceil((top + WORLD_HEIGHT - grid.y) / plan.scale - 0.5)));
    const offsetY = sample ? Math.round((plan.y - sample.y) / plan.scale) : 0;
    const start = Math.max(0, Math.min(plan.pixelHeight, sampleStart - offsetY));
    const end = Math.max(0, Math.min(plan.pixelHeight, sampleEnd - offsetY));
    if (end <= start) continue;
    const y = plan.y + start * plan.scale;
    const height = end - start;
    const sampleWidth = sample?.pixelWidth ?? plan.pixelWidth, sampleHeight = sampleEnd - sampleStart;
    strips.push({ plane, offsetY: start, view: {
      x: plan.x, y, width: plan.pixelWidth, height, scale: plan.scale,
      camX: (sample?.x ?? plan.x) + sampleWidth * plan.scale / 2 + center * 512,
      camY: (sample ? sample.y + sampleStart * plan.scale : y) + sampleHeight * plan.scale / 2 + 7168,
      camZ: 1 / plan.scale, pw: 0, pwVertical: 0,
      edgeNoise: true, materialTextures: true, engineTerrain: true,
      ...(sample ? { sampleWidth, sampleHeight,
        sampleOffsetX: Math.round((plan.x - sample.x) / plan.scale),
        sampleOffsetY: offsetY + start - sampleStart } : {}),
    } });
  }
  return strips;
}

/** Split long draws without changing any sample's original camera coordinates. */
export function* terrainViewportBands(plan: TerrainViewportPlan) {
  const { pixelWidth, pixelHeight, scale } = plan;
  const rows = Math.max(1, Math.floor((256 * 1024) / pixelWidth));
  if (pixelHeight <= rows) { yield { row: 0, part: plan }; return; }
  const samplingPlan = plan.samplingPlan ?? { x: plan.x, y: plan.y, pixelWidth, pixelHeight };
  for (let row = 0; row < pixelHeight; row += rows) {
    const height = Math.min(rows, pixelHeight - row);
    yield { row, part: { ...plan, y: plan.y + row * scale, height: height * scale, pixelHeight: height, samplingPlan } };
  }
}

/** The 2D fallback assembles the same strips off the UI thread. */
export async function renderWorkerViewport(plan: TerrainViewportPlan,
  draw: (part: TerrainViewportPlan) => OffscreenCanvas, nextStrip: () => Promise<void>): Promise<ImageBitmap> {
  if (plan.pixelWidth * plan.pixelHeight <= 256 * 1024) return draw(plan).transferToImageBitmap();
  const surface = new OffscreenCanvas(plan.pixelWidth, plan.pixelHeight);
  try {
    const output = surface.getContext('2d', { willReadFrequently: true })!;
    for (const { row, part } of terrainViewportBands(plan)) {
      if (row) await nextStrip();
      const strip = draw(part).transferToImageBitmap();
      try { output.drawImage(strip, 0, row); } finally { strip.close(); }
    }
    return surface.transferToImageBitmap();
  } finally { surface.width = surface.height = 0; }
}

function createRaster(inputs: TerrainViewportInputs) {
  const clip = createInstantClip(inputs.owners, inputs.masks);
  const surface = terrainSurface();
  const scratch = terrainSurface();
  // This compositor reads WebGL into a 2D mask and returns its pixels.
  // A CPU-backed surface avoids queuing a second set of GPU canvases alongside
  // the viewer on software adapters, particularly when the camera resizes.
  const output = terrain2D(surface, { willReadFrequently: true });
  const context = terrain2D(scratch, { willReadFrequently: true });
  return { clip, surface, scratch, output, context };
}

/** Direct GPU presentation uses its own packed masks. Build this second
 * index and the two canvases only for a software frame or a weather read. */
export function createTerrainViewportCompositor(inputs: TerrainViewportInputs) {
  let raster: ReturnType<typeof createRaster> | undefined;
  function reset(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, width: number, height: number) {
    const canvas = ctx.canvas;
    if (canvas.width === width && canvas.height === height) ctx.clearRect(0, 0, width, height);
    else {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    }
  }
  return {
    render(resources: { setPlane(plane: VerticalPlane): void; render(view: any): any }, plan: TerrainViewportPlan) {
      if (![plan.x, plan.y, plan.scale, plan.pixelWidth, plan.pixelHeight].every(Number.isFinite)
        || plan.scale <= 0 || !Number.isInteger(plan.pixelWidth) || !Number.isInteger(plan.pixelHeight)
        || plan.pixelWidth < 1 || plan.pixelHeight < 1) throw new Error('Invalid terrain viewport');
      const { clip, surface, scratch, output, context } = raster ??= createRaster(inputs);
      reset(output, plan.pixelWidth, plan.pixelHeight);
      output.imageSmoothingEnabled = false;
      for (const { plane, offsetY, view } of terrainViewportStrips(plan, inputs.center)) {
        if (!clip.hasTerrain(view)) continue;
        resources.setPlane(plane);
        const image = resources.render(view);
        if (!image) throw new Error('GPU viewport draw unavailable');
        reset(context, view.width, view.height);
        clip.draw(context, image, view);
        output.drawImage(scratch, 0, offsetY);
      }
      return surface;
    },
    dispose() {
      if (!raster) return;
      const { clip, surface, scratch } = raster;
      raster = undefined;
      clip.dispose();
      surface.width = surface.height = scratch.width = scratch.height = 0;
    },
  };
}
