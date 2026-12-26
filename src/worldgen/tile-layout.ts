/**
 * Assemble the world in biome configuration order. The layer format and
 * gameplay rules follow noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt.
 */
import { getWorldCenter } from './biome-layout';
import { preparedTemplate } from '../telescope/template-inputs';
import { maskUnclaimedChunks, minePathContacts } from '../telescope/wang-layout';
import { tryWangRegion } from '../telescope/wang-region';
import type { FillBatch } from '../telescope/worker-layout';
import type { WangScan } from '../telescope/wang-scan';

type Image = Parameters<typeof tryWangRegion>[0];
type Box = [number, number, number, number];
type Colors = Record<string, number[]>;
type Biome = {
  color: number; enabled?: boolean; wangFile?: string; wangData?: Image;
  sceneOnly?: boolean; fillMaterial?: string; extraRerolls?: number; offsetY?: number; randomColors?: Colors;
};
type Checkpoint = (() => Promise<void> | undefined) | null;
export type TileRegion = {
  image: Image; width: number; height: number; minX: number; minY: number;
  seed: number; ng: number; extra: number; checkPath: boolean;
  start: { x: number; len: number } | null; mine: boolean;
  overlay?: Image; blocked?: readonly number[]; colors?: Colors;
};
export type TileResult = NonNullable<ReturnType<typeof tryWangRegion>>;

// Scene marker colors reserved during the Mines and Coal Pits entrance search.
const roomColors = [0x00ac6e, 0x70d79e, 0x70d79f, 0x70d7a0, 0x70d7a1, 0x7868ff,
  0xc35700, 0xff0080, 0xff00ff, 0xff0aff, 0x00ac64];
let entrance: Image | undefined;
const boundary = (chunk: number) => Math.floor(chunk * 512 / 10);

/** The bitmap is small. One pass indexes cells for *all* biomes, including
 * the many fill-only materials. Preserve row-major discovery within a color. */
function indexChunks(pixels: ArrayLike<number>) {
  const index = new Map<number, number[]>();
  for (let i = 0; i < pixels.length; i++) {
    const color = pixels[i];
    const cells = index.get(color);
    if (cells) cells.push(i);
    else index.set(color, [i]);
  }
  return index;
}

function boxesForColor(pixels: ArrayLike<number>, stride: number, cells: number[], seen: Uint32Array,
  queue: Uint32Array, stamp: number, color: number) {
  const boxes: Box[] = [];
  let tail = 0;
  function add(i: number) {
    if (seen[i] === stamp || pixels[i] !== color) return;
    queue[tail++] = i;
    seen[i] = stamp;
  }
  for (const first of cells) {
    if (seen[first] === stamp) continue;
    tail = 0;
    add(first);
    let left = first % stride, right = left;
    const top = Math.floor(first / stride);
    let bottom = top;
    for (let head = 0; head < tail; head++) {
      const i = queue[head], x = i % stride;
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = Math.max(bottom, Math.floor(i / stride));
      if (x > 0) add(i - 1);
      if (x + 1 < stride) add(i + 1);
      if (i >= stride) add(i - stride);
      if (i + stride < pixels.length) add(i + stride);
    }
    // An earlier rectangle already incorporates any island it encloses.
    if (!boxes.some(([l, t, r, b]) => l <= left && t <= top && right <= r && bottom <= b))
      boxes.push([left, top, right, bottom]);
  }
  return boxes;
}

function pathStart(left: number, width: number, mine: boolean, ng: number, mode: string) {
  if (mine) return { x: 142, len: 12 };
  const origin = 512 * (left - getWorldCenter(ng > 0, mode));
  const x = Math.trunc((159 - origin) / 10);
  // The corridor is seven tiles wide, but the route begins at its left edge.
  return x >= 0 && x + 6 < width ? { x, len: 0 } : null;
}

function bitmap(image: Image) {
  const pixels = new Uint8Array(3 * image.width * (image.height + 4));
  for (let i = 0, j = 12 * image.width; j < pixels.length; i += 4) {
    pixels[j++] = image.data[i];
    pixels[j++] = image.data[i + 1];
    pixels[j++] = image.data[i + 2];
  }
  return pixels;
}

// A regular map contains over 1,200 fill records. Keep them bufferless
// and in the exact property order required by the compact worker transfer.
function fillLayer(biomeName: string, minX: number, minY: number, fillMaterial: string) {
  const x0 = boundary(minX), y0 = boundary(minY);
  const width = boundary(minX + 1) - x0, mapH = boundary(minY + 1) - y0;
  return {
    biomeName, x: minX * 512, y: minY * 512, correctedX: x0 * 10, correctedY: y0 * 10,
    w: width * 10, h: mapH * 10, path: null, buffer: null, isFill: true, fillMaterial,
    width, mapH, tileIndices: null, xmax: null, ymax: null, tileSize: null, numHTiles: null, numVTiles: null,
    chunkBasePos: { x: minX, y: minY }, minX, minY,
    validChunks: new Set([minX + ',' + minY]), poisByPW: {}, pixelSceneRooms: null,
  };
}

function staticLayer(biomeName: string, minX: number, minY: number, image: Image) {
  const { width, height: mapH } = image;
  return {
    biomeName, x: minX * 512, y: minY * 512, correctedX: boundary(minX) * 10, correctedY: boundary(minY) * 10,
    w: width * 10, h: mapH * 10, path: null, buffer: bitmap(image),
    width, mapH, tileIndices: null, xmax: null, ymax: null, tileSize: null, numHTiles: null, numVTiles: null,
    chunkBasePos: { x: minX, y: minY }, minX, minY,
    validChunks: null, poisByPW: {}, pixelSceneRooms: null,
  };
}

