import { ProjectedMembers } from './projected-members';

/** Enemy groups account for most of a generated world's object graph. Move
 * these pre-ID rows in a single transferable buffer. A record starts with a
 * signed 1-based biome index, x and y. Negative tags also carry the original
 * biome and coordinates. Each group ends with a count and (name, x, y)
 * triples. Zero points to the next ordinary structured-clone record. */
interface EnemyRows {
  count: number;
  numbers: Float64Array;
  names: string[];
}

const group = ['type', 'items', 'x', 'y', 'biome'];
const remapped = [...group, 'originalBiome', 'originalX', 'originalY'];
const child = ['type', 'entity', 'x', 'y'];

function shape(value: object, fields: string[]) {
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(value);
  if (keys.length !== fields.length) return false;
  for (let i = 0; i < keys.length; ++i) if (keys[i] !== fields[i]) return false;
  return true;
}

function canPack(row: any, original: boolean): boolean {
  if (row?.type !== 'enemies' || typeof row.biome !== 'string' ||
      typeof row.x !== 'number' || typeof row.y !== 'number' ||
      (original && (typeof row.originalX !== 'number' || typeof row.originalY !== 'number')) ||
      !shape(row, original ? remapped : group)) return false;
  if (row.items instanceof ProjectedMembers) return true;
  if (!Array.isArray(row.items) || Object.keys(row.items).length !== row.items.length) return false;
  for (const item of row.items) {
    if (item?.type !== 'entity' || typeof item.entity !== 'string' ||
        typeof item.x !== 'number' || typeof item.y !== 'number' || !shape(item, child)) return false;
  }
  return true;
}

// If an unusual quest, pickup or group refers to an already packed object,
// retain the entire original graph. Never split a shared mutable reference.
function overlaps(raw: unknown[], packed: Set<object>) {
  const pending = raw.slice();
  const seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    if (packed.has(value)) return true;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) continue;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return true;
    seen.add(value);
    for (const key in value) if (Object.hasOwn(value, key)) {
      const field = (value as Record<string, unknown>)[key];
      if (field && typeof field === 'object') pending.push(field);
    }
  }
  return false;
}

function expandMembers(poi: any) {
  if (poi?.items instanceof ProjectedMembers) poi.items = poi.items.expand(poi.x, poi.y);
}

/** Preserve the ordinary POI representation on every fallback, including
 * when a shared reference forces the whole packet back to structured clone. */
export function packWorldPOIs(pois: any[]) {
  const result = tryPack(pois);
  if (!result) pois.forEach(expandMembers);
  return result;
}

function tryPack(pois: any[]) {
  if (pois.length < 64) return;
  const names: string[] = [];
  const ids = new Map<string, number>();
  const intern = (s: string) => {
    let id = ids.get(s);
    if (id === undefined) { id = names.push(s); ids.set(s, id); }
    return id;
  };
  // Reserve one word per POI and budget nine more for the common case.
  // Larger groups pass through unchanged when space runs out.
  const numbers = new Float64Array(pois.length * 10);
  const raw: any[] = [], packed = new Set<object>();
  let at = 0;
  for (let i = 0; i < pois.length; i++) {
    const p = pois[i], original = typeof p?.originalBiome === 'string';
    if (!canPack(p, original) ||
        at + (original ? 7 : 4) + p.items.length * 3 + (pois.length - i - 1) > numbers.length) {
      expandMembers(p);
      raw.push(p);
      numbers[at++] = 0;
      continue;
    }
    if (packed.has(p) || packed.has(p.items)) return;
    packed.add(p);
    packed.add(p.items);
    const owner = intern(p.biome);
    numbers[at++] = original ? -owner : owner;
    numbers[at++] = p.x;
    numbers[at++] = p.y;
    if (original) {
      numbers[at++] = intern(p.originalBiome);
      numbers[at++] = p.originalX;
      numbers[at++] = p.originalY;
    }
    numbers[at++] = p.items.length;
    if (p.items instanceof ProjectedMembers) {
      const members = p.items, id = intern(members.entity);
      for (let j = 0; j < members.length; j++) {
        const delta = members.offsets[members.start + j];
        numbers[at++] = id;
        numbers[at++] = p.x + 5 + delta;
        numbers[at++] = p.y + 5 + delta;
      }
      continue;
    }
    for (const item of p.items) {
      if (packed.has(item)) return;
      packed.add(item);
      numbers[at++] = intern(item.entity);
      numbers[at++] = item.x;
      numbers[at++] = item.y;
    }
  }
  if (raw.length * 2 > pois.length || overlaps(raw, packed)) return;
  return { raw, packed: { count: pois.length, numbers: numbers.subarray(0, at), names } };
}

/** Refuse incomplete or mismatched worker messages before publishing a world. */
export function unpackWorldPOIs(raw: any[], packed: EnemyRows): any[] | undefined {
  const { numbers, count, names } = packed;
  if (!(numbers instanceof Float64Array) || !Number.isInteger(count) || count < raw.length ||
      count > numbers.length || !Array.isArray(names) || names.length > numbers.length ||
      !names.every(name => typeof name === 'string')) return;
  const output = new Array(count);
  let at = 0, next = 0;
  for (let i = 0; i < count; i++) {
    const tag = numbers[at++];
    if (tag === 0) {
      if (next >= raw.length) return;
      output[i] = raw[next++];
      continue;
    }
    const biome = names[Math.abs(tag) - 1], x = numbers[at++], y = numbers[at++];
    const original = at;
    if (tag < 0) at += 3;
    const n = numbers[at++];
    if (biome === undefined || !Number.isInteger(n) || n < 0 || n * 3 > numbers.length - at) return;
    const items = new Array(n);
    for (let j = 0; j < n; j++) {
      const entity = names[numbers[at++] - 1];
      if (entity === undefined) return;
      items[j] = { type: 'entity', entity, x: numbers[at++], y: numbers[at++] };
    }
    if (tag > 0) output[i] = { type: 'enemies', items, x, y, biome };
    else {
      const originalBiome = names[numbers[original] - 1];
      if (originalBiome === undefined) return;
      output[i] = { type: 'enemies', items, x, y, biome, originalBiome,
        originalX: numbers[original + 1], originalY: numbers[original + 2] };
    }
  }
  if (at === numbers.length && next === raw.length) return output;
}
