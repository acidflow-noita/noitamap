import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { generationPackFile, offsetScale, unpackGeneration, validGenerationPack } from '../src/telescope/baked-generation-pack.ts';

const scene = 'x,y,width,height,name,key,variantKey,imgData';
const spawn = 'type,items,x,y,biome';
const original = spawn + ',originalBiome,originalX,originalY';
const shape = row => Object.keys(row).join(',');

/** Preserve arbitrary pickups, wands, custom fields and nested loot as
 * literal records. Only the two repeated placement shapes use templates. */
function columns(rows, spawns) {
  const index = new Map(), templates = [], x = [], y = [], offsets = [];
  let previousX = 0, previousY = 0;
  const slots = rows.map(row => {
    const dx = row.x - previousX, dy = row.y - previousY;
    if (![row.x, row.y, dx, dy].every(Number.isSafeInteger)) return row;
    let entry;
    if (spawns) {
      if (row.type !== 'enemies' || typeof row.biome !== 'string' || !Array.isArray(row.items)) return row;
      const fields = shape(row);
      if (fields !== spawn && !(fields === original && typeof row.originalBiome === 'string' &&
          row.originalX === row.x && row.originalY === row.y)) return row;
      if (!row.items.every(c => c?.type === 'entity' && typeof c.entity === 'string' &&
        Number.isFinite(c.x) && Number.isFinite(c.y) && shape(c) === 'type,entity,x,y')) return row;
      entry = [row.biome, row.originalBiome ?? null, row.items.map(c => c.entity)];
      for (const child of row.items) {
        const shift = child.x - row.x;
        offsets.push(Number.isSafeInteger(shift * offsetScale) && row.x + shift === child.x && row.y + shift === child.y
          ? shift * offsetScale : [child.x, child.y]);
      }
    } else {
      if (shape(row) !== scene || row.imgData !== null) return row;
      const { x: _x, y: _y, ...rest } = row;
      entry = rest;
    }
    previousX = row.x; previousY = row.y;
    x.push(dx); y.push(dy);
    const key = JSON.stringify(entry);
    if (!index.has(key)) { index.set(key, templates.length); templates.push(entry); }
    return index.get(key);
  });
  return { templates, slots, x, y, ...(spawns && { offsets }) };
}

export function packGeneration(metadata) {
  // Match the existing JSON contract, including omitted optional fields.
  const text = JSON.stringify(metadata), file = JSON.parse(text);
  const groups = (input, spawns) => Object.fromEntries(
    Object.entries(input).map(([key, rows]) => [key, columns(rows, spawns)]));
  const encoded = JSON.stringify({ ...file, poisByPW: groups(file.poisByPW, true),
    pixelScenesByPW: groups(file.pixelScenesByPW, false) });
  if (JSON.stringify(unpackGeneration(JSON.parse(encoded))) !== text)
    throw Error('Compact generation does not exactly reproduce generation.json');
  const bytes = gzipSync(encoded, { level: 9 });
  /** @type {import('../src/telescope/baked-generation-pack.ts').GenerationPack} */
  const info = { version: 1, bytes: bytes.length, unpacked: Buffer.byteLength(encoded),
    sha256: createHash('sha256').update(bytes).digest('hex') };
  return { info, bytes };
}

export async function writeGenerationPack(root, metadata) {
  const { info, bytes } = packGeneration(metadata);
  if (!validGenerationPack(info)) return;
  const path = join(root, generationPackFile);
  await writeFile(path + '.tmp', bytes);
  await rename(path + '.tmp', path);
  return info;
}
