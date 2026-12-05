import type { MatteRect } from './matte';
import { waterParticleColor, type RainSettings } from './start-state';
import { precipitationPalette, type Roof } from './weather-particles';
import { createNativeMovement, type NativeWeatherCell } from './weather-native-movement';
import { canWeatherStain, isWeatherSandSupport, weatherBasePigmentRgb, weatherStainColor, weatherStainMode,
  weatherStainNeighbor, weatherStainOverlay } from './weather-native-stains';

const size = 64, maxPatches = 96;
// Row-major keys sort bottom to top, then left to right. The x range includes
// all three worlds. The packed coordinates are exact JavaScript integers.
const stride = 1 << 24;
const cellKey = (x: number, y: number) => -y * stride + x + stride / 2;
const patchKey = (x: number, y: number) => Math.floor(x / size) * 2048 + Math.floor(y / size);
const index = (x: number, y: number) => (y & 63) * size + (x & 63);
const grain = (v: number) => v > 0 && v <= 3;
const pondWater = 4, drained = 5, firstStain = 6;
const mobile = (v: number) => v > 0 && v <= pondWater;
type DeferredDrop = NativeWeatherCell & { color: number; sourcePatch: number };

function rgba(hex: string, opacity?: number) {
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 3; i++) bytes[i] = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16);
  bytes[3] = opacity ?? (hex.length === 9 ? parseInt(hex.slice(7), 16) : 255);
  return new Uint32Array(bytes.buffer)[0];
}

// Convert the game's packed ARGB to an ImageData pixel.
function imageRgba(argb: number) {
  return ((argb & 0xff00ff00) | ((argb & 0xff) << 16) | ((argb >>> 16) & 0xff)) >>> 0;
}

class SurfacePatch {
  // 0 uses the base capture. Store only material changes and stain contacts.
  readonly cells = new Uint8Array(size * size);
  readonly vertical = new Float32Array(size * size);
  readonly horizontal = new Float32Array(size * size);
  readonly motion = new Uint8Array(size * size);
  readonly idle = new Uint8Array(size * size);
  readonly occupiedColumns = new Uint32Array(size * 2);
  readonly updated = new Uint32Array(size * size / 32);
  updatedTick = 0;
  parked?: Set<number>;
  waiting?: DeferredDrop[];
  count = 0;
  image?: OffscreenCanvas;
  pixels?: ImageData;
  rgba?: Uint32Array;
  // Only a patch with a known original terrain texel needs exact stain RGB.
  stainArgb?: Uint32Array;
  x0 = size;
  y0 = size;
  x1 = -1;
  y1 = -1;
  constructor(
    readonly x: number,
    readonly y: number
  ) {}
}

/** A small exposed-surface simulation. Resting material lives at integer
 * world coordinates. Only disturbed cells are scheduled for another tick. */
export class WeatherDeposits {
  private readonly patches = new Map<number, SurfacePatch>();
  private readonly active = new Set<number>();
  private readonly batch = new Float64Array(1536);
  private tickId = 0;
  private deferred = false;
  private readonly pending: DeferredDrop[] = [];
  private quietTicks = 0;
  private hasDrains = false;
  private roof?: Roof;
  private view?: MatteRect;
  private count = 0;
  private readonly movement: ReturnType<typeof createNativeMovement>;
  private readonly cellState: NativeWeatherCell = { x:0, y:0, vertical:0, horizontal:0, motion:3, idle:0 };
  private readonly stainMode: ReturnType<typeof weatherStainMode>;
  private readonly pigment: number | undefined;
  private readonly nextStainRandom: () => number;
  private readonly colors: number[];
  collisionRoof?: Roof;
  impacts = 0;

