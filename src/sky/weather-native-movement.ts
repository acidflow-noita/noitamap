// SPDX-License-Identifier: GPL-3.0-only
// Adapted from Bartender's src/liquids/{engine,native-rules}.mjs at
// https://github.com/acidflow-noita/bartender/tree/1d61c171a66df762976478fe4215d0a48ebc679d
// Native executable a0d9f9ca. All branches below keep the original order of
// occupancy tests and RNG draws. The host supplies an exposed patch of terrain.
import type { RainSettings } from './start-state';

export type NativeWeatherCell = {
  x: number;
  y: number;
  vertical: number;
  horizontal: number;
  motion: number;
  idle: number;
};

export interface NativeMovementHost {
  // -1 unrepresented, 0 air, 1 terrain, 2 precipitation, 3 ordinary pond water.
  occupancy(x: number, y: number): -1 | 0 | 1 | 2 | 3;
  swap?(fromX: number, fromY: number, x: number, y: number): void;
  verticalAt?(x: number, y: number): number;
  sandSupportAt?(x: number, y: number): boolean;
  // Reactivate this cell in the scheduling layer. Native neighbor wakes also
  // reduce a long-idle neighbor's idle count to at most 45.
  wake?(x: number, y: number): void;
  // Called only for a moving neighbor below. The host owns update order.
  defer?(cell: NativeWeatherCell, targetX: number, targetY: number): boolean;
}

const f32 = Math.fround;
type MaterialId = 'water' | 'snow' | 'slush' | 'blood' | 'acid' | 'slime';
type Branch = 'liquid' | 'slime' | 'sand';

// Bartender src/data/materials.json contains the resolved CellFactory defaults.
function weatherMaterial(branch: Branch, density: number, gravity: number, sticksToCeiling: number, stains: number) {
  return { branch, density: f32(density), gravity: f32(gravity), flowSpeed: f32(.9),
    damping: f32(.8), viscosity: 50, sticksToCeiling, stains };
}
export const precipitationMaterials = {
  water: weatherMaterial('liquid', 4, 1.5, 0, 1),
  blood: weatherMaterial('liquid', 4.1, .7, 0, 2),
  acid: weatherMaterial('liquid', 2.9, .6, 0, 0),
  snow: weatherMaterial('sand', 8, .6, 0, 0),
  slush: weatherMaterial('slime', 3, .5, 10, 2),
  slime: weatherMaterial('slime', 5, .1, 40, 2),
} satisfies Record<MaterialId, ReturnType<typeof weatherMaterial>>;

export function createNativeMovement(type: RainSettings['type'] | MaterialId, seed: number, host: NativeMovementHost) {
  const id = type === 'rain' || type === 'rain_heavy' ? 'water' : type;
  return new WeatherMovement(precipitationMaterials[id], seed, host);
}

class WeatherMovement {
  private random: number;
  private cell!: NativeWeatherCell;
  private originX = 0;
  private originY = 0;
  private material: ReturnType<typeof weatherMaterial>;
  private pondWater = false;
  private canSwap = false;
  exchanged = false;

  constructor(private readonly precipitation: ReturnType<typeof weatherMaterial>, seed: number,
    private readonly host: NativeMovementHost) {
    this.random = seed >>> 0;
    this.material = precipitation;
  }

  nextInt() {
    this.random = (Math.imul(this.random, 214013) + 2531011) >>> 0;
    return (this.random >>> 16) & 0x7fff;
  }

  // Queued insertion and the scheduler both need the density comparison
  // without consuming the movement RNG.
  denserThan(target: number, pondWater: boolean) {
    return pondWater ? target === 2 && precipitationMaterials.water.density > this.precipitation.density :
      target === 3 && this.precipitation.density > precipitationMaterials.water.density;
  }

  private roll(maxInclusive: number) {
    return this.nextInt() % (maxInclusive + 1);
  }

  // The host commits once after the update. Intermediate probes see moves
  // immediately, including the newly vacated square above a falling cell.
  private occupancy(x: number, y: number) {
    if (x === this.cell.x && y === this.cell.y) return this.pondWater ? 3 : 2;
    if (!this.exchanged && x === this.originX && y === this.originY) return 0;
    return this.host.occupancy(x, y);
  }

  private canEnter(x: number, y: number) {
    const target = this.occupancy(x, y);
    if (target === 0) return true;
    // CLiquidCell::canDisplace (0x70b200) consumes one draw even with
    // equal-density neighbors and walls. An out-of-bounds probe consumes none.
    if (target === -1) return false;
    const roll = this.nextInt();
    if (target !== (this.pondWater ? 2 : 3)) return false;
    const density = this.pondWater ? this.precipitation.density : precipitationMaterials.water.density;
    if (roll % 101 < 75 || this.material.density <= density) return false;
    this.canSwap = true;
    return true;
  }

