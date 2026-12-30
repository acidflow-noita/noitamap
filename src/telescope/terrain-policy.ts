import { bottomElevatorColumns, elevatorInteriorCells } from "./terrain-elevator";
import { withWaterShores } from "./water-shore";
import { BIOME_BACKGROUND_MAP, NG_PLUS_ORB_BACKGROUNDS, REPEATED_TEMPLE_BIOMES,
  STATIC_TERRAIN_BIOMES, WORLD_TOP, type TerrainOwnership, type VerticalPlane } from './terrain-metadata';

// Keep the native and offline rendering API intact. The startup path imports
// only terrain-metadata so reading a bake version never loads the generator.
export * from './terrain-metadata';

/** A biome must own a real generated layer AND the actual biome-map cell.
 * This guards engine topology-0/fill paths, which don't consult layer buffers.
 * Merely removing a skipped layer from a GPU atlas is not sufficient. */
export function createTerrainOwnership(
  layers: any[],
  pixels: Uint32Array,
  config: Record<string, any>,
  width: number,
  includeRepeatedTemples = false,
): TerrainOwnership {
  const owners = new Int16Array(width * 48).fill(-1);
  const names: string[] = [];
  const ids = new Map<string, number>();
  for (const layer of layers) {
    const name = layer.biomeName;
    const conf = config[name];
    if (!layer.buffer || layer.isFill || !conf?.wangFile || (STATIC_TERRAIN_BIOMES.has(name) &&
      !(includeRepeatedTemples && REPEATED_TEMPLE_BIOMES.has(name))))
      continue;
    let id = ids.get(name);
    if (id === undefined) {
      id = names.length;
      ids.set(name, id);
      names.push(name);
    }
    const own = (x: number, y: number) => {
      if (
        x >= 0 &&
        y >= 0 &&
        x < width &&
        y < 48 &&
        (pixels[y * width + x] & 0xffffff) === (conf.color & 0xffffff)
      )
        owners[y * width + x] = id!;
    };
    if (layer.validChunks)
      for (const key of layer.validChunks) {
        const [x, y] = key.split(",").map(Number);
        own(x, y);
      }
    else {
      const x0 = layer.chunkBasePos?.x ?? layer.minX,
        y0 = layer.chunkBasePos?.y ?? layer.minY;
      for (let y = y0; y < y0 + Math.ceil(layer.h / 512); y++)
        for (let x = x0; x < x0 + Math.ceil(layer.w / 512); x++) own(x, y);
    }
  }
  return {
    width,
    owners,
    names,
    at(worldX, localY) {
      const x =
        ((Math.floor((worldX + width * 256) / 512) % width) + width) % width;
      const y = Math.floor((localY - WORLD_TOP) / 512);
      return y < 0 || y >= 48 ? -1 : owners[y * width + x];
    },
  };
}

/** Vertical-world paint is restricted to original source claims as well as the
 * sky/hell material band. Only repeated temple Wang layers are exempt from
 * main-world static-art exclusions; other authored rooms stay excluded. */