  constructor(private readonly settings: RainSettings, seed = 1) {
    this.movement = createNativeMovement(settings.type, seed, {
      occupancy: (x, y) => this.occupancy(x, y),
      verticalAt: (x, y) => this.patches.get(patchKey(x, y))?.vertical[index(x, y)] ?? 0,
      sandSupportAt: (x, y) => isWeatherSandSupport(this.roof?.materialAt?.(x, y)),
      wake: (x, y) => this.wake(x, y),
      defer: (_cell, x, y) => this.deferred = !this.wasUpdated(this.patches.get(patchKey(x, y)), index(x, y)),
      swap: (fromX, fromY, x, y) => this.swapMaterials(fromX, fromY, x, y)
    });
    this.nextStainRandom = () => this.movement.nextInt();
    this.stainMode = weatherStainMode(settings.material);
    this.colors = [0, ...precipitationPalette(settings).map(tint => rgba(tint))];
    this.pigment = weatherBasePigmentRgb(settings.material);
    this.colors[pondWater] = rgba(waterParticleColor);
    this.colors[drained] = 0;
    for (let i = firstStain; i <= 255; i++) this.colors[i] = weatherStainOverlay(this.stainMode, i - firstStain + 1, this.pigment);
  }

  get hasDeposits() {
    return this.count > 0;
  }
  get moving() {
    return !!this.collisionRoof && (this.active.size > 0 || this.pending.length > 0);
  }

  private inView(p: SurfacePatch, v: MatteRect) {
    return (
      p.x + size > v.x && p.x < v.x + v.width * v.step && p.y + size > v.y && p.y < v.y + v.height * v.step
    );
  }

  visibleBottom(view: MatteRect) {
    let bottom = view.y;
    for (const p of this.patches.values()) if (p.count && this.inView(p, view)) bottom = Math.max(bottom, p.y + size);
    return bottom;
  }

  intersects(view: MatteRect) {
    for (const p of this.patches.values()) if (p.count && this.inView(p, view)) return true;
    return false;
  }

  bind(roof: Roof, view?: MatteRect) {
    this.roof = roof;
    this.view = view;
    // Coarse roof pixels can stop airborne precipitation outside the native
    // contact area, but cannot support a new grain or a stain.
    this.collisionRoof =
      roof.step === 1 && roof.solid?.includes(1) ? { ...roof, heights: roof.heights.slice() } : undefined;
    if (!this.collisionRoof || !this.patches.size) return;
    const columns = new Set<number>();
    for (const [k, p] of [...this.patches]) {
      if (p.x + size <= roof.left || p.x >= roof.left + roof.heights.length) continue;
      if (p.count) columns.add(p.x);
      if (view && !this.inView(p, view)) continue;
      this.patches.delete(k);
      this.patches.set(k, p);
      if (p.parked?.size) {
        for (const position of p.parked) this.active.add(position);
        p.parked.clear();
      }
      if (p.waiting) { this.pending.push(...p.waiting); p.waiting = undefined; }
    }
    // The copied height is already correct in columns with no deposited cells.
    for (const left of columns) {
      const end = Math.min(roof.heights.length, left + size - roof.left);
      for (let i = Math.max(0, left - roof.left); i < end; i++) if (roof.solid![i]) this.rebuildTop(i);
    }
  }

  private cell(x: number, y: number) {
    return this.patches.get(patchKey(x, y))?.cells[index(x, y)] ?? 0;
  }

  private wasUpdated(p: SurfacePatch | undefined, i: number) {
    return p?.updatedTick === this.tickId && !!(p.updated[i >>> 5] & (1 << (i & 31)));
  }

  private markUpdated(p: SurfacePatch, i: number) {
    if (p.updatedTick !== this.tickId) { p.updated.fill(0); p.updatedTick = this.tickId; }
    p.updated[i >>> 5] |= 1 << (i & 31);
  }

  private baseWater(x: number, y: number) {
    const roof = this.roof;
    return !!roof?.waterAt && y >= roof.heights[x - roof.left] && roof.waterAt(x, y) === true;
  }

  private pixel(value: number, x: number, y: number) {
    return value === pondWater && this.baseWater(x, y) ? 0 : this.colors[value];
  }

  // Exchange the contents of two real cells. Undisturbed pool water stays
  // in the capture. Only displaced water outside its original bed needs ink.
  private swapMaterials(fromX: number, fromY: number, x: number, y: number) {
    const source = this.cell(fromX, fromY);
    const targetPatch = this.patches.get(patchKey(x, y)), ti = index(x, y);
    const target = targetPatch?.cells[ti] ?? 0;
    const baseSource = this.baseWater(fromX, fromY);
    const targetIsWater = target === pondWater || (target === 0 && this.baseWater(x, y));
    const replacement = grain(target) ? target : targetIsWater ? (baseSource ? 0 : pondWater) : (baseSource ? drained : 0);
    this.write(fromX, fromY, replacement);
    if (mobile(replacement)) {
      const p = this.patches.get(patchKey(fromX, fromY))!, i = index(fromX, fromY);
      p.vertical[i] = mobile(target) ? targetPatch!.vertical[ti] : 0;
      p.horizontal[i] = mobile(target) ? targetPatch!.horizontal[ti] : 0;
      p.motion[i] = mobile(target) ? targetPatch!.motion[ti] : 3;
      p.idle[i] = 0;
      this.active.add(cellKey(fromX, fromY));
    }
    this.write(x, y, source);
    if (replacement === drained) this.wakeWaterAround(fromX, fromY);
  }

