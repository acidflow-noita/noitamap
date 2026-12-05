import type { MatteRect } from './matte';
import type { RainTerrain, Roof } from './weather-particles';
import { isWeatherMaterialId } from './weather-native-stains';
import { capturedEntranceTile, capturedWeatherCell, capturedWeatherSample } from './weather-entrance-material';
import { capturedWaterSample, capturedWaterTile, weatherWaterId } from './weather-captured-water';

// Fixed world tiles keep the contact surface identical across camera zooms.
// Only read native pixels near an exposed contour, never the whole sky column.
const side = 64;
const tileLimit = 192;
const overviewBatch = 12;
// 0 is air, 1 is unidentified terrain, and other values are a material ID + 1
// or a tagged sample from the regular capture.
// Only tiles with confirmed materials need more than one byte per cell.
type Tile = { x: number; y: number; cells: Uint8Array | Uint16Array; first: Uint8Array; captured: boolean };
type TilePosition = { x: number; y: number };
const key = (x: number, y: number) => x * 2048 + y;
const index = (n: number) => Math.floor(n / side);

export class WeatherSurface {
  private readonly tiles = new Map<number, Tile>();

  constructor(private readonly terrain?: RainTerrain) {}

  clear() {
    this.tiles.clear();
  }

  plan(roof: Roof, view: MatteRect, refineOverview = false) {
    const wanted = new Map<number, TilePosition>();
    const left = index(view.x - 32),
      right = index(view.x + view.width * view.step + 31);
    const bottom = view.y + view.height * view.step;
    const overview = view.step >= 4;
    const known: TilePosition[] = [];
    // Show the overview immediately using cached contacts. Fill missing
    // contacts in small batches after the camera settles.
    if (overview) {
      for (const tile of this.tiles.values()) {
        const column = index(tile.x);
        if (column >= left && column <= right && tile.y + side > view.y - 32 && tile.y < bottom + 32)
          known.push({ x: column, y: index(tile.y) });
      }
      if (!refineOverview) return { positions: known, rects: [] as MatteRect[], more: false };
    }
    function include(column: number, from: number, to: number) {
      if (column < left || column > right) return;
      for (let row = index(from); row <= index(to); row++) {
        const k = key(column, row);
        if (!wanted.has(k)) wanted.set(k, { x: column, y: row });
      }
    }
    for (let i = 0; i < roof.heights.length; i++) {
      const worldX = roof.left + i * roof.step,
        y = roof.heights[i];
      if (roof.solid?.[i] && y >= view.y - 32 && y < bottom + 32)
        include(index(worldX), y - 16 - roof.step, y + side);
      // A roof stops incoming drops. Its underside and the ground below it
      // are separate surfaces for water that has already landed.
      if (!overview && roof.terrainAt && roof.solid?.[i] && index(worldX) >= left && index(worldX) <= right) {
        let previous = true;
        for (let row = Math.max(y + roof.step, Math.floor((view.y - 32) / roof.step) * roof.step);
          row < bottom; row += roof.step) {
          const occupied = roof.terrainAt(worldX, row);
          if (occupied === undefined) break;
          if (occupied !== previous) include(index(worldX), row - roof.step, row + roof.step);
          previous = occupied;
        }
      }
      if (!i || (!roof.solid?.[i - 1] && !roof.solid?.[i])) continue;
      const top = Math.min(y, roof.heights[i - 1]),
        base = Math.max(y, roof.heights[i - 1]);
      if (base - top <= side || top < view.y - 32 || top >= bottom + 32) continue;
      // A coarse sample can straddle the lip of a cliff. Trace its narrow
      // edge to the lower surface so uncovered pixels can fall past the lip.
      const end = Math.min(base + side, bottom + 32);
      include(index(worldX - 1), top - 16 - roof.step, end);
      include(index(worldX), top - 16 - roof.step, end);
    }
    const positions = [...wanted.values()];
    // A very broad overview can have hundreds of separate ledges. Bound that
    // read and give the terrain closest to the visible camera priority.
    if (overview || positions.length > tileLimit) {
      const centre = (view.x + (view.width * view.step) / 2) / side;
      positions.sort((a, b) => Math.abs(a.x + 0.5 - centre) - Math.abs(b.x + 0.5 - centre));
      positions.length = Math.min(positions.length, tileLimit);
    }
    const missing = positions.filter(({ x, y }) => {
      const k = key(x, y), tile = this.tiles.get(k);
      if (!tile) return true;
      this.tiles.delete(k);
      this.tiles.set(k, tile);
      return false;
    });
    const more = overview && missing.length > overviewBatch;
    if (more) missing.length = overviewBatch;
    missing.sort((a, b) => a.y - b.y || a.x - b.x);
    const rects: MatteRect[] = [];
    for (const { x, y } of missing) {
      const last = rects.at(-1);
      if (last && last.y === y * side && last.x + last.width === x * side && last.width < 1024)
        last.width += side;
      else rects.push({ x: x * side, y: y * side, width: side, height: side, step: 1 });
    }
    return { positions: overview ? known.concat(missing) : positions, rects, more };
  }

