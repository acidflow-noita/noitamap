/** Full-detail Regular maps contain over a thousand constant-fill chunks.
 * Transfer every numeric field unchanged and intern each biome/material pair.
 * Keep ordinary structured clone if the fork adds a field or changes shape. */
const fillKeys = ['biomeName', 'x', 'y', 'correctedX', 'correctedY', 'w', 'h', 'path', 'buffer',
  'isFill', 'fillMaterial', 'width', 'mapH', 'tileIndices', 'xmax', 'ymax', 'tileSize', 'numHTiles',
  'numVTiles', 'chunkBasePos', 'minX', 'minY', 'validChunks', 'poisByPW', 'pixelSceneRooms'];
const xy = ['x', 'y'];
// Each row stores the original slot, type index, x, y, correctedX,
// correctedY, w, h, width, mapH, minX and minY, all as JS numbers.
const stride = 12;
export type WorkerFills = { entries: Float64Array; types: { biome: string; fillMaterial: string }[] };
export type FillBatch = { after: number; biome: string; fillMaterial: string; cells: number[]; stride: number };

function shape(value: object, keys: string[]) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  for (let i = 0; i < own.length; i++) if (keys[i] !== own[i]) return false;
  return true;
}

function isFillRecord(layer: any) {
  return layer.isFill === true && shape(layer, fillKeys) && layer.buffer === null && layer.path === null &&
    layer.tileIndices === null && layer.xmax === null && layer.ymax === null && layer.tileSize === null &&
    layer.numHTiles === null && layer.numVTiles === null && layer.pixelSceneRooms === null &&
    typeof layer.biomeName === 'string' && typeof layer.fillMaterial === 'string' &&
    shape(layer.chunkBasePos, xy) && Object.is(layer.chunkBasePos.x, layer.minX) &&
    Object.is(layer.chunkBasePos.y, layer.minY) && shape(layer.poisByPW, []) &&
    layer.validChunks instanceof Set && layer.validChunks.size === 1 &&
    layer.validChunks.has(layer.minX + ',' + layer.minY) &&
    [layer.x, layer.y, layer.correctedX, layer.correctedY, layer.w, layer.h,
      layer.width, layer.mapH, layer.minX, layer.minY].every(Number.isFinite);
}

export function packWorkerLayout(layers: readonly any[], generated?: readonly FillBatch[]) {
  let count = 0;
  if (generated?.length) {
    for (const batch of generated) count += batch.cells.length;
    if (layers.length + count > 65535) return;
  } else {
    if (layers.length > 65535) return;
    for (const layer of layers) if (layer.isFill) count++;
  }
  if (count === 0) return;
  const entries = new Float64Array(count * stride);
  const types: WorkerFills['types'] = [];
  const ids = new Map<string, number>();
  const rest = [];
  let at = 0;
  function write(index: number, id: number, x: number, y: number, correctedX: number, correctedY: number,
    w: number, h: number, width: number, mapH: number, minX: number, minY: number) {
    entries[at++] = index;
    entries[at++] = id;
    entries[at++] = x;
    entries[at++] = y;
    entries[at++] = correctedX;
    entries[at++] = correctedY;
    entries[at++] = w;
    entries[at++] = h;
    entries[at++] = width;
    entries[at++] = mapH;
    entries[at++] = minX;
    entries[at++] = minY;
  }
  // The map generator emits a single batch for each enabled fill biome.
  // No per-cell Set, chunk origin or object shape check is needed here.
  if (generated?.length) for (const { after, biome, fillMaterial, cells, stride: cols } of generated) {
    const id = types.length;
    types.push({ biome, fillMaterial });
    for (const cell of cells) {
      const x = cell % cols, y = Math.floor(cell / cols);
      const left = Math.floor(x * 512 / 10), top = Math.floor(y * 512 / 10);
      const w = Math.floor((x + 1) * 512 / 10) - left, h = Math.floor((y + 1) * 512 / 10) - top;
      write(after + at / stride, id, x * 512, y * 512, left * 10, top * 10, w * 10, h * 10, w, h, x, y);
    }
  }
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer.isFill) {
      if (layer.path != null && !Array.isArray(layer.path)) return;
      if (layer.path?.length) {
        const path = new Float64Array(layer.path.length * 2);
        for (let j = 0; j < layer.path.length; j++) {
          const point = layer.path[j];
          if (!shape(point, xy) || typeof point.x !== 'number' || typeof point.y !== 'number') return;
          path[2 * j] = point.x;
          path[2 * j + 1] = point.y;
        }
        rest.push({ ...layer, path });
      } else rest.push(layer);
      continue;
    }
    if (generated?.length || !isFillRecord(layer)) return;
    const { biomeName: biome, fillMaterial } = layer;
    let id = ids.get(biome);
    if (id === undefined) {
      id = types.length;
      types.push({ biome, fillMaterial });
      ids.set(biome, id);
    } else if (types[id].fillMaterial !== fillMaterial) return;
    write(i, id, layer.x, layer.y, layer.correctedX, layer.correctedY,
      layer.w, layer.h, layer.width, layer.mapH, layer.minX, layer.minY);
  }
  return { layers: rest, fills: { entries, types } };
}

export function unpackWorkerLayout(layers: readonly any[], packed: WorkerFills) {
  if (!packed) return;
  const { entries, types } = packed;
  if (!(entries instanceof Float64Array) || !entries.length || entries.length % stride || !Array.isArray(types)) return;
  const size = layers.length + entries.length / stride;
  if (size > 65535) return;
  const result = new Array(size);
  let at = 0, next = 0;
  for (let i = 0; i < size; i++) {
    if (entries[at] !== i) {
      if (next >= layers.length) return;
      const layer = layers[next++];
      if (!layer) return;
      const path = layer.path;
      if (path != null && !(path instanceof Float64Array) && (!Array.isArray(path) || path.length)) return;
      if (path instanceof Float64Array) {
        if (path.length % 2) return;
        const points = new Array(path.length / 2);
        for (let j = 0; j < points.length; j++) points[j] = { x: path[2 * j], y: path[2 * j + 1] };
        result[i] = { ...layer, path: points };
      } else result[i] = layer;
      continue;
    }
    for (let j = 2; j < stride; j++) if (!Number.isFinite(entries[at + j])) return;
    const type = types[entries[at + 1]];
    if (typeof type?.biome !== 'string' || typeof type.fillMaterial !== 'string') return;
    const minX = entries[at + 10], minY = entries[at + 11];
    result[i] = {
      biomeName: type.biome, x: entries[at + 2], y: entries[at + 3],
      correctedX: entries[at + 4], correctedY: entries[at + 5], w: entries[at + 6], h: entries[at + 7],
      path: null, buffer: null, isFill: true, fillMaterial: type.fillMaterial,
      width: entries[at + 8], mapH: entries[at + 9],
      tileIndices: null, xmax: null, ymax: null, tileSize: null, numHTiles: null, numVTiles: null,
      chunkBasePos: { x: minX, y: minY }, minX, minY, validChunks: new Set([minX + ',' + minY]),
      poisByPW: {}, pixelSceneRooms: null,
    };
    at += stride;
  }
  if (at === entries.length && next === layers.length) return result;
}
