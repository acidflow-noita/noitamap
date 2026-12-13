/** Most full-world pages are creature placements or scene rectangles. Each
 * common record uses nine 64-bit words. Positions retain their exact precision.
 * A signed dictionary index distinguishes entities (+), scenes (-) and native
 * structured-clone records (0). The latter keep all other fields. Only pages
 * with multiple creatures in a spawn need a v2 array of (name, x, y) triples.
 *
 * Never change the ID rule of a stored format when the game's IDs change.
 * Unknown or noncanonical IDs must pass through the native path instead.
 */
const FORMAT = 'placements-v1';
const GROUP_FORMAT = 'placements-v2';
const MAX_CHILDREN = 32;
// Integer tags retain the original v1 layout. A fractional tag cannot
// collide with a dictionary index. Its u/v cells hold a child offset/count.
const GROUP = 0.5;
const STRIDE = 9;
const SCENE = ['x', 'y', 'width', 'height', 'name', 'key', 'variantKey', 'imgData'];
const SPAWN = ['type', 'items', 'x', 'y', 'biome', 'id'];
const ORIGINAL = ['type', 'items', 'x', 'y', 'biome', 'originalBiome', 'originalX', 'originalY', 'id'];
const ENTITY = ['type', 'entity', 'x', 'y', 'id'];

interface Placements {
  format: typeof FORMAT | typeof GROUP_FORMAT;
  children?: Float64Array;
  world: string;
  offset: number;
  data: Float64Array;
  strings: string[];
  other: unknown[];
}
export type GenerationPage = unknown[] | Placements;

function shape(value: object, fields: string[]) {
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(value);
  if (keys.length !== fields.length) return false;
  for (let i = 0; i < keys.length; ++i) if (keys[i] !== fields[i]) return false;
  return true;
}

function spawnID(prefix: string, x: number, y: number, position: number) {
  return prefix + Math.round(x) + '_' + Math.round(y) + '_' + position;
}
function childID(parent: string, x: number, y: number, index = 0) {
  return 'd-' + parent + '_item_entity_' + Math.round(x) + '_' + Math.round(y) + '_' + index;
}

/** If an unusual record refers back to a packed object, keep the whole page in
 * the original representation. Splitting the graph would break that alias. */
function sharesReference(other: unknown[], packed: Set<object>): boolean {
  const seen = new Set<object>();
  const queue = other.slice();
  for (let i = 0; i < queue.length; ++i) {
    const item = queue[i];
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    if (packed.has(item)) return true;
    seen.add(item);
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) continue;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype) return true;
    if (queue.length > 8192) return true;
    for (const key in item) if (Object.hasOwn(item, key)) {
      const child = (item as Record<string, unknown>)[key];
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return false;
}

export function packGenerationPage(values: unknown[], world: string, offset: number): GenerationPage {
  if (values.length < 64) return values;
  const data = new Float64Array(values.length * STRIDE);
  const dict = new Map<string, number>();
  const intern = (text: string) => {
    let index = dict.get(text);
    if (index === undefined) { index = dict.size; dict.set(text, index); }
    return index;
  };
  const packed = new Set<object>(), other: unknown[] = [];
  const children: number[] = [];
  const prefix = 'd-pw_' + world.replaceAll(',', '_') + '_enemies_';
  for (let i = 0; i < values.length; ++i) {
    const row = values[i] as Record<string, unknown>, start = i * STRIDE;
    if (!row || typeof row !== 'object' || typeof row.x !== 'number' || typeof row.y !== 'number') {
      other.push(row);
      continue;
    }
    if (packed.has(row)) return values;
    if (row.imgData === null && typeof row.width === 'number' && typeof row.height === 'number'
        && typeof row.name === 'string' && typeof row.key === 'string' && typeof row.variantKey === 'string'
        && shape(row, SCENE)) {
      data[start] = -1 - intern(row.name);
      data[start + 1] = row.x;
      data[start + 2] = row.y;
      data[start + 3] = row.width;
      data[start + 4] = row.height;
      data[start + 5] = intern(row.key);
      data[start + 6] = intern(row.variantKey);
      packed.add(row);
      continue;
    }
    if (row.type === 'enemies' && typeof row.biome === 'string' && Array.isArray(row.items)
        && row.items.length && row.items.length <= MAX_CHILDREN && Object.keys(row.items).length === row.items.length) {
      const items = row.items, original = typeof row.originalBiome === 'string', id = spawnID(prefix, row.x, row.y, offset + i);
      let valid = (!original || (typeof row.originalX === 'number' && typeof row.originalY === 'number'))
        && shape(row, original ? ORIGINAL : SPAWN) && row.id === id;
      for (let j = 0; valid && j < items.length; j++) {
        const child = items[j];
        valid = Object.hasOwn(items, j) && child?.type === 'entity' && typeof child.entity === 'string'
          && typeof child.x === 'number' && typeof child.y === 'number' && shape(child, ENTITY)
          && child.id === childID(id, child.x, child.y, j);
      }
      if (valid) {
        if (packed.has(items)) return values;
        if (items.length === 1) {
          const child = items[0];
          if (packed.has(child)) return values;
          data[start] = 1 + intern(child.entity);
          data[start + 3] = child.x;
          data[start + 4] = child.y;
          packed.add(child);
        } else {
          data[start] = GROUP;
          data[start + 3] = children.length;
          data[start + 4] = items.length;
          for (let j = 0; j < items.length; j++) {
            const child = items[j];
            if (packed.has(child)) return values;
            children.push(intern(child.entity), child.x, child.y);
            packed.add(child);
          }
        }
        data[start + 1] = row.x;
        data[start + 2] = row.y;
        if (original) {
          data[start + 5] = 1 + intern(row.originalBiome as string);
          data[start + 6] = row.originalX as number;
          data[start + 7] = row.originalY as number;
        }
        data[start + 8] = intern(row.biome);
        packed.add(row); packed.add(items);
        continue;
      }
    }
    other.push(row);
  }
  if (other.length * 2 > values.length || sharesReference(other, packed)) return values;
  if (children.length) return { format: GROUP_FORMAT, world, offset, data, strings: [...dict.keys()], other,
    children: Float64Array.from(children) };
  return { format: FORMAT, world, offset, data, strings: [...dict.keys()], other };
}