  // Only wake the immediate water neighbors of an actual hole. A whole pond
  // need not tick when one grain of snow exchanges places with its surface.
  private wakeWaterAround(x: number, y: number) {
    this.wakeWater(x, y - 1);
    this.wakeWater(x - 1, y);
    this.wakeWater(x + 1, y);
  }

  private wakeWater(x: number, y: number) {
    if (this.cell(x, y) || !this.baseWater(x, y)) return;
    this.write(x, y, pondWater);
    const p = this.patches.get(patchKey(x, y))!, i = index(x, y);
    p.vertical[i] = p.horizontal[i] = p.idle[i] = 0;
    p.motion[i] = 3;
    this.active.add(cellKey(x, y));
  }

  private rebuildTop(i: number) {
    const roof = this.roof!, x = roof.left + i;
    let y = roof.heights[i];
    if (this.hasDrains) while (this.cell(x, y) === drained) y++;
    y--;
    // Walk 32 cells at a time. Deep water intercepts the next falling drop
    // at the surface, while a grain still falling above it casts no shadow.
    for (;;) {
      const patch = this.patches.get(patchKey(x, y));
      const occupied = patch?.occupiedColumns[(x & 63) * 2 + ((y & 63) >> 5)] ?? 0;
      const wordStart = y - (y & 31);
      const empty = ~occupied & (0xffffffff >>> (31 - (y & 31)));
      if (empty) { this.collisionRoof!.heights[i] = wordStart + 32 - Math.clz32(empty); return; }
      y = wordStart - 1;
    }
  }

  private write(x: number, y: number, value: number, stainArgb = 0) {
    const k = patchKey(x, y);
    let p = this.patches.get(k);
    if (!p) {
      if (!value) return;
      if (this.patches.size >= maxPatches) {
        const oldest = this.patches.keys().next().value!,
          evicted = this.patches.get(oldest)!;
        this.count -= evicted.count;
        this.patches.delete(oldest);
        if (this.collisionRoof) {
          const left = this.roof!.left;
          for (
            let i = Math.max(0, evicted.x - left);
            i < Math.min(this.roof!.heights.length, evicted.x + size - left);
            i++
          )
            this.rebuildTop(i);
        }
      }
      p = new SurfacePatch(Math.floor(x / size) * size, Math.floor(y / size) * size);
      this.patches.set(k, p);
    }
    const j = index(x, y),
      old = p.cells[j];
    if (old === value && (p.stainArgb?.[j] ?? 0) === stainArgb) return;
    const change = Number(!!value) - Number(!!old);
    p.count += change;
    this.count += change;
    p.cells[j] = value;
    if (value === drained) this.hasDrains = true;
    if (stainArgb) (p.stainArgb ??= new Uint32Array(size * size))[j] = stainArgb;
    else if (p.stainArgb) p.stainArgb[j] = 0;
    if (p.rgba) p.rgba[j] = stainArgb ? imageRgba(stainArgb) : this.pixel(value, x, y);
    const px = x - p.x,
      py = y - p.y;
    p.x0 = Math.min(p.x0, px);
    p.x1 = Math.max(p.x1, px);
    p.y0 = Math.min(p.y0, py);
    p.y1 = Math.max(p.y1, py);
    const roof = this.roof!,
      i = x - roof.left;
    if (mobile(value) !== mobile(old)) {
      const columnWord = px * 2 + (py >> 5), rowBit = 1 << (py & 31);
      if (mobile(value)) {
        p.occupiedColumns[columnWord] |= rowBit;
      } else {
        p.occupiedColumns[columnWord] &= ~rowBit;
      }
      if (this.collisionRoof && roof.solid![i]) {
        const top = this.collisionRoof.heights[i];
        if ((mobile(value) && y === top - 1) || (!mobile(value) && y >= top && y < roof.heights[i])) this.rebuildTop(i);
      }
    }
    if (this.collisionRoof && (old === drained || value === drained) && y >= roof.heights[i]) this.rebuildTop(i);
  }

