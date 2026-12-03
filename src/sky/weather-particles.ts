import type { RainSettings } from './start-state';
import type { MatteRect } from './matte';
import { writeParticleVertices } from '../portals/runtime/portal-physics.mjs';

export type RainTerrain = {
  pixels: Uint32Array;
  width: number;
  surfaceCells?: Uint16Array;
  landmarks?: import('../telescope/ng-plus-surface-landmarks').NGPlusSurfaceLandmarkMask[];
};

export type Roof = { left: number; step: number; heights: Float32Array };
type SurfaceSample = (x: number, y: number) => number | undefined;

// has_rain="0" in the biome XML files registered in _biomes_all.xml.
const dryBiomes = new Set([0x775ddb, 0x3d3d3d, 0x684c4c, 0x42244d, 0xcc9944,
  0x968f5f, 0x968f96, 0xc88f5f, 0x967f5f, 0x167f5f, 0x967f11, 0xeba500,
  0x6db55a, 0x6db55b, 0x6db55c, 0x6db55d, 0x6db55e, 0x6db55f, 0x5f8fab, 0xb70000]);

function allowsRain(map: RainTerrain, x: number, y: number) {
  const col = Math.floor(x / 512) + map.width / 2;
  // Noita extends the edge biome rows into Heaven and Hell.
  const row = Math.max(0, Math.min(map.pixels.length / map.width - 1, Math.floor(y / 512) + 14));
  const i = row * map.width + ((col % map.width) + map.width) % map.width;
  return !dryBiomes.has(map.pixels[i] & 0xffffff);
}

export function weatherMaskRect(view: MatteRect): MatteRect {
  // The native emitter picks a point up to 512 px above the camera and probes
  // up to another 512 px above that point. Keep this work
  // bounded even on ultrawide monitors and aligned with the sky matte's mips.
  const margin = 256;
  const step = Math.max(2, view.step, 2 ** Math.ceil(Math.log2(Math.max(
    (view.width * view.step + 2 * margin) / 512, (view.height * view.step + 1024) / 1024))));
  const x = Math.floor((view.x - margin) / step) * step, y = Math.floor((view.y - 1024) / step) * step;
  return { x, y, step, width: Math.ceil((view.x + view.width * view.step + margin - x) / step),
    height: Math.ceil((view.y + view.height * view.step - y) / step) };
}

/** Read the foreground once per settled camera. A drop then needs one column
 * lookup per tick, regardless of how complex the roof or pixel scene is. */
export function rainRoof(view: MatteRect, rect: MatteRect, alpha: Uint8Array | null,
  map: RainTerrain, surface?: SurfaceSample): Roof | null {
  if (!alpha && !surface) return null;
  const heights = new Float32Array(rect.width);
  let exposed = false;
  for (let col = 0; col < rect.width; col++) {
    const x = rect.x + (col + 0.5) * rect.step;
    let floor = rect.y + rect.height * rect.step;
    for (let row = 0; row < rect.height; row++) {
      const y = rect.y + row * rect.step;
      if (allowsRain(map, x, y)) {
        const material = surface?.(Math.floor(x), y + (rect.step >> 1));
        if (material === undefined ? (alpha?.[row * rect.width + col] ?? 0) >= 240 : material === 0) continue;
      }
      floor = y;
      break;
    }
    heights[col] = floor;
    if (floor > view.y && x >= view.x && x < view.x + view.width * view.step) exposed = true;
  }
  return exposed ? { left: rect.x, step: rect.step, heights } : null;
}

/** Seed terrain is drawn over the emptied capture. Even translucent cloud
 * material occupies a cell. Air in this layer preserves the captured roof. */
export function addForegroundRoof(roof: Roof, view: MatteRect, rect: MatteRect, rgba: Uint8ClampedArray): boolean {
  let exposed = false;
  const right = view.x + view.width * view.step;
  for (let x = 0; x < rect.width; x++) {
    const end = Math.min(rect.height, Math.ceil((roof.heights[x] - rect.y) / rect.step));
    for (let y = 0; y < end; y++) {
      if (rgba[(y * rect.width + x) * 4 + 3] > 0) {
        roof.heights[x] = rect.y + y * rect.step;
        break;
      }
    }
    const worldX = rect.x + (x + 0.5) * rect.step;
    if (worldX >= view.x && worldX < right && roof.heights[x] > view.y) exposed = true;
  }
  return exposed;
}