  private move(c: NativeWeatherCell, dx: number, dy: number) {
    // Most updates cross only air and commit once. On the first real
    // displacement, exchange both cells immediately, then keep later probes
    // in this update in sync with the displaced material.
    if ((this.exchanged || (this.canSwap && this.occupancy(c.x + dx, c.y + dy) === (this.pondWater ? 2 : 3))) && this.host.swap) {
      if (!this.exchanged && (c.x !== this.originX || c.y !== this.originY))
        this.host.swap(this.originX, this.originY, c.x, c.y);
      this.host.swap(c.x, c.y, c.x + dx, c.y + dy);
      this.exchanged = true;
    }
    c.x += dx;
    c.y += dy;
    if (c.idle > 0) c.idle--;
  }

  private wake(x: number, y: number) {
    if (this.host.wake && this.occupancy(x, y) >= 2) this.host.wake(x, y);
  }

  private defer(x: number, y: number) {
    return this.host.defer && this.occupancy(x, y) >= 2 && (this.host.verticalAt?.(x, y) ?? 0) > 0
      && this.host.defer(this.cell, x, y);
  }

  step(cell: NativeWeatherCell, pondWater = false) {
    this.cell = cell;
    this.originX = cell.x;
    this.originY = cell.y;
    this.pondWater = pondWater;
    this.material = pondWater ? precipitationMaterials.water : this.precipitation;
    this.canSwap = this.exchanged = false;
    if (this.material.branch === 'liquid') {
      this.stepLiquid(cell);
      return;
    }
    cell.idle = cell.motion === 3 ? Math.min(51, cell.idle + 1) : 0;
    if (this.material.branch === 'sand') this.stepSand(cell);
    else this.stepSlime(cell);
  }

  // Sand 0x70b2d0. Snow has zero ceiling adhesion.
  private stepSand(c: NativeWeatherCell) {
    const falling = c.motion === 1;
    if (falling && f32(this.nextInt() / 32767) < f32(f32(1 - this.material.gravity) * .5)) return;
    if (this.canEnter(c.x, c.y + 1)) {
      this.wake(c.x, c.y - 1);
      this.move(c, 0, 1);
      c.motion = 1;
      if (!falling) {
        c.vertical = 0;
        this.defer(c.x, c.y + 1);
        return;
      }
      c.vertical = f32(c.vertical + f32(this.material.gravity * .25));
      let drift = 0;
      for (let remaining = f32(c.vertical - 1); remaining > 0; remaining = f32(remaining - 2)) {
        if (this.roll(127) < 64) {
          const choice = this.roll(7);
          drift = choice === 1 ? -1 : choice === 2 ? 1 : 0;
        }
        if (!this.canEnter(c.x + drift, c.y + 1)) {
          if (this.occupancy(c.x + drift, c.y + 1) !== -1 && !this.defer(c.x + drift, c.y + 1)) c.vertical = 0;
          break;
        }
        this.move(c, drift, 1);
      }
      return;
    }
    if (this.material.viscosity < 100 && this.roll(100) < this.material.viscosity && this.slideDown(c)) return;
    if (this.occupancy(c.x - 1, c.y) !== 0 && this.occupancy(c.x + 1, c.y) !== 0) c.motion = 3;
  }

  // Sand and slime share the same ordered pair of downhill probes, with
  // different viscosity gates.
  private slideDown(c: NativeWeatherCell) {
    for (let side = -1; side <= 1; side += 2) {
      if (!this.canEnter(c.x + side, c.y + 1)) continue;
      this.wake(c.x, c.y - 1);
      this.move(c, side, 1);
      c.motion = 1;
      return true;
    }
    return false;
  }

