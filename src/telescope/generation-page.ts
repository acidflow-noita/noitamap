import { InventoryEnemies, ProjectedMembers } from './projected-members';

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
export const GENERATION_PAGE_STRIDE = 9;
const STRIDE = GENERATION_PAGE_STRIDE;
const SCENE = ['x', 'y', 'width', 'height', 'name', 'key', 'variantKey', 'imgData'];
const SPAWN = ['type', 'items', 'x', 'y', 'biome', 'id'];
const ORIGINAL = ['type', 'items', 'x', 'y', 'biome', 'originalBiome', 'originalX', 'originalY', 'id'];
const ENTITY = ['type', 'entity', 'x', 'y', 'id'];
const RAW_SPAWN = SPAWN.slice(0, -1), RAW_ORIGINAL = ORIGINAL.slice(0, -1), RAW_ENTITY = ENTITY.slice(0, -1);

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
export const PAGE_ITEMS = 1024;

/** A fresh generation has two readers of the same immutable, ID-stamped
 * inventory. Either the marker worker or the IndexedDB writer can get there
 * first. Keep each encoded page only until its other reader catches up.
 * Never transfer a shared buffer, since IndexedDB might still need it. */
export function sharePOIPages(worlds: Record<string, unknown[]>) {
  const pending = new Map<string, Map<number, GenerationPage>>();
  return (world: string, offset: number) => {
    let pages = pending.get(world);
    if (!pages) pending.set(world, pages = new Map());
    const saved = pages.get(offset);
    if (saved) {
      pages.delete(offset);
      return saved;
    }
    const page = packGenerationPage(worlds[world].slice(offset, offset + PAGE_ITEMS), world, offset);
    pages.set(offset, page);
    return page;
  };
}
export type SharedPOIPages = ReturnType<typeof sharePOIPages>;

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

/** Fresh scenes carry image handles in the viewer. Project only the same
 * metadata as tile-cache directly into the existing on-disk scene format. */
export function packScenePages(scenes: Record<string, any[]>) {
  const pages = new Map<string, Placements[]>();
  for (const [world, rows] of Object.entries(scenes)) {
    const group: Placements[] = [];
    for (let offset = 0; offset < rows.length; offset += PAGE_ITEMS) {
      const length = Math.min(PAGE_ITEMS, rows.length - offset);
      const data = new Float64Array(length * STRIDE);
      const ids = new Map<string, number>();
      const intern = (value: string) => {
        let id = ids.get(value);
        if (id === undefined) { id = ids.size; ids.set(value, id); }
        return id;
      };
      for (let i = 0; i < length; ++i) {
        const scene = rows[offset + i], at = i * STRIDE;
        if (!scene || typeof scene.name !== 'string' || typeof scene.key !== 'string' ||
            typeof (scene.variantKey || '') !== 'string' || typeof scene.x !== 'number' ||
            typeof scene.y !== 'number' || typeof scene.width !== 'number' || typeof scene.height !== 'number') return;
        data[at] = -1 - intern(scene.name);
        data[at+1] = scene.x; data[at+2] = scene.y;
        data[at+3] = scene.width; data[at+4] = scene.height;
        data[at+5] = intern(scene.key); data[at+6] = intern(scene.variantKey || '');
      }
      group.push({ format: FORMAT, world, offset, data, strings: [...ids.keys()], other: [] });
    }
    pages.set(world, group);
  }
  return pages;
}