export const particleLimit = 768;
const dt = 1 / 60;
// Only the cold sample has a work budget. Live particles fall until they
// hit terrain or leave the simulated area.
const maxWarmTicks = 720;

/** Noita advances its shared CRT stream when it emits into the loaded area.
 * A map has no game RNG history. Use a repeatable sample of the same stream. */
export class RainParticles {
  readonly x = new Float32Array(particleLimit);
  readonly y = new Float32Array(particleLimit);
  readonly vx = new Float32Array(particleLimit);
  readonly vy = new Float32Array(particleLimit);
  readonly prevX = new Float32Array(particleLimit);
  readonly prevY = new Float32Array(particleLimit);
  private readonly appearance = new Uint8Array(particleLimit);
  private readonly vertices = new Float32Array(8);
  private readonly palette: string[];
  count = 0;
  private random: number;
  private visualRandom: number;
  private right: number;
  private bottom: number;

  constructor(readonly settings: RainSettings, public view: MatteRect, private roof: Roof, seed: number, public camera = view) {
    this.random = seed >>> 0;
    this.visualRandom = this.random ^ 0xd1b54a35;
    this.palette = [settings.color];
    if (settings.type === 'snow') this.palette.push('#81b0d2');
    if (settings.type === 'slush') this.palette.push('#678da8');
    if (settings.type === 'slime') this.palette.push('#95286abf', '#bc3083bf');
    this.right = view.x + view.width * view.step;
    this.bottom = view.y + view.height * view.step;
  }
  private nextInt() {
    this.random = (Math.imul(this.random, 214013) + 2531011) >>> 0;
    return (this.random >>> 16) & 32767;
  }
  private next() {
    return this.nextInt() / 32767;
  }
  private ceiling(x: number) {
    return this.roof.heights[Math.floor((x - this.roof.left) / this.roof.step)] ?? -Infinity;
  }
  private hitsRoof(x0: number, y0: number, x: number, y: number, curve = 0) {
    const { left, step, heights } = this.roof;
    const last = Math.floor((x - left) / step);
    if (y >= (heights[last] ?? -Infinity)) return true;
    const direction = x > x0 ? 1 : -1;
    // Falling Y is monotone. Check each column where the drop exits it,
    // including a thin ledge crossed between two ticks.
    for (let col = Math.floor((x0 - left) / step); col !== last; col += direction) {
      const edge = left + (col + (direction > 0 ? 1 : 0)) * step;
      const fraction = (edge - x0) / (x - x0);
      if (y0 + fraction * (y - y0 - curve * (1 - fraction)) >= (heights[col] ?? -Infinity)) return true;
    }
    return false;
  }
  private emit(ticksAgo: number, wind: number, overlap?: MatteRect) {
    // The game distributes attempts across the loaded viewport plus 1024 px
    // on each side. Off-screen attempts never allocate a map particle.
    let x = Math.trunc(this.camera.x - 1024 + this.next() * (this.camera.width * this.camera.step + 2048));
    const startY = this.camera.y - 512 + this.nextInt() % 513;
    const vy = this.settings.speedMin + this.next() * (this.settings.speedMax - this.settings.speedMin);
    const vx = (0.8 + this.next() * 0.4) * wind * 100;
    const time = ticksAgo * dt;
    const startX = x;
    // Test the same coordinates that the float32 particle buffers will draw.
    // At Heaven altitudes rounding can otherwise put a surviving drop on a roof.
    x = Math.fround(x + vx * time);
    const y = Math.fround(startY + time * (vy + this.settings.gravity * (time - dt) / 2));
    if (y >= this.bottom || this.count >= particleLimit) return;
    if (overlap && x >= overlap.x && x < overlap.x + overlap.width * overlap.step &&
        y >= overlap.y - 512 && y < overlap.y + overlap.height * overlap.step) return;
    // A stationary first frame can include drops born before opening the map.
    // Check their path across each intervening roof column, including overhangs.
    if (this.hitsRoof(startX, startY, x, y, this.settings.gravity * time * time / 2)) return;
    const i = this.count++;
    this.x[i] = x; this.y[i] = y; this.vx[i] = vx; this.vy[i] = vy + this.settings.gravity * time;
    this.prevX[i] = x - vx * dt;
    this.prevY[i] = y - (this.vy[i] - this.settings.gravity * dt) * dt;
    // The material factory samples the reachable 33x33 texture and separately
    // chooses whether to snap the particle's drawing position to the grid.
    this.visualRandom = (Math.imul(this.visualRandom, 1664525) + 1013904223) >>> 0;
    const sample = (this.visualRandom >>> 8) % 1089;
    let tint = 0;
    if (this.palette.length === 2) tint = sample >= 876 ? 1 : 0;
    if (this.palette.length === 3) tint = sample < 418 ? 0 : sample < 757 ? 1 : 2;
    this.appearance[i] = tint | ((this.visualRandom >>> 30) === 0 ? 4 : 0);
  }
  warm(wind: number, overlap?: MatteRect) {
    // An opened map samples weather already in flight. Distribute the bounded
    // sample across the entire transit time, including the bottom of tall views.
    const { speedMin, gravity, perTick } = this.settings;
    const seconds = (Math.sqrt(speedMin ** 2 + 2 * gravity * (this.bottom - this.camera.y + 514)) - speedMin) / gravity;
    const travel = Math.ceil(seconds * 60), samples = Math.min(maxWarmTicks, travel);
    for (let t = 0; t < samples && this.count < particleLimit; t++)
      for (let i = 0; i < perTick; i++) this.emit(Math.round((t + this.next()) * travel / samples), wind, overlap);
  }
  private remove(i: number) {
    const last = --this.count;
    this.x[i] = this.x[last]; this.y[i] = this.y[last];
    this.prevX[i] = this.prevX[last]; this.prevY[i] = this.prevY[last];
    this.vx[i] = this.vx[last]; this.vy[i] = this.vy[last];
    this.appearance[i] = this.appearance[last];
  }
  move(view: MatteRect, roof: Roof, wind: number, camera = view) {
    const previous = this.view;
    this.view = view;
    this.roof = roof;
    this.camera = camera;
    this.right = view.x + view.width * view.step;
    this.bottom = view.y + view.height * view.step;
    for (let i = this.count - 1; i >= 0; i--) {
      if (this.y[i] >= this.bottom || this.y[i] >= this.ceiling(this.x[i])) this.remove(i);
    }
    if (view.x < previous.x || view.y < previous.y || this.right > previous.x + previous.width * previous.step
        || this.bottom > previous.y + previous.height * previous.step) this.warm(wind, previous);
  }
  tick(wind: number, emitting = true) {
    if (emitting) for (let n = 0; n < this.settings.perTick; n++) this.emit(0, wind);
    for (let i = this.count - 1; i >= 0; i--) {
      const x = Math.fround(this.x[i] + this.vx[i] * dt);
      const y = Math.fround(this.y[i] + this.vy[i] * dt);
      if (y >= this.bottom || this.hitsRoof(this.x[i], this.y[i], x, y)) {
        this.remove(i);
      } else {
        this.prevX[i] = this.x[i]; this.prevY[i] = this.y[i];
        this.x[i] = x; this.y[i] = y;
        this.vy[i] += this.settings.gravity * dt;
      }
    }
  }
  draw(ctx: OffscreenCanvasRenderingContext2D) {
    const { x, y, width, height, step } = this.view;
    ctx.clearRect(0, 0, width * step, height * step);
    const p = { drawLong: this.settings.long, cellType: 'liquid', alpha: 1, life: 1,
      onGrid: false, x: 0, y: 0, prevX: 0, prevY: 0 };
    const v = this.vertices;
    for (let tint = 0; tint < this.palette.length; tint++) {
      ctx.fillStyle = this.palette[tint];
      ctx.beginPath();
      for (let i = 0; i < this.count; i++) {
        if ((this.appearance[i] & 3) !== tint || this.x[i] < x || this.x[i] >= this.right || this.y[i] < y) continue;
        p.x = this.x[i]; p.y = this.y[i];
        p.prevX = this.prevX[i]; p.prevY = this.prevY[i];
        p.onGrid = !!(this.appearance[i] & 4);
        writeParticleVertices(p, false, v);
        ctx.moveTo(v[0] - x, v[1] - y);
        ctx.lineTo(v[2] - x, v[3] - y);
        ctx.lineTo(v[4] - x, v[5] - y);
        ctx.lineTo(v[6] - x, v[7] - y);
        ctx.closePath();
      }
      ctx.fill();
    }
  }
}