  // Slime and slush 0x70b7c0.
  private stepSlime(c: NativeWeatherCell) {
    let drift = 0;
    const preferred = this.roll(1) === 0 ? 1 : -1;
    for (let attempt = 0; attempt < 2; attempt++) {
      const side = attempt === 0 ? preferred : -preferred;
      if (this.occupancy(c.x + side, c.y) !== 0 && this.canEnter(c.x + side, c.y + 1)) {
        drift = side;
        c.horizontal = side;
        break;
      }
    }
    if (this.canEnter(c.x + drift, c.y + 1)) {
      this.wake(c.x, c.y - 1);
      this.move(c, drift, 1);
      if (this.occupancy(c.x, c.y - 1) === 1 && this.host.sandSupportAt?.(c.x, c.y - 1)) return;
      const falling = c.motion === 1;
      c.motion = 1;
      if (!falling) { c.vertical = 0; return; }
      c.vertical = f32(c.vertical + f32(this.material.gravity * .25));
      for (let remaining = f32(c.vertical - 1); remaining > 0; remaining = f32(remaining - 2)) {
        if (this.roll(127) < 12) {
          const choice = this.roll(7);
          drift = choice === 1 ? -1 : choice === 2 ? 1 : 0;
        }
        if (!this.canEnter(c.x + drift, c.y + 1)) { c.vertical = 0; break; }
        this.move(c, drift, 1);
      }
      return;
    }
    if (this.material.viscosity < 100 && this.roll(100) < this.material.viscosity) return;
    if (this.slideDown(c)) return;
    const left = this.occupancy(c.x - 1, c.y) !== 0, right = this.occupancy(c.x + 1, c.y) !== 0;
    if (left !== right) {
      const direction = left ? 1 : -1;
      c.horizontal = f32(c.horizontal + f32(direction * .9));
      if (Math.abs(c.horizontal) >= 1) {
        this.move(c, direction, 0);
        c.horizontal = f32(c.horizontal - direction);
      }
      c.motion = 2;
    } else if (left && right) {
      c.motion = 3;
    }
  }

  // Ordinary liquid 0x70bdc0.
  private stepLiquid(c: NativeWeatherCell) {
    let fell = false, flowed = false;
    const canDefer = c.vertical >= f32(this.material.gravity * .25);
    if (this.canEnter(c.x, c.y + 1)) {
      this.wake(c.x, c.y - 1);
      this.move(c, 0, 1);
      fell = true;
      c.vertical = f32(c.vertical + f32(this.material.gravity * .25));
      let drift = 0;
      for (let remaining = f32(c.vertical - 1); remaining > 0; remaining = f32(remaining - 2)) {
        if (this.roll(127) < 64) {
          if (Math.abs(c.horizontal) >= 1) drift = c.horizontal < 0 ? -1 : 1;
          else {
            const choice = this.roll(7);
            drift = choice === 1 ? -1 : choice === 2 ? 1 : 0;
          }
        }
        if (!this.canEnter(c.x + drift, c.y + 1)) {
          if (canDefer && this.defer(c.x + drift, c.y + 1)) return;
          c.vertical = 0;
          break;
        }
        this.move(c, drift, 1);
      }
    } else {
      if (canDefer && this.defer(c.x, c.y + 1)) return;
      c.vertical = 0;
    }

    if (!this.canEnter(c.x, c.y + 1) && (this.occupancy(c.x, c.y + 1) < 2 ||
        (this.host.verticalAt?.(c.x, c.y + 1) ?? 0) <= 0)) {
      const speed = this.material.flowSpeed;
      let side = 0;
      if (this.canEnter(c.x + 1, c.y) && !this.canEnter(c.x - 1, c.y)) side = 1;
      else if (this.canEnter(c.x - 1, c.y) && !this.canEnter(c.x + 1, c.y)) side = -1;
      if (side) {
        this.wake(c.x - side, c.y);
        c.horizontal = f32(c.horizontal + side * speed);
        if (c.horizontal * side >= 1) {
          this.move(c, side, 0);
          c.horizontal = f32(c.horizontal * this.material.damping);
          flowed = true;
        }
      }
    }
    if (Math.abs(c.horizontal) >= 1) {
      const direction = c.horizontal > 0 ? 1 : -1, from = c.x;
      // All precipitation liquids have damping < 1. Each pixel consumes
      // momentum and applies its own occupancy check.
      while (Math.abs(c.horizontal) >= 1 && this.canEnter(c.x + direction, c.y)) {
        this.move(c, direction, 0);
        c.horizontal = f32(c.horizontal * this.material.damping);
        flowed = true;
      }
      if (flowed) this.wake(from - direction, c.y);
    } else if (!fell && !flowed && !this.canEnter(c.x, c.y + 1)) {
      const direction = this.roll(1) ? -1 : 1;
      for (let attempt = 0; attempt < 2; attempt++) {
        const side = attempt === 0 ? direction : -direction;
        if (!this.canEnter(c.x + side, c.y + 1)) continue;
        c.horizontal = side;
        this.wake(c.x - side, c.y - 1);
        this.move(c, side, 1);
        fell = true;
        break;
      }
    }
    if (fell || flowed) {
      this.wake(c.x, c.y + 1);
      c.idle = 0;
      c.motion = fell ? (c.vertical >= 4 ? 8 : 1) : 2;
    } else {
      c.motion = 3;
      if (c.idle < 5) {
        c.idle++;
        this.host.wake?.(c.x, c.y);
      }
    }
  }
}
