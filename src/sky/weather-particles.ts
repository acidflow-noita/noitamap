import type { RainSettings } from './start-state';
import type { MatteRect } from './matte';
import type { WeatherDeposits } from './weather-deposits';
import { isWeatherMaterialId } from './weather-native-stains';
import { capturedWaterIn, weatherWaterId } from './weather-captured-water';
import { particleQuad, writeParticleVertices } from '../portals/runtime/portal-physics.mjs';

export type RainTerrain = {
  pixels: Uint32Array;
  width: number;
  capture?: import('./modes').SkyMode;
  surfaceCells?: Uint16Array;
  landmarks?: import('../telescope/ng-plus-surface-landmarks').NGPlusSurfaceLandmarkMask[];
};

export type Roof = { left: number; step: number; heights: Float32Array; solid?: Uint8Array;
  terrainAt?: (x: number, y: number) => boolean | undefined;
  /** The visible, non-air material at a native world pixel, when its identity is known. */
  materialAt?: (x: number, y: number) => number | undefined;
  /** True for verified ordinary water, false for known other material, undefined for unknown pixels. */
  waterAt?: (x: number, y: number) => boolean | undefined;
  /** One read for the deposit simulation: air (0), occupied (1), or proven water (3). */
  contactAt?: (x: number, y: number) => 0 | 1 | 3 | undefined;
  /** Original and displayed ARGB at a verified captured material pixel. */
  stainBaseAt?: (x: number, y: number) => { original: number; current: number } | undefined };
type SurfaceSample = (x: number, y: number) => number | undefined;

// has_rain="0" in the biome XML files registered in _biomes_all.xml.
const dryBiomes = new Set([0x775ddb, 0x3d3d3d, 0x684c4c, 0x42244d, 0xcc9944,
  0x968f5f, 0x968f96, 0xc88f5f, 0x967f5f, 0x167f5f, 0x967f11, 0xeba500,
  0x6db55a, 0x6db55b, 0x6db55c, 0x6db55d, 0x6db55e, 0x6db55f, 0x5f8fab, 0xb70000]);

export function allowsRain(map: RainTerrain, x: number, y: number) {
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
  const w = view.width * view.step + 2 * margin, h = view.height * view.step + 1024;
  const step = Math.max(2, view.step, 2 ** Math.ceil(Math.log2(Math.max(w / 512, h / 1024))));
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
  const solid = new Uint8Array(rect.width);
  let exposed = false;
  for (let col = 0; col < rect.width; col++) {
    const x = rect.x + (col + 0.5) * rect.step;
    let floor = rect.y + rect.height * rect.step;
    for (let row = 0; row < rect.height;) {
      const y = rect.y + row * rect.step;
      if (!allowsRain(map, x, y)) { floor = y; break; }
      // has_rain is constant throughout a 512-pixel biome cell. Most of this
      // column is clear sky leading down from the emitter.
      const end = Math.min(rect.height, Math.ceil(((Math.floor(y / 512) + 1) * 512 - rect.y) / rect.step));
      for (; row < end; row++) {
        const sampleY = rect.y + row * rect.step;
        const material = surface?.(Math.floor(x), sampleY + (rect.step >> 1));
        if (material === undefined ? (alpha?.[row * rect.width + col] ?? 0) >= 240 : material === 0) continue;
        if (material !== undefined || alpha) solid[col] = 1;
        floor = sampleY;
        break;
      }
      if (row < end) break;
    }
    heights[col] = floor;
    if (floor > view.y && x >= view.x && x < view.x + view.width * view.step) exposed = true;
  }
  if (!exposed) return null;
  const capturedWater = capturedWaterIn(map, rect);
  // Retain the two-dimensional occupancy under the first hit. A column
  // height alone cannot distinguish a cave wall from air beneath a ledge.
  return {
    left: rect.x, step: rect.step, heights, solid,
    materialAt: surface && rect.step === 1 ? (x, y) => {
      if (x < rect.x || y < rect.y || x >= rect.x + rect.width || y >= rect.y + rect.height) return;
      const id = surface(Math.floor(x), Math.floor(y));
      return isWeatherMaterialId(id) ? id : undefined;
    } : undefined,
    waterAt: surface || capturedWater ? (x, y) => {
      if (x < rect.x || y < rect.y || x >= rect.x + rect.width * rect.step || y >= rect.y + rect.height * rect.step) return;
      const id = surface?.(Math.floor(x), Math.floor(y));
      return id === undefined ? capturedWater?.(x, y) : id === weatherWaterId;
    } : undefined,
    contactAt(x, y) {
      const col = Math.floor((x - rect.x) / rect.step), row = Math.floor((y - rect.y) / rect.step);
      if (col < 0 || col >= rect.width || row < 0 || row >= rect.height) return;
      const material = surface?.(Math.floor(x), Math.floor(y));
      if (material !== undefined) return material === 0 ? 0 : material === weatherWaterId ? 3 : 1;
      if (capturedWater?.(x, y)) return 3;
      return (alpha?.[row * rect.width + col] ?? 0) < 240 ? 1 : 0;
    },
    terrainAt(x, y) {
      const col = Math.floor((x - rect.x) / rect.step), row = Math.floor((y - rect.y) / rect.step);
      if (col < 0 || col >= rect.width || row < 0 || row >= rect.height) return;
      const cx = rect.x + col * rect.step + (rect.step >> 1);
      const cy = rect.y + row * rect.step + (rect.step >> 1);
      const material = surface?.(cx, cy);
      return material === undefined ? (alpha?.[row * rect.width + col] ?? 0) < 240 : material !== 0;
    }
  };
}

