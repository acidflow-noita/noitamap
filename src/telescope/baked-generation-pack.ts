import type { BakedGenerationFile } from './baked-generation';

export const generationPackFile = 'generation-v1.bin';
export const offsetScale = 1 << 22;
export interface GenerationPack {
  version: 1;
  bytes: number;
  unpacked: number;
  sha256: string;
}

/** The manifest names an exact set of bytes. Never accept a URL from it. */
export function validGenerationPack(value?: GenerationPack): value is GenerationPack {
  return value?.version === 1 && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    value.bytes <= 8 * 1024 * 1024 && Number.isSafeInteger(value.unpacked) &&
    value.unpacked > 0 && value.unpacked <= 32 * 1024 * 1024 &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256);
}

type Row = Record<string, unknown>;
type Group = [biome: string, originalBiome: string | null, entities: string[]];
type Columns<T> = {
  templates: T[];
  slots: (number | Row)[];
  x: number[];
  y: number[];
  offsets?: (number | [number, number])[];
};
type CompactFile = Omit<BakedGenerationFile, 'poisByPW' | 'pixelScenesByPW'> & {
  poisByPW: Record<string, Columns<Group>>;
  pixelScenesByPW: Record<string, Columns<Row>>;
};

function expand({ templates, slots, x, y, offsets }: Columns<Group | Row>, spawns: boolean) {
  if (!Array.isArray(slots) || !Array.isArray(templates) || !Array.isArray(x) || !Array.isArray(y) ||
      x.length !== y.length || x.length > slots.length || templates.length > x.length ||
      (spawns ? !Array.isArray(offsets) : offsets !== undefined)) throw Error('Invalid baked columns');
  let px = 0, py = 0, position = 0, delta = 0;
  const rows: Row[] = [];
  for (const slot of slots) {
    if (typeof slot !== 'number') {
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) throw Error('Invalid baked row');
      rows.push(slot);
      continue;
    }
    const template = templates[slot];
    px += x[position];
    py += y[position++];
    if (!template || !Number.isSafeInteger(px) || !Number.isSafeInteger(py)) throw Error('Invalid baked placement');
    if (!offsets) {
      if (typeof template !== 'object' || Array.isArray(template)) throw Error('Invalid baked scene');
      rows.push({ x: px, y: py, ...template });
      continue;
    }
    if (!Array.isArray(template) || typeof template[0] !== 'string' ||
        (template[1] !== null && typeof template[1] !== 'string') || !Array.isArray(template[2]))
      throw Error('Invalid baked group');
    const [biome, originalBiome, entities] = template;
    const items = [];
    for (const entity of entities) {
      const offset = offsets[delta++];
      if (typeof entity !== 'string') throw Error('Invalid baked entity');
      // Only an exactly reversible, common X/Y shift uses the integer form.
      // Other positions retain both original JSON numbers.
      if (typeof offset === 'number' && Number.isSafeInteger(offset)) {
        const shift = offset / offsetScale;
        items.push({ type: 'entity', entity, x: px + shift, y: py + shift });
      } else if (Array.isArray(offset) && offset.length === 2 && offset.every(Number.isFinite)) {
        items.push({ type: 'entity', entity, x: offset[0], y: offset[1] });
      } else throw Error('Invalid baked offset');
    }
    rows.push(originalBiome === null ? { type: 'enemies', items, x: px, y: py, biome }
      : { type: 'enemies', items, x: px, y: py, biome, originalBiome, originalX: px, originalY: py });
  }
  if (position !== x.length || delta !== (offsets?.length ?? 0)) throw Error('Unused baked coordinates');
  return rows;
}

export function unpackGeneration(file: CompactFile): BakedGenerationFile {
  const records = (groups: Record<string, Columns<Group | Row>>, spawns: boolean) =>
    Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, expand(rows, spawns)]));
  return { ...file, poisByPW: records(file.poisByPW, true), pixelScenesByPW: records(file.pixelScenesByPW, false) };
}

/** Verify the small payload before inflation. Bound the output even if a
 * malformed publication advertises the wrong uncompressed length. */
export async function readGenerationPack(blob: Blob, info: GenerationPack) {
  if (!validGenerationPack(info) || blob.size !== info.bytes) throw Error('Invalid baked pack length');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  if (Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') !== info.sha256)
    throw Error('Invalid baked pack digest');
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoded = new Uint8Array(info.unpacked);
  let cursor = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      decoded.set(value, cursor);
      cursor += value.byteLength;
    }
  } finally { void stream.cancel().catch(() => {}); }
  if (cursor !== decoded.length) throw Error('Incomplete baked pack');
  return unpackGeneration(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)));
}