export function packGenerationPage(values: unknown[], world: string, offset: number, generated = false): GenerationPage {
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
  let pageToken: object | undefined;
  const prefix = 'd-pw_' + world.replaceAll(',', '_') + '_enemies_';
  for (let i = 0; i < values.length; ++i) {
    const row = values[i] as Record<string, unknown>, start = i * STRIDE;
    if (!row || typeof row !== 'object' || typeof row.x !== 'number' || typeof row.y !== 'number') {
      other.push(row);
      continue;
    }
    const direct = generated && row instanceof InventoryEnemies;
    if (direct ? !row.claim(pageToken ??= {}) : packed.has(row)) return values;
    if (!generated && row.imgData === null && typeof row.width === 'number' && typeof row.height === 'number'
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
    // On a scan worker, canonical IDs are implicit in the immutable row's
    // final position. Only unusual records need their own ID strings here.
    const projected = direct ? row : generated && row.items instanceof ProjectedMembers ? row.items : undefined;
    if (row.type === 'enemies' && typeof row.biome === 'string' &&
        (projected || (Array.isArray(row.items) && Object.keys(row.items).length === row.items.length))) {
      const items = row.items as any[], original = typeof row.originalBiome === 'string';
      const count = projected?.length ?? items.length;
      const id = generated ? '' : spawnID(prefix, row.x, row.y, offset + i);
      let valid = (!original || (typeof row.originalX === 'number' && typeof row.originalY === 'number'))
        && count > 0 && count <= MAX_CHILDREN
        && (direct || (generated ? shape(row, original ? RAW_ORIGINAL : RAW_SPAWN)
          : shape(row, original ? ORIGINAL : SPAWN) && row.id === id));
      for (let j = 0; valid && !projected && j < items.length; j++) {
        const child = items[j];
        valid = Object.hasOwn(items, j) && child?.type === 'entity' && typeof child.entity === 'string'
          && typeof child.x === 'number' && typeof child.y === 'number'
          && (generated ? shape(child, RAW_ENTITY) : shape(child, ENTITY) && child.id === childID(id, child.x, child.y, j));
      }
      if (valid) {
        if (!direct && packed.has(items)) return values;
        if (projected) {
          const entity = intern(projected.entity);
          if (count === 1) {
            const delta = projected.offsets[projected.start];
            data[start] = 1 + entity;
            data[start + 3] = row.x + 5 + delta;
            data[start + 4] = row.y + 5 + delta;
          } else {
            data[start] = GROUP;
            data[start + 3] = children.length;
            data[start + 4] = count;
            for (let j = 0; j < count; j++) {
              const delta = projected.offsets[projected.start + j];
              children.push(entity, row.x + 5 + delta, row.y + 5 + delta);
            }
          }
        } else if (items.length === 1) {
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
        if (!direct) { packed.add(row); packed.add(items); }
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

// A regular three-world restore expands over 60,000 IDs. Construct one ASCII
// block per page so the final strings don't keep many intermediate strings
// alive until search and marker code first read the IDs. This is local scratch,
// never part of the stored representation or the resulting object graph.
const ID_BUFFER_SIZE = 256 * 1024;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const childLabel = encoder.encode('_item_entity_');
let idBuffer: Uint8Array | undefined;

// Decimal pairs avoid repeated division by variable powers of ten
// across every creature and child in a newly generated inventory.
const pairs = new Uint8Array(200);
for (let i = 0; i < 100; i++) {
  pairs[2 * i] = 48 + Math.floor(i / 10);
  pairs[2 * i + 1] = 48 + i % 10;
}

function writePair(bytes: Uint8Array, at: number, n: number) {
  bytes[at] = pairs[n * 2];
  bytes[at + 1] = pairs[n * 2 + 1];
}

// Math.round and writing a plain zero for -0 match spawnID and childID.
function writeNumber(bytes: Uint8Array, at: number, value: number) {
  let n = Math.round(value);
  if (n < 0) { bytes[at++] = 45; n = -n; }
  if (n < 10) { bytes[at] = 48 + n; return at + 1; }
  if (n < 100) { writePair(bytes, at, n); return at + 2; }
  const stop = at + (n < 1000 ? 3 : n < 10000 ? 4 : n < 100000 ? 5 : n < 1000000 ? 6 : 7);
  let end = stop;
  while (n >= 100) {
    const next = (n / 100) | 0;
    end -= 2;
    writePair(bytes, end, n - next * 100);
    n = next;
  }
  if (n < 10) bytes[at] = 48 + n;
  else writePair(bytes, at, n);
  return stop;
}

function writePosition(bytes: Uint8Array, at: number, x: number, y: number, i: number) {
  at = writeNumber(bytes, at, x); bytes[at++] = 95; // '_'
  at = writeNumber(bytes, at, y); bytes[at++] = 95;
  at = writeNumber(bytes, at, i); bytes[at++] = 10; // newline between IDs
  return at;
}

// Fall back to the original formatters for scenes, unusual world names,
// large groups or coordinates. All records still pass the normal validation.
function pageIDBytes(data: Float64Array, children: Float64Array | undefined, prefix: string, offset: number) {
  const length = data.length / STRIDE;
  // 30 prefix bytes + three signed seven-digit fields + separators fit in
  // 64 bytes. Adding the child labels, coordinates and index fits in 96.
  if (data[0] < 0 || prefix.length > 30 || !/^[a-z0-9_-]+$/.test(prefix)
      || !Number.isSafeInteger(offset) || offset < 0 || offset + length > 10_000_000
      || length * (64 + 96) + (children?.length ?? 0) / 3 * 96 > ID_BUFFER_SIZE) return;
  const bytes = idBuffer ??= new Uint8Array(ID_BUFFER_SIZE);
  const label = encoder.encode(prefix);
  let at = 0, cursor = 0;
  for (let p = 0; p < data.length; p += STRIDE) {
    const tag = data[p];
    if (!(tag > 0)) continue;
    const x = data[p + 1], y = data[p + 2], u = data[p + 3], v = data[p + 4];
    if (!(Math.abs(x) <= 9_999_999 && Math.abs(y) <= 9_999_999)) return;
    const start = at;
    bytes.set(label, at); at += label.length;
    at = writePosition(bytes, at, x, y, offset + p / STRIDE);
    const end = at - 1; // exclude the newline when copying the parent ID
    const count = tag === GROUP ? v : 1;
    if (tag === GROUP && (!children || u !== cursor || !Number.isInteger(count) || count < 2 ||
        count > MAX_CHILDREN || cursor + count * 3 > children.length)) return;
    for (let j = 0; j < count; j++) {
      const cx = count === 1 ? u : children![cursor + 1], cy = count === 1 ? v : children![cursor + 2];
      if (!(Math.abs(cx) <= 9_999_999 && Math.abs(cy) <= 9_999_999)) return;
      if (count > 1) cursor += 3;
      bytes[at++] = 100; bytes[at++] = 45; // 'd-'
      bytes.copyWithin(at, start, end); at += end - start;
      bytes.set(childLabel, at); at += childLabel.length;
      at = writePosition(bytes, at, cx, cy, j);
    }
  }
  return bytes.subarray(0, at);
}

/** Format the link strings on the same thread that produced the numeric
 * rows. Transfer just the used part of the scratch space. Neither cache nor
 * marker readers need this copy. */
export function preparePageIDs(page: GenerationPage) {
  if (Array.isArray(page)) return;
  const prefix = 'd-pw_' + page.world.replaceAll(',', '_') + '_enemies_';
  return pageIDBytes(page.data, page.children, prefix, page.offset)?.slice();
}

/** Only called on validated compact rows left in place by unpackGenerationPage.
 * The viewer still owns the actual IDs, parent metadata and source coordinates. */
export function visitSpawnMembers(page: Placements, index: number,
  visit: (entity: string, biome: string, x: number, y: number, child: number, count: number) => void) {
  const at = index * STRIDE, { data, strings, children } = page;
  const tag = data[at], biome = strings[data[at + 8]];
  if (tag !== GROUP) {
    visit(strings[tag - 1], biome, data[at + 3], data[at + 4], 0, 1);
    return;
  }
  const count = data[at + 4];
  for (let j = 0, c = data[at + 3]; j < count; ++j, c += 3)
    visit(strings[children![c]], biome, children![c + 1], children![c + 2], j, count);
}

/** A streaming projector may retain canonical rows in the packet. Holes
 * preserve the exact root indices of the remaining ordinary records. */
export function unpackGenerationPage(page: GenerationPage, world: string, offset: number, length: number,
  keepPacked?: (entity: string) => boolean, preparedIDs?: Uint8Array,
): unknown[] | undefined {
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
  const bytes = keepPacked ? undefined : preparedIDs ?? pageIDBytes(data, children, prefix, offset);
  const ids = bytes && decoder.decode(bytes).split('\n');
  let next = 0, cursor = 0, position = 0;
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
      if (keepPacked && tag !== GROUP) {
        if (!valid(tag - 1)) return;
        if (keepPacked(strings[tag - 1])) continue;
      }
      if (tag === GROUP) {
        if (!children || u !== cursor || !Number.isInteger(v) || v < 2 || v > MAX_CHILDREN || cursor + v * 3 > children.length) return;
        if (keepPacked) {
          let direct = true;
          for (let j = cursor; j < cursor + v * 3; j += 3) {
            if (!valid(children[j])) return;
            if (!keepPacked(strings[children[j]])) direct = false;
          }
          if (direct) { cursor += v * 3; continue; }
        }
      }
      const id = ids ? ids[position++] : spawnID(prefix, x, y, offset + i);
      let items;
      if (tag === GROUP && children) {
        items = new Array(v);
        for (let j = 0; j < v; j++) {
          const name = children[cursor++], cx = children[cursor++], cy = children[cursor++];
          if (!valid(name)) return;
          items[j] = { type: 'entity', entity: strings[name], x: cx, y: cy, id: ids ? ids[position++] : childID(id, cx, cy, j) };
        }
      } else {
        if (!valid(tag - 1)) return;
        items = [{ type: 'entity', entity: strings[tag - 1], x: u, y: v, id: ids ? ids[position++] : childID(id, u, v) }];
      }
      const biome = strings[data[start + 8]];
      output[i] = key === 0 ? { type: 'enemies', items, x, y, biome, id }
        : { type: 'enemies', items, x, y, biome, originalBiome: strings[key - 1], originalX: extra, originalY: data[start + 7], id };
    }
  }
  if (preparedIDs && ids && (ids.length !== position + 1 || ids[position] !== '')) return;
  if (other.length === next && cursor === (children?.length ?? 0)) return output;
}