/** Seed terrain is drawn over the emptied capture. Even translucent cloud
 * material occupies a cell. Air in this layer preserves the captured roof. */
export function addForegroundRoof(roof: Roof, view: MatteRect, rect: MatteRect, rgba: Uint8ClampedArray): boolean {
  const background = roof.terrainAt;
  const contact = roof.contactAt;
  if (contact) roof.contactAt = (x, y) => {
    const col = Math.floor((x - rect.x) / rect.step), row = Math.floor((y - rect.y) / rect.step);
    if (col < 0 || col >= rect.width || row < 0 || row >= rect.height) return contact(x, y);
    if (rgba[(row * rect.width + col) * 4 + 3]) return 1;
    const background = contact(x, y);
    return rect.step > 1 && background === 3 ? 1 : background;
  };
  const backgroundMaterial = roof.materialAt, stainBase = roof.stainBaseAt, water = roof.waterAt;
  if (backgroundMaterial || stainBase || water) {
    const covered = (x: number, y: number) => {
      const col = Math.floor((x - rect.x) / rect.step), row = Math.floor((y - rect.y) / rect.step);
      return col >= 0 && col < rect.width && row >= 0 && row < rect.height &&
        (rect.step > 1 || rgba[(row * rect.width + col) * 4 + 3] > 0);
    };
    if (backgroundMaterial) roof.materialAt = (x, y) => covered(x, y) ? undefined : backgroundMaterial(x, y);
    if (stainBase) roof.stainBaseAt = (x, y) => covered(x, y) ? undefined : stainBase(x, y);
    if (water) roof.waterAt = (x, y) => covered(x, y) ? undefined : water(x, y);
  }
  roof.terrainAt = (x, y) => {
    const col = Math.floor((x - rect.x) / rect.step), row = Math.floor((y - rect.y) / rect.step);
    if (col >= 0 && col < rect.width && row >= 0 && row < rect.height && rgba[(row * rect.width + col) * 4 + 3]) return true;
    return background?.(x, y);
  };
  let exposed = false;
  const right = view.x + view.width * view.step;
  for (let x = 0; x < rect.width; x++) {
    const end = Math.min(rect.height, Math.ceil((roof.heights[x] - rect.y) / rect.step));
    for (let y = 0; y < end; y++) {
      if (rgba[(y * rect.width + x) * 4 + 3] > 0) {
        roof.heights[x] = rect.y + y * rect.step;
        if (roof.solid) roof.solid[x] = 1;
        break;
      }
    }
    const worldX = rect.x + (x + 0.5) * rect.step;
    if (worldX >= view.x && worldX < right && roof.heights[x] > view.y) exposed = true;
  }
  return exposed;
}