  private terrain(x: number, y: number) {
    const roof = this.roof!,
      i = x - roof.left;
    return roof.terrainAt?.(x, y) ?? (!!roof.solid?.[i] && y >= roof.heights[i]);
  }

  private occupancy(x: number, y: number): -1 | 0 | 1 | 2 | 3 {
    const roof = this.roof, view = this.view;
    if (!roof || x < roof.left || x >= roof.left + roof.heights.length ||
        (view && (y < view.y - 1 || y >= view.y + view.height * view.step))) return -1;
    const cell = this.cell(x, y);
    if (grain(cell)) return 2;
    if (cell === pondWater) return 3;
    if (cell === drained) return 0;
    if (roof.contactAt) {
      const contact = roof.contactAt(x, y);
      if (contact !== undefined) return contact;
    }
    if (!this.terrain(x, y)) return 0;
    return this.baseWater(x, y) ? 3 : 1;
  }

  private stain(x: number, y: number) {
    if (!this.stainMode) return;
    const direction = weatherStainNeighbor(this.stainMode, this.nextStainRandom);
    if (direction < 0) return;
    const tx = x + (direction === 0 ? -1 : direction === 1 ? 1 : 0);
    const ty = y + Number(direction === 2);
    const target = this.roof?.materialAt?.(tx, ty);
    if (!canWeatherStain(this.settings.material, target)) return;
    const old = this.cell(tx, ty);
    if (mobile(old) || old === drained || old === 255) return;
    const value = Math.max(firstStain, old + 1);
    const base = this.roof?.stainBaseAt?.(tx, ty);
    if (base) {
      const previous = this.patches.get(patchKey(tx, ty))?.stainArgb?.[index(tx, ty)] || base.current;
      const next = weatherStainColor(this.stainMode, base.original, previous, this.pigment);
      this.write(tx, ty, next === previous ? 255 : value, next);
    } else if (this.colors[old] !== this.colors[255]) this.write(tx, ty, value);
  }

  private canKeepStaining(x: number, y: number) {
    const materialAt = this.roof?.materialAt;
    if (!this.stainMode || !materialAt) return false;
    for (let direction = 0; direction < 3; direction++) {
      const tx = x + (direction === 0 ? -1 : Number(direction === 1));
      const ty = y + Number(direction === 2);
      const old = this.cell(tx, ty);
      if (!mobile(old) && old !== drained && old < 255 && (this.colors[old] !== this.colors[255] || this.roof?.stainBaseAt) &&
          canWeatherStain(this.settings.material, materialAt(tx, ty))) return true;
    }
    return false;
  }

  land(i: number, fromY: number, view: MatteRect, vx = 0, entryY?: number, tint = 0) {
    const roof = this.roof,
      heights = this.collisionRoof?.heights;
    if (!roof || !heights || (!roof.solid![i] && !mobile(this.cell(roof.left + i, heights[i])))) return;
    const wall = entryY !== undefined && entryY >= heights[i] + 1;
    const dx = wall ? Math.sign(vx) : 0;
    const x = roof.left + i - dx,
      y = wall ? Math.floor(entryY!) : heights[i] - 1;
    if (
      (!wall && fromY > heights[i] + 1) ||
      x < view.x ||
      x >= view.x + view.width * view.step ||
      y + 1 < view.y ||
      y >= view.y + view.height * view.step ||
      this.occupancy(x, y) !== 0
    )
      return;
    // Queue the same material at the impact point. Flight wind does not
    // supply horizontal speed to a newly placed liquid-grid cell.
    if (wall && this.occupancy(x + dx, y) <= 0) return;
    this.impacts++;
    this.quietTicks = 0;
    this.write(x, y, 1 + tint);
    const p = this.patches.get(patchKey(x, y))!, j = index(x, y);
    p.vertical[j] = p.horizontal[j] = p.idle[j] = 0;
    p.motion[j] = 3;
    this.active.add(cellKey(x, y));
    this.wake(x - 1, y);
    this.wake(x + 1, y);
    this.wake(x, y - 1);
  }

