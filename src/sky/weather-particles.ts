import type { RainSettings } from './start-state';
import type { MatteRect } from './matte';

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
  const row = Math.floor(y / 512) + 14;
  if (row < 0 || row >= map.pixels.length / map.width) return true;
  const i = row * map.width + ((col % map.width) + map.width) % map.width;
  return !dryBiomes.has(map.pixels[i] & 0xffffff);
}

export function weatherMaskRect(view: MatteRect): MatteRect {
  // The native emitter picks a point up to 512 px above the camera and probes
  // up to another 512 px above that point. Keep this work
  // bounded even on ultrawide monitors and aligned with the sky matte's mips.
  const margin = 256;
  const step = Math.max(2, view.step, 2 ** Math.ceil(Math.log2((view.width * view.step + 2 * margin) / 512)));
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

export const particleLimit = 768;
const dt = 1 / 60;
const maxAge = 12 * 60;

/** Noita advances its shared CRT stream when it emits into the loaded area.
 * A map has no game RNG history. Use a repeatable sample of the same stream. */
export class RainParticles {
  readonly x = new Float32Array(particleLimit);
  readonly y = new Float32Array(particleLimit);
  readonly vx = new Float32Array(particleLimit);
  readonly vy = new Float32Array(particleLimit);
  private readonly age = new Uint16Array(particleLimit);
  count = 0;
  private random: number;
  private impactRandom: number;
  private readonly right: number;
  private readonly bottom: number;

  constructor(readonly settings: RainSettings, readonly view: MatteRect, private roof: Roof, seed: number) {
    this.random = seed >>> 0;
    this.impactRandom = 1 + (this.random % 2147483646);
    this.right = view.x + view.width * view.step;
    this.bottom = view.y + view.height * view.step;
  }
  private next() {
    this.random = (Math.imul(this.random, 214013) + 2531011) >>> 0;
    return ((this.random >>> 16) & 32767) / 32767;
  }
  private ceiling(x: number) {
    return this.roof.heights[Math.floor((x - this.roof.left) / this.roof.step)] ?? -Infinity;
  }
  private impactDraw() {
    this.impactRandom = (this.impactRandom * 16807) % 2147483647;
    return this.impactRandom / 2147483647;
  }
  private emit(ticksAgo: number, wind: number) {
    // The game distributes attempts across the loaded viewport plus 1024 px
    // on each side. Off-screen attempts never allocate a map particle.
    let x = this.view.x - 1024 + this.next() * (this.right - this.view.x + 2048);
    const startY = this.view.y - 512 + Math.min(512, Math.floor(this.next() * 513));
    const vy = this.settings.speedMin + this.next() * (this.settings.speedMax - this.settings.speedMin);
    const vx = (0.8 + this.next() * 0.4) * wind * 100;
    const time = ticksAgo * dt;
    const startX = x;
    x += vx * time;
    const y = startY + time * (vy + this.settings.gravity * (time - dt) / 2);
    if (y >= this.bottom || y >= this.ceiling(x) || startY >= this.ceiling(startX) ||
        this.count >= particleLimit) return;
    // A stationary first frame can include drops born before opening the map.
    // Check their path across each intervening roof column, including overhangs.
    if (ticksAgo && vx) {
      const n = Math.ceil(Math.abs(x - startX) / this.roof.step);
      for (let i = 1; i < n; i++) {
        const t = time * i / n;
        if (startY + t * (vy + this.settings.gravity * (t - dt) / 2) >=
            this.ceiling(startX + vx * t)) return;
      }
    }
    const i = this.count++;
    this.x[i] = x; this.y[i] = y; this.vx[i] = vx; this.vy[i] = vy + this.settings.gravity * time;
    this.age[i] = ticksAgo;
  }
  warm(wind: number, ticksSinceStart = maxAge) {
    // Solve for the slowest drop to cross the visible height. Do not replay
    // 60Hz frames or draw a blank screen while a new camera fills.
    const { speedMin, gravity, perTick } = this.settings;
    const seconds = (Math.sqrt(speedMin ** 2 + 2 * gravity * (this.bottom - this.view.y + 514)) - speedMin) / gravity;
    const ticks = Math.min(maxAge, ticksSinceStart, Math.ceil(seconds * 60));
    for (let age = ticks; age > 0; age--)
      for (let i = 0; i < perTick; i++) this.emit(age, wind);
  }
  tick(wind: number, emitting = true) {
    if (emitting) for (let n = 0; n < this.settings.perTick; n++) this.emit(0, wind);
    for (let i = this.count - 1; i >= 0; i--) {
      const x = this.x[i] + this.vx[i] * dt;
      const y = this.y[i] + this.vy[i] * dt;
      const floor = this.ceiling(x);
      if (this.settings.liquid && y >= floor && floor > this.view.y && floor < this.bottom &&
          this.y[i] <= floor && this.vy[i] > 0 && this.age[i] < maxAge) {
        let vx = this.vx[i];
        if (Math.abs(vx) < 10) vx += this.impactDraw() * 20 - 10;
        const damping = 0.1 + this.impactDraw() * 0.2;
        if ((vx * vx + this.vy[i] ** 2) * damping ** 2 >= 100) {
          this.x[i] = x; this.y[i] = floor - 1; this.vx[i] = vx * damping;
          this.vy[i] *= -damping; this.age[i]++;
          continue;
        }
      }
      if (y >= this.bottom || this.age[i]++ >= maxAge || y >= floor) {
        const last = --this.count;
        this.x[i] = this.x[last]; this.y[i] = this.y[last]; this.vx[i] = this.vx[last];
        this.vy[i] = this.vy[last]; this.age[i] = this.age[last];
      } else {
        this.x[i] = x; this.y[i] = y;
        this.vy[i] += this.settings.gravity * dt;
      }
    }
  }
  draw(ctx: OffscreenCanvasRenderingContext2D) {
    const { x, y, width, height, step } = this.view;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = this.settings.color;
    for (let i = 0; i < this.count; i++) {
      if (this.x[i] < x || this.x[i] >= this.right || this.y[i] < y) continue;
      const px = Math.floor((this.x[i] - x) / step), py = Math.floor((this.y[i] - y) / step);
      const length = this.settings.long ? Math.max(1, Math.round(this.vy[i] * dt / step)) : 1;
      // Keep game pixels square, including the tail of a windswept streak.
      const dx = this.vx[i] / Math.max(1, this.vy[i]);
      if (length === 1 || Math.abs(dx) * length < 0.5) ctx.fillRect(px, py - length + 1, 1, length);
      else for (let j = 0; j < length; j++) ctx.fillRect(px - Math.round(j * dx), py - j, 1, 1);
    }
  }
}