  store(
    r: MatteRect,
    alpha: Uint8Array | null,
    rgba?: Uint8ClampedArray,
    material?: (x: number, y: number) => number | undefined
  ) {
    for (let dx = 0; dx < r.width; dx += side) {
      const captured = r.step === 1 && this.terrain ? capturedEntranceTile(this.terrain, r.x + dx, r.y) : undefined;
      const water = r.step === 1 && this.terrain ? capturedWaterTile(this.terrain, r.x + dx, r.y) : undefined;
      const tile: Tile = {
        x: r.x + dx,
        y: r.y,
        cells: captured ?? (water ? new Uint16Array(side * side) : new Uint8Array(side * side)),
        captured: !!captured,
        first: new Uint8Array(side).fill(side)
      };
      for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
          const i = y * r.width + dx + x;
          const local = y * side + x;
          const m = material?.(tile.x + x, tile.y + y);
          const foreground = rgba && rgba[4 * i + 3];
          const knownWater = m === undefined && water && capturedWaterSample(water, local);
          if ((m === undefined ? knownWater || (alpha?.[i] ?? 0) < 240 : m !== 0) || foreground) {
            let cell = !foreground && m === undefined && captured ? captured[local] || 1 : 1;
            if (!foreground && knownWater) cell = weatherWaterId + 1;
            if (!foreground && isWeatherMaterialId(m)) {
              if (tile.cells instanceof Uint8Array) tile.cells = new Uint16Array(tile.cells);
              cell = m + 1;
            }
            tile.cells[local] = cell;
            if (tile.first[x] === side) tile.first[x] = y;
          } else if (captured) {
            tile.cells[local] = 0;
          }
        }
      }
      if (this.tiles.size >= tileLimit) this.tiles.delete(this.tiles.keys().next().value!);
      this.tiles.set(key(index(tile.x), index(tile.y)), tile);
    }
  }

  refine(broad: Roof, positions: TilePosition[], allowsRain?: (x: number, y: number) => boolean): Roof {
    const width = broad.heights.length * broad.step;
    const heights = new Float32Array(width),
      solid = new Uint8Array(width);
    const local = new Map<number, Tile>();
    let hasMaterials = false, hasCapture = false;
    for (let i = 0; i < broad.heights.length; i++)
      heights.fill(broad.heights[i], i * broad.step, (i + 1) * broad.step);
    for (const { x, y } of [...positions].sort((a, b) => a.y - b.y)) {
      const k = key(x, y),
        tile = this.tiles.get(k);
      if (!tile) continue;
      local.set(k, tile);
      if (tile.cells instanceof Uint16Array) hasMaterials = true;
      if (tile.captured) hasCapture = true;
      // Tile boundaries align with the game's 512-pixel biome boundaries.
      const wet = !allowsRain || allowsRain(tile.x, tile.y);
      for (let col = 0; col < side; col++) {
        const i = tile.x + col - broad.left;
        if (i < 0 || i >= width || solid[i] || tile.y > heights[i]) continue;
        if (!wet) {
          heights[i] = tile.y;
          continue;
        }
        const physical = broad.solid?.[Math.floor(i / broad.step)];
        const hit = tile.y + tile.first[col];
        if (tile.first[col] === side) {
          // Only advance a provisional obstruction through contiguous rows
          // verified as air. An unexamined ceiling still shelters this column.
          if (physical) heights[i] = Math.max(heights[i], hit);
          continue;
        }
        if (!physical && hit >= heights[i]) continue;
        heights[i] = hit;
        solid[i] = 1;
      }
    }
    const cellAt = (x: number, y: number) => {
      const tile = local.get(key(index(x), index(y)));
      return tile?.cells[Math.floor(y - tile.y) * side + Math.floor(x - tile.x)];
    };
    return {
      left: broad.left,
      step: 1,
      heights,
      solid,
      materialAt: hasMaterials || broad.materialAt ? (x, y) => {
        const cell = cellAt(x, y);
        if (cell === undefined) return broad.materialAt?.(x, y);
        if (cell >= capturedWeatherCell) return capturedWeatherSample(cell)?.material;
        return cell > 1 ? cell - 1 : undefined;
      } : undefined,
      waterAt: hasMaterials || broad.waterAt ? (x, y) => {
        const cell = cellAt(x, y);
        if (cell === undefined) return broad.waterAt?.(x, y);
        if (cell === 1) return;
        return cell === weatherWaterId + 1;
      } : undefined,
      contactAt(x, y) {
        const cell = cellAt(x, y);
        if (cell !== undefined) return cell === 0 ? 0 : cell === weatherWaterId + 1 ? 3 : 1;
        if (broad.contactAt) return broad.contactAt(x, y);
        const occupied = broad.terrainAt?.(x, y);
        if (occupied === undefined) return;
        return occupied ? broad.waterAt?.(x, y) ? 3 : 1 : 0;
      },
      stainBaseAt: hasCapture || broad.stainBaseAt ? (x, y) => {
        const cell = cellAt(x, y);
        return cell === undefined ? broad.stainBaseAt?.(x, y) : capturedWeatherSample(cell);
      } : undefined,
      terrainAt(x, y) {
        const cell = cellAt(x, y);
        return cell === undefined ? broad.terrainAt?.(x, y) : cell !== 0;
      }
    };
  }
}