  private wake(x: number, y: number) {
    const patch = this.patches.get(patchKey(x, y));
    if (!patch) return;
    if (patch.waiting) { this.pending.push(...patch.waiting); patch.waiting = undefined; }
    if (mobile(patch.cells[index(x,y)])) this.active.add(cellKey(x, y));
  }

  // A cell blocked by another cell still falling this tick gets reinserted
  // after movement. Preserve its velocity and follow Noita's upward search
  // (0x71fba0), including the small lateral drift after five blocked pixels.
  private reinsert(c: DeferredDrop, displaced: DeferredDrop[]) {
    let x = c.x;
    const roof = this.roof!;
    if (x < roof.left || x >= roof.left + roof.heights.length) return false;
    for (let y = c.y; y >= c.y - 128; y--) {
      const occupant = this.occupancy(x, y);
      if (occupant < 0) continue;
      if (occupant === 1) return false;
      if (occupant === 0 || this.movement.denserThan(occupant, c.color === pondWater)) {
        if (occupant) {
          const sourcePatch = patchKey(x, y), prior = this.patches.get(sourcePatch), i = index(x, y);
          const explicit = prior && mobile(prior.cells[i]) ? prior : undefined;
          displaced.push({ x, y, sourcePatch, color: explicit?.cells[i] ?? pondWater,
            vertical: explicit?.vertical[i] ?? 0, horizontal: explicit?.horizontal[i] ?? 0,
            motion: explicit?.motion[i] ?? 3, idle: explicit?.idle[i] ?? 0 });
        }
        this.write(x, y, c.color);
        const patch = this.patches.get(patchKey(x, y))!, i = index(x, y);
        patch.vertical[i] = c.vertical; patch.horizontal[i] = c.horizontal;
        patch.motion[i] = c.motion; patch.idle[i] = Math.min(45, c.idle);
        this.active.add(cellKey(x, y));
        return true;
      }
      if (y < c.y - 5 && this.movement.nextInt() % 101 < 20) x += this.movement.nextInt() % 101 < 50 ? 1 : -1;
    }
    return false;
  }

  private advance(position: number) {
    const row = Math.floor(position / stride), x = position - row * stride - stride / 2, y = -row;
    const p = this.patches.get(patchKey(x, y)), j = index(x, y);
    if (!p || !mobile(p.cells[j]) || this.wasUpdated(p, j)) return;
    const roof = this.roof!, view = this.view;
    if (x < roof.left || x >= roof.left + roof.heights.length || (view && !this.inView(p, view))) {
      (p.parked ??= new Set()).add(position);
      return;
    }
    const value = p.cells[j], water = value === pondWater;
    if (!water) this.stain(x, y);
    const c = this.cellState;
    c.x = x; c.y = y;
    c.vertical = p.vertical[j]; c.horizontal = p.horizontal[j];
    c.motion = p.motion[j]; c.idle = p.idle[j];
    this.markUpdated(p, j);
    this.deferred = false;
    this.movement.step(c, water);
    let target = p, k = j;
    if (this.deferred) {
      this.pending.push({ ...c, color: value, sourcePatch: patchKey(x, y) });
      const fromX = this.movement.exchanged ? c.x : x, fromY = this.movement.exchanged ? c.y : y;
      const leftWater = this.baseWater(fromX, fromY);
      this.write(fromX, fromY, leftWater ? drained : 0);
      if (leftWater) this.wakeWaterAround(fromX, fromY);
      this.wake(x, y - 1);
      this.quietTicks = 0;
      return;
    }
    if (c.x !== x || c.y !== y) {
      // A horizontal swap on a level puddle can continue indefinitely. Falls
      // and new impacts keep it awake while a ledge or basin is still filling.
      if (c.y !== y) this.quietTicks = 0;
      if (!this.movement.exchanged) {
        const leftWater = this.baseWater(x, y);
        this.write(x, y, leftWater ? drained : 0);
        this.write(c.x, c.y, value);
        if (leftWater) this.wakeWaterAround(x, y);
      }
      target = this.patches.get(patchKey(c.x, c.y))!;
      k = index(c.x, c.y);
      const next = cellKey(c.x, c.y);
      this.markUpdated(target, k);
      this.active.add(next);
      // Both edges of a move change the support and lateral walls of nearby cells.
      this.wake(x, y - 1);
      this.wake(x - 1, y - 1);
      this.wake(x + 1, y - 1);
      this.wake(x - 1, y);
      this.wake(x + 1, y);
      this.wake(c.x - 1, c.y);
      this.wake(c.x + 1, c.y);
    } else {
      // A viscosity roll or subpixel horizontal acceleration can leave the
      // cell stationary for this tick even with a route open. An earlier
      // period of rest must not put it back to sleep in the middle of a move.
      const edge = (water || this.settings.type !== 'snow') &&
        ((this.occupancy(x - 1, y) === 0) !== (this.occupancy(x + 1, y) === 0));
      if (edge || this.openBelow(x, y + 1, water) || this.openBelow(x - 1, y + 1, water) ||
          this.openBelow(x + 1, y + 1, water) || (!water && this.canKeepStaining(x, y))) this.active.add(position);
      else if (water && this.baseWater(x, y)) this.write(x, y, 0);
    }
    target.vertical[k] = c.vertical; target.horizontal[k] = c.horizontal;
    target.motion[k] = c.motion; target.idle[k] = c.idle;
  }

