import { worldKernel, type WorldKernel } from './world-kernel';
import { maskUnclaimedChunks, minePathContacts } from './wang-layout';

interface Image {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

interface WangExports {
  wang_template(width: number, height: number): number;
  wang_mines_overlay(width: number, height: number): number;
  wang_room_colors(): number;
  wang_region(handle: number, width: number, height: number, seed: number, ng: number,
    rerolls: number, flags: number, startX: number, startLength: number): number;
  wang_region_view?: WangExports['wang_region'];
}
type Engine = WorldKernel & WangExports;
type Opening = { x: number; len: number };
type Claim = { bounds: number[]; chunks: Set<string>; contacts: boolean };
type Registry = {
  templates: WeakMap<Image, number>;
  overlay?: Image;
  blocked?: readonly number[];
  failed?: boolean;
  used?: boolean;
};
const instances = new WeakMap<WorldKernel, Registry>();
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function upload(engine: Engine, bytes: ArrayBufferView): boolean {
  const offset = engine.input_ptr(bytes.byteLength);
  if (!offset) return false;
  new Uint8Array(engine.memory.buffer, offset, bytes.byteLength)
    .set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return true;
}

function validImage(image?: Image): image is Image {
  return !!image && Number.isInteger(image.width) && image.width > 0 && image.width <= 4096 &&
    Number.isInteger(image.height) && image.height > 0 && image.height <= 4096 &&
    (image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray) &&
    image.data.byteLength === image.width * image.height * 4;
}

function decode(engine: Engine, width: number, height: number, minX: number, minY: number, pathStart: Opening | null,
  receipt: number, claim?: Claim) {
  // Memory may grow during an invocation. Reacquire the buffer every time.
  const offset = engine.output_ptr(), bytes = engine.output_len(), memory = engine.memory.buffer;
  if (offset % 4 || bytes % 4 || bytes < 32 || offset + bytes > memory.byteLength) return;
  const words = new Uint32Array(memory, offset, bytes / 4);
  const [xmax, ymax, tileSize, numHTiles, numVTiles, pathLength, rooms, retries] = words;
  if (!tileSize || !numHTiles || !numVTiles || retries > 99 ||
      xmax !== Math.floor(Math.min(1024, width) / tileSize) + 6 ||
      ymax !== Math.floor(Math.min(1028, height) / tileSize) + 6) return;
  const length = width * height * 3;
  const count = xmax * ymax;
  if (8 + count + pathLength + rooms * 5 + (receipt ? 1 : Math.ceil(length / 4)) !== words.length) return;
  // Make the two returned arrays independent and transferable. The next
  // region reuses the same Wasm work area immediately.
  const tileIndices = new Int32Array(memory, offset + 32, count).slice();
  let at = 8 + count;
  const path = new Array<{ x: number; y: number }>(pathLength);
  for (let i = 0; i < pathLength; ++i) {
    const xy = words[at++];
    path[i] = { x: xy & 65535, y: xy >>> 16 };
  }
  const pixelSceneRooms = [];
  for (let i = 0; i < rooms; ++i) {
    pixelSceneRooms.push({
      color: words[at++], startX: words[at++], startY: words[at++],
      endX: words[at++], endY: words[at++],
    });
  }
  const address = receipt ? words[at] : offset + at * 4;
  if (!address || address + length > memory.byteLength ||
      (receipt && address < offset + bytes && address + length > offset)) return;
  // All work on the borrowed RGB view is synchronous. Calls that can
  // grow memory, including the scan, happen only after the copy below.
  const view = new Uint8Array(memory, address, length);
  let prepared: { receipt: number; contacts?: Uint8Array } | undefined;
  if (receipt && claim) {
    const contacts = claim.contacts
      ? minePathContacts({ buffer: view, width, height, pathStart, pixelSceneRooms }) : undefined;
    maskUnclaimedChunks(view, width, claim.bounds, claim.chunks);
    prepared = { receipt, contacts };
  }
  const buffer = view.slice();
  return {
    region: { buffer, width, height, tileIndices, xmax, ymax, tileSize, numHTiles, numVTiles,
      minX, minY, mapH: height - 4, pixelSceneRooms, pathStart },
    path, retries, ...(prepared && { prepared }),
  };
}

/** The same worker owns the immutable templates and its Wasm instance.
 * Never coerce noncanonical inputs into a different seed or tile layout.
 * Returning undefined leaves the original JavaScript generator in control. */
export function tryWangRegion(image: Image, width: number, height: number,
  minX: number, minY: number, seed: number, ng: number, extraRerolls: number,
  checkPath: boolean, pathStart: Opening | null, mine: boolean, nightmare: boolean,
  overlay?: Image, blocked?: readonly number[], finish?: { colors?: Record<string, number[]>; claim?: Claim }) {
  const engine = worldKernel() as Engine | undefined;
  if (!engine?.wang_region || !littleEndian ||
      !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(ng) || ng < 0 || ng > 0xffffffff ||
      !Number.isInteger(width) || width < 1 || width > 3584 ||
      !Number.isInteger(height) || height < 5 || height > 2462 ||
      !Number.isInteger(extraRerolls) || extraRerolls < 0 || extraRerolls > 65535 ||
      (pathStart && (!Number.isInteger(pathStart.x) || pathStart.x < 0 || pathStart.x > 65535 ||
        !Number.isInteger(pathStart.len) || pathStart.len < 0 || pathStart.len > 65535))) return;

  let state = instances.get(engine);
  if (!state) { state = { templates: new WeakMap() }; instances.set(engine, state); }
  if (state.failed) return;
  try {
    let handle = state.templates.get(image);
    if (handle === undefined) {
      if (!validImage(image) || !upload(engine, image.data)) return;
      handle = engine.wang_template(image.width, image.height);
      state.templates.set(image, handle);
    }
    if (!handle) return;
    if (mine && !nightmare) {
      if (!overlay) return;
      if (state.overlay !== overlay) {
        if (!validImage(overlay) || !upload(engine, overlay.data) ||
            !engine.wang_mines_overlay(overlay.width, overlay.height)) return;
        state.overlay = overlay;
      }
    }
    if (blocked && state.blocked !== blocked) {
      if (!upload(engine, Uint32Array.from(blocked)) || !engine.wang_room_colors()) return;
      state.blocked = blocked;
    }
    if (finish?.colors) {
      const rules: number[] = [];
      for (const [marker, options] of Object.entries(finish.colors)) {
        if (!Number.isInteger(+marker) || +marker < 0 || +marker > 0xffffff ||
            !options?.length || options.length + rules.length + 2 > 1024 ||
            !options.every(v => Number.isInteger(v) && v >= 0 && v <= 0xffffff)) return;
        rules.push(+marker, options.length, ...options);
      }
      if (!rules.length || !upload(engine, Uint32Array.from(rules))) return;
    }
    const flags = (checkPath ? 1 : 0) | (blocked ? 2 : 0) | (mine ? 4 : 0) | (nightmare ? 8 : 0) |
      (finish ? 16 : 0) | (finish?.colors ? 32 : 0);
    const view = finish?.claim ? engine.wang_region_view : undefined;
    const status = (view ?? engine.wang_region)(handle, width, height, seed, ng, extraRerolls, flags,
      pathStart?.x ?? -1, pathStart?.len ?? 0);
    if (!status) return;
    const result = decode(engine, width, height, minX, minY, pathStart, view ? status >>> 0 : 0, finish?.claim);
    if (!result) throw new Error('Unrecognized Wang result');
    if (!state.used) {
      state.used = true;
      performance.mark?.('noitamap.worldgen.wang');
    }
    return result;
  } catch (error) {
    state.failed = true;
    console.warn('[Telescope] Wang module unavailable, continuing in JavaScript', error);
  }
}