export function unpackGenerationPage(page: GenerationPage, world: string, offset: number, length: number): unknown[] | undefined {
  if (Array.isArray(page)) return page.length === length ? page : undefined;
  if (!page || (page.format !== FORMAT && page.format !== GROUP_FORMAT) || page.world !== world || page.offset !== offset) return;
  const { data, strings, other, children } = page;
  if (page.format === GROUP_FORMAT ? !(children instanceof Float64Array) || children.length === 0 ||
      children.length > length * MAX_CHILDREN * 3 : children !== undefined) return;
  if (!(data instanceof Float64Array) || data.length !== length * STRIDE ||
    !Array.isArray(strings) || !Array.isArray(other) || strings.length > length * 3 + (children?.length ?? 0) / 3 || other.length > length) return;
  const valid = (i: number) => Number.isInteger(i) && i >= 0 && i < strings.length && typeof strings[i] === 'string';
  const prefix = 'd-pw_' + world.replaceAll(',', '_') + '_enemies_';
  const output = new Array<unknown>(length);
  let next = 0, cursor = 0;
  for (let i = 0; i < length; i++) {
    const start = i * STRIDE, tag = data[start], x = data[start + 1], y = data[start + 2];
    const u = data[start + 3], v = data[start + 4], key = data[start + 5], extra = data[start + 6];
    if (tag === 0) {
      if (next >= other.length) return;
      output[i] = other[next++];
    } else if (tag < 0) {
      if (!valid(-1 - tag) || !valid(key) || !valid(extra)) return;
      output[i] = { x, y, width: u, height: v, name: strings[-1 - tag], key: strings[key], variantKey: strings[extra], imgData: null };
    } else {
      if (!valid(data[start + 8]) || (key !== 0 && !valid(key - 1))) return;
      const id = spawnID(prefix, x, y, offset + i);
      let items;
      if (tag === GROUP) {
        if (!children || u !== cursor || !Number.isInteger(v) || v < 2 || v > MAX_CHILDREN || cursor + v * 3 > children.length) return;
        items = [];
        for (let j = 0; j < v; j++) {
          const name = children[cursor++], cx = children[cursor++], cy = children[cursor++];
          if (!valid(name)) return;
          items.push({ type: 'entity', entity: strings[name], x: cx, y: cy, id: childID(id, cx, cy, j) });
        }
      } else {
        if (!valid(tag - 1)) return;
        items = [{ type: 'entity', entity: strings[tag - 1], x: u, y: v, id: childID(id, u, v) }];
      }
      const biome = strings[data[start + 8]];
      output[i] = key === 0 ? { type: 'enemies', items, x, y, biome, id }
        : { type: 'enemies', items, x, y, biome, originalBiome: strings[key - 1], originalX: extra, originalY: data[start + 7], id };
    }
  }
  if (other.length === next && cursor === (children?.length ?? 0)) return output;
}