export const particleLimit = 768;
export function precipitationPalette(settings: RainSettings): string[] {
  if (settings.type === 'snow') return [settings.color, '#81b0d2'];
  if (settings.type === 'slush') return [settings.color, '#678da8'];
  if (settings.type === 'slime') return [settings.color, '#95286abf', '#bc3083bf'];
  return [settings.color];
}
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

  constructor(readonly settings: RainSettings, public view: MatteRect, private roof: Roof, seed: number, public camera = view,
    private readonly deposits?: WeatherDeposits) {
    deposits?.bind(roof, view);
    this.random = seed >>> 0;
    this.visualRandom = this.random ^ 0xd1b54a35;
    this.palette = precipitationPalette(settings);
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
    const roof = this.deposits?.collisionRoof ?? this.roof;
    return roof.heights[Math.floor((x - roof.left) / roof.step)] ?? -Infinity;
  }
  private hitColumn(roof: Roof, x0: number, y0: number, x: number, y: number, curve = 0) {
    const { left, step, heights } = roof;
    const last = Math.floor((x - left) / step);
    const direction = x > x0 ? 1 : -1;
    // Falling Y is monotone. Check each column where the drop exits it,
    // including a thin ledge crossed between two ticks.
    for (let col = Math.floor((x0 - left) / step); col !== last; col += direction) {
      const edge = left + (col + (direction > 0 ? 1 : 0)) * step;
      const fraction = (edge - x0) / (x - x0);
      if (y0 + fraction * (y - y0 - curve * (1 - fraction)) >= (heights[col] ?? -Infinity)) return col;
    }
    if (y >= (heights[last] ?? -Infinity)) return last;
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
    if (y >= this.ceiling(x) || this.hitColumn(this.deposits?.collisionRoof ?? this.roof,
        startX, startY, x, y, this.settings.gravity * time * time / 2) !== undefined) return;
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
  move(view: MatteRect, roof: Roof, wind: number, camera = view, emitting = true) {
    const previous = this.view;
    this.view = view;
    this.roof = roof;
    this.deposits?.bind(roof, view);
    this.camera = camera;
    this.right = view.x + view.width * view.step;
    this.bottom = view.y + view.height * view.step;
    for (let i = this.count - 1; i >= 0; i--) {
      if (this.y[i] >= this.bottom || this.y[i] >= this.ceiling(this.x[i])) this.remove(i);
    }
    if (emitting && (view.x < previous.x || view.y < previous.y || this.right > previous.x + previous.width * previous.step
        || this.bottom > previous.y + previous.height * previous.step)) this.warm(wind, previous);
  }
  tick(wind: number, emitting = true) {
    this.deposits?.tick();
    if (emitting) for (let n = 0; n < this.settings.perTick; n++) this.emit(0, wind);
    const contact = this.deposits?.collisionRoof;
    for (let i = this.count - 1; i >= 0; i--) {
      const x = Math.fround(this.x[i] + this.vx[i] * dt);
      const y = Math.fround(this.y[i] + this.vy[i] * dt);
      const hit = this.hitColumn(contact ?? this.roof, this.x[i], this.y[i], x, y);
      if (hit !== undefined || y >= this.bottom) {
        if (contact && hit !== undefined) {
          let entryY: number | undefined;
          if (hit !== Math.floor(this.x[i] - contact.left)) {
            const edge = contact.left + hit + (x < this.x[i] ? 1 : 0);
            entryY = this.y[i] + (y - this.y[i]) * (edge - this.x[i]) / (x - this.x[i]);
          }
          this.deposits!.land(hit, this.y[i], this.view, this.vx[i], entryY, this.appearance[i] & 3);
        }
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
    this.deposits?.draw(ctx, this.view);
    const p = { drawLong: this.settings.long, cellType: 'liquid', alpha: 1, life: 1,
      onGrid: false, x: 0, y: 0, prevX: 0, prevY: 0 };
    const v = this.vertices;
    const contact = this.deposits?.hasDeposits ? this.deposits.collisionRoof : undefined;
    for (let tint = 0; tint < this.palette.length; tint++) {
      ctx.fillStyle = this.palette[tint];
      ctx.beginPath();
      for (let i = 0; i < this.count; i++) {
        if ((this.appearance[i] & 3) !== tint || this.x[i] < x || this.x[i] >= this.right || this.y[i] < y) continue;
        p.x = this.x[i]; p.y = this.y[i];
        p.onGrid = !!(this.appearance[i] & 4);
        if (!p.drawLong) {
          // Short weather quads are axis-aligned. Use the native anchor and
          // float32 far corners, including at negative world coordinates.
          const q = particleQuad(p);
          ctx.rect(q.x - x, q.y - y, Math.fround(q.x + 1) - q.x, Math.fround(q.y + 1) - q.y);
          continue;
        }
        p.prevX = this.prevX[i]; p.prevY = this.prevY[i];
        writeParticleVertices(p, false, v);
        // The game's long rain quad extends a few pixels beyond its physics
        // position. Clip the visible tip to a pool until the next impact tick.
        if (contact) {
          const centre = Math.floor(p.x - contact.left);
          const centreHeight = contact.heights[centre] < this.roof.heights[centre] ? contact.heights[centre] : Infinity;
          for (let n = 0; n < 8; n += 2) {
            const col = Math.floor(v[n] - contact.left);
            const level = contact.heights[col];
            const surface = level < this.roof.heights[col] ? Math.min(level, centreHeight) : centreHeight;
            if (v[n + 1] > surface) v[n + 1] = surface;
          }
        }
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