export function createPlaneOwnership(
  layers: any[],
  sourcePixels: Uint32Array,
  paintPixels: Uint32Array,
  config: Record<string, any>,
  width: number,
  ngPlusWallCells?: Uint16Array,
  plane: VerticalPlane = 0,
): TerrainOwnership {
  const source = createTerrainOwnership(layers, sourcePixels, config, width,
    sourcePixels !== paintPixels);
  if (plane === 1) {
    const columns = bottomElevatorColumns(layers, sourcePixels, width);
    for (const i of elevatorInteriorCells(columns, width)) source.owners[i] = -1;
  }
  if (sourcePixels === paintPixels) {
    if (ngPlusWallCells?.length) {
      const id = source.names.push('solid_wall') - 1;
      for (const i of ngPlusWallCells) source.owners[i] = id;
    }
    return plane === 0 ? withWaterShores(source, sourcePixels, config.water?.color, config.watercave?.color,
      config.snowcastle_cavern?.color) : source;
  }
  const nameByColor = new Map<number, string>();
  for (const [name, cfg] of Object.entries(config))
    if (cfg.wangFile && !STATIC_TERRAIN_BIOMES.has(name))
      nameByColor.set(cfg.color & 0xffffff, name);
  const names: string[] = [],
    ids = new Map<string, number>();
  for (let i = 0; i < source.owners.length; i++) {
    if (source.owners[i] < 0) continue;
    const name = nameByColor.get(paintPixels[i] & 0xffffff);
    if (!name) {
      source.owners[i] = -1;
      continue;
    }
    let id = ids.get(name);
    if (id === undefined) {
      id = names.length;
      ids.set(name, id);
      names.push(name);
    }
    source.owners[i] = id;
  }
  // A Holy Mountain is prepainted in the main world. In Hell its empty source
  // cell can receive the upper edge of the Wang region directly below it.
  const hellRims: number[] = [];
  if (plane === 1 && ids.has("the_end")) {
    const altarColors = new Set(Object.entries(config).filter(([name]) =>
      name === "temple_altar" || name.startsWith("temple_altar_")).map(([, cfg]) => cfg.color & 0xffffff));
    const end = ids.get("the_end")!;
    for (let i = 0; i < source.owners.length - width; i++) {
      if (source.owners[i] < 0 && source.owners[i + width] === end &&
          (paintPixels[i] & 0xffffff) === (config.the_end.color & 0xffffff) &&
          altarColors.has(sourcePixels[i] & 0xffffff)) {
        source.owners[i] = end;
        hellRims.push(i);
      }
    }
  }
  return { ...source, names, hellRims };
}

/** Terrain geometry and background sprites have different footprints in the
 * engine. Hell's authored backdrop spans its material band INCLUDING the empty
 * gaps between repeated Wang regions; it must not create solid terrain there. */
export function createBackgroundOwnership(
  terrain: TerrainOwnership,
  pixels: Uint32Array,
  config: Record<string, any>,
  plane: VerticalPlane,
  isNGP = false,
): TerrainOwnership {
  if (plane === 0 && !isNGP) {
    if (terrain.waterShore === undefined || !config.watercave) return terrain;
    // Water Cave's authored background stays behind the donor's solid
    // pixels. A neighboring mine's air must not paint its own backdrop.
    const cave = config.watercave.color & 0xffffff;
    const width = terrain.width;
    return {
      ...terrain,
      at(x, y) {
        const cx = Math.floor((x + width * 256) / 512);
        const i = Math.floor((y - WORLD_TOP) / 512) * width + ((cx % width + width) % width);
        return (pixels[i] & 0xffffff) === cave ? -1 : terrain.at(x, y);
      },
    };
  }
  const names = plane === 0 ? [...terrain.names] : [],
    ids = new Map<number, number>();
  for (const [name, conf] of Object.entries(config)) {
    if (plane === 0) {
      if (!NG_PLUS_ORB_BACKGROUNDS[name]) continue;
    } else if (!(plane === 1 && isNGP && NG_PLUS_ORB_BACKGROUNDS[name]) &&
      (!conf.wangFile || STATIC_TERRAIN_BIOMES.has(name) || !BIOME_BACKGROUND_MAP[name])) continue;
    ids.set(conf.color & 0xffffff, names.length);
    names.push(name);
  }
  const owners = plane === 0 ? terrain.owners.slice() : new Int16Array(pixels.length).fill(-1);
  for (let i = 0; i < pixels.length; i++) {
    const id = ids.get(pixels[i] & 0xffffff);
    if (id !== undefined) owners[i] = id;
  }
  const width = terrain.width;
  return {
    width,
    names,
    owners,
    at(worldX: number, localY: number) {
      const cx =
        ((Math.floor((worldX + width * 256) / 512) % width) + width) % width;
      const cy = Math.floor((localY - WORLD_TOP) / 512);
      if (cy < 0 || cy >= 48) return -1;
      const i = cy * width + cx;
      return plane === 0 && terrain.mountainStubs?.has(i) ? terrain.at(worldX, localY) : owners[i];
    },
  };
}