function regionLayer(result: TileResult, biomeName: string, validChunks: Set<string>, offset: number,
  mineContacts?: Uint8Array) {
  const { minX, minY, width, mapH, buffer, tileIndices, xmax, ymax, tileSize, numHTiles, numVTiles,
    pixelSceneRooms } = result.region;
  // Each region owns its decoded path. Translate in place before transfer.
  for (const point of result.path) point.y -= offset;
  return {
    biomeName, x: minX * 512, y: minY * 512, correctedX: boundary(minX) * 10, correctedY: boundary(minY) * 10,
    w: width * 10, h: mapH * 10, path: result.path, buffer,
    width, mapH, tileIndices, xmax, ymax, tileSize, numHTiles, numVTiles,
    chunkBasePos: { x: minX, y: minY }, minX, minY,
    validChunks, poisByPW: {}, ...(mineContacts && { mineContacts }), pixelSceneRooms,
  };
}

async function generate(full: boolean, pixels: ArrayLike<number>, stride: number, rows: number,
  config: Record<string, Biome>, seed: number, ng: number, rerolls = 0, mode = 'normal', checkpoint?: Checkpoint,
  batches?: FillBatch[], scan?: WangScan) {
  if (pixels.length !== stride * rows) throw Error('Invalid biome map dimensions');
  const cellsByColor = indexChunks(pixels);
  const queue = new Uint32Array(pixels.length);
  const seen = new Uint32Array(pixels.length), painted = new Uint32Array(pixels.length);
  const layers = [];
  const nightmare = mode === 'nightmare';
  let stamp = 0, fallback: typeof import('./tile-fallback') | undefined;
  for (const name of Object.keys(config)) {
    const pause = checkpoint?.();
    if (pause) await pause;
    const biome = config[name], cells = cellsByColor.get(biome.color);
    if (!biome.enabled || !cells) continue;
    const { wangFile: file, wangData: image } = biome;
    if (!file) {
      if (full && biome.fillMaterial && !biome.sceneOnly) {
        // Fill cells have no spawn data. The compact worker encodes their
        // row-major indices directly, preserving the intervening regions.
        if (batches) batches.push({ after: layers.length, biome: name, fillMaterial: biome.fillMaterial, cells, stride });
        else for (const i of cells) layers.push(fillLayer(name, i % stride, Math.floor(i / stride), biome.fillMaterial));
      }
      continue;
    }
    if (!image) continue;
    const mine = file.endsWith('coalmine.png');
    const blocked = mine || file.endsWith('excavationsite.png') ? roomColors : undefined;
    if (mine && !nightmare && !entrance) {
      entrance = preparedTemplate('../data/wang_tiles/extra_layers/coalmine.png');
      if (!entrance) throw Error('Missing Mines entrance');
    }
    for (const box of boxesForColor(pixels, stride, cells, seen, queue, ++stamp, biome.color)) {
      const wait = checkpoint?.();
      if (wait) await wait;
      const [left, top, right, bottom] = box;
      if (file.includes('static')) {
        const layer = staticLayer(name, left, top, image);
        layers.push(layer);
        scan?.append(layer);
        continue;
      }
      // A painted box claims every matching cell, even on disconnected
      // islands. Reuse the completed flood queue and only commit a claim
      // if generation succeeds. The native scan consumes the same mask.
      const claimed = new Set<string>();
      let claims = 0;
      for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
        const i = y * stride + x;
        if (pixels[i] !== biome.color || painted[i] === stamp) continue;
        queue[claims++] = i;
        claimed.add(x + ',' + y);
      }
      const width = boundary(right + 1) - boundary(left);
      const height = boundary(bottom + 1) - boundary(top) + 4;
      const extra = (biome.extraRerolls || 0) + rerolls;
      const checkPath = bottom - top < 4;
      const start = pathStart(left, width, mine, ng, mode);
      const overlay = mine && !nightmare ? entrance : undefined;
      const colors = biome.randomColors;
      // The worker can run a whole route search at once. On the page,
      // preserve input/cancellation checkpoints between expensive retries.
      // Oversize Mines need connectivity before the image repeats.
      const earlyContacts = name === 'coalmine' && (width > 1024 || height > 1028);
      // A tall region skips pathfinding entirely. Its single candidate can
      // run natively on the page without merging any retry checkpoints.
      if (checkpoint && !checkPath) {
        const resume = checkpoint();
        if (resume) await resume;
      }
      let result = (!checkpoint || !checkPath) && !earlyContacts
        ? tryWangRegion(image, width, height, left, top, seed, ng, extra, checkPath, start, mine, nightmare,
          overlay, blocked, { colors, claim: scan ? { bounds: box, chunks: claimed, contacts: name === 'coalmine' } : undefined }) : undefined;
      const repeat = !result && (width > 1024 || height > 1028);
      if (!result) {
        fallback ??= await import('./tile-fallback');
        result = await fallback.generateRegion({ image, width, height, minX: left, minY: top, seed, ng, extra,
          checkPath, start, mine, overlay, blocked, colors }, checkPath ? checkpoint : null);
        if (!result) continue;
      }
      const { prepared } = result;
      const contacts = prepared ? prepared.contacts : name === 'coalmine' ? minePathContacts(result.region) : undefined;
      if (repeat) fallback!.repeatRegion(result.region.buffer, width, height);
      for (let i = 0; i < claims; i++) painted[queue[i]] = stamp;
      if (!prepared) maskUnclaimedChunks(result.region.buffer, width, box, claimed);
      const layer = regionLayer(result, name, claimed, biome.offsetY ?? 4, contacts);
      layers.push(layer);
      scan?.append(layer, prepared?.receipt);
    }
  }
  return layers;
}

export const generateFullTiles = generate.bind(null, true);
export const generateClassicTiles = generate.bind(null, false);