  private openBelow(x: number, y: number, water: boolean) {
    const target = this.occupancy(x, y);
    return target === 0 || this.movement.denserThan(target, water);
  }

  tick() {
    if (!this.moving) return;
    this.tickId++;
    this.quietTicks++;
    let n = 0;
    // Older cells get their turn before freshly disturbed neighbors. A
    // sustained shower cannot starve a downstream pool of updates.
    for (const position of this.active) {
      this.batch[n++] = position;
      this.active.delete(position);
      if (n === this.batch.length) break;
    }
    // The native tank updates rows from bottom to top and takes one random
    // bit per row for its horizontal scan direction.
    const cells = this.batch.subarray(0, n);
    cells.sort();
    for (let first = 0; first < n;) {
      const nextRow = (Math.floor(cells[first] / stride) + 1) * stride;
      let end = first + 1;
      while (end < n && cells[end] < nextRow) end++;
      if (this.movement.nextInt() & 1) {
        for (let i = first; i < end; i++) this.advance(cells[i]);
      } else {
        for (let i = end - 1; i >= first; i--) this.advance(cells[i]);
      }
      first = end;
    }
    if (this.pending.length) {
      const displaced: DeferredDrop[] = [];
      for (const c of this.pending) {
        if (this.reinsert(c, displaced)) continue;
        // A sealed pocket can only admit this material after local geometry
        // changes. Keep the retry with the patch, including when it scrolls away.
        const owner = this.patches.get(patchKey(c.x, c.y)) ?? this.patches.get(c.sourcePatch);
        if (owner) (owner.waiting ??= []).push(c);
      }
      this.pending.length = 0;
      for (const c of displaced) this.pending.push(c);
    }
    // One second of level motion after the last impact is enough to let an
    // idle map sleep. A new contact wakes that part of the surface again.
    if (this.quietTicks >= 60 && n < this.batch.length) this.active.clear();
  }

  draw(ctx: OffscreenCanvasRenderingContext2D, view: MatteRect) {
    for (const p of this.patches.values()) {
      if (!p.count || !this.inView(p, view)) continue;
      if (p.x1 >= p.x0) {
        p.image ??= new OffscreenCanvas(size, size);
        const brush = p.image.getContext('2d');
        if (!brush) continue;
        if (!p.pixels) {
          p.pixels = brush.createImageData(size, size);
          p.rgba = new Uint32Array(p.pixels.data.buffer);
          for (let i = 0; i < p.cells.length; i++) {
            if (!p.cells[i]) continue;
            const argb = p.stainArgb?.[i];
            p.rgba[i] = argb ? imageRgba(argb) : this.pixel(p.cells[i], p.x + (i & 63), p.y + (i >>> 6));
          }
        }
        brush.putImageData(p.pixels, 0, 0, p.x0, p.y0, p.x1 - p.x0 + 1, p.y1 - p.y0 + 1);
        p.x0 = p.y0 = size;
        p.x1 = p.y1 = -1;
      }
      ctx.drawImage(p.image!, p.x - view.x, p.y - view.y);
    }
  }
}
