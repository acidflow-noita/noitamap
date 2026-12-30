import { readMarkerTransfer, type MarkerTransfer } from './marker-transfer';
import { MarkerRecords, type PackedMarkers } from './marker-records';
import { MarkerStream } from './marker-member';
import { PAGE_ITEMS } from './generation-page';
import type { WorldPacket } from './world-inventory';
import { sendOverview, type OverviewHint } from './marker-overview';
import { saveWorldParts } from './prepared-world-cache';
import type { POI } from './telescope-adapter';
import { fixedMarkers, prepareMarkerBounds, projectMarkerGroup, type AtlasEntry, type MarkerItem } from './marker-projection';
import type { PortalPlacement } from '../portals/placements';
import { placeLukki } from './lukki-poses';
import type { TrapInput } from './trap-input';
import { prepareSpellFloor, type SpellInput } from './spell-input';
import type { LukkiInput } from './lukki-input';
import { receiveWorldKernel, prepareWorldKernel, worldKernel } from './world-kernel';

type Settings = { type: 'start'; streaming?: boolean; overview?: OverviewHint; atlas: Record<string, AtlasEntry>; seed: number; worldCenter: number; worldSize: number;
  worldCacheKey?: string; part?: string; persistent?: boolean; groups: PackedMarkers['groups']; skipCreatures: boolean;
  lukki?: LukkiInput; traps?: TrapInput; spells?: SpellInput };
type Inputs = { type: 'inputs'; inputs: MessagePort[]; worlds: number[]; seed: number; center: number; skip: boolean; atlas?: Settings['atlas'] };
type Terrain = { type: 'terrain'; seed: number; grid: NonNullable<TrapInput['grid']> };
type Request = { type: 'modules' } | Terrain | Inputs | (Omit<Settings, 'atlas'> & { atlas?: Settings['atlas']; useTerrain?: boolean }) | { type: 'group'; pw: number; group: number; offset: number; batch: MarkerTransfer } | { type: 'finish'; portals: PortalPlacement[]; scenes?: LukkiInput['scenes']; trapScenes?: LukkiInput['scenes']; spellScenes?: LukkiInput['scenes'] };
let settings: Settings;
const items: MarkerItem[] = [];
let records = new MarkerRecords();
let stream: MarkerStream | undefined;
let failed = false;
type PreparedTraps = ReturnType<typeof import('./trap-mounts').prepareTrapMounts>;
let preparedTraps: Promise<PreparedTraps | undefined> | undefined;
let spellFloor: ReturnType<typeof prepareSpellFloor> | undefined;
let incoming: { request: Inputs; atlas: Settings['atlas']; work: ReturnType<typeof readScans>;
  terrain?: { grid: Terrain['grid']; ready: Promise<PreparedTraps | undefined> } } | undefined;


function prepareMounts(grid: NonNullable<TrapInput['grid']>, scans: NonNullable<typeof incoming>) {
  return Promise.all([scans.work, import('./trap-mounts')]).then(([{ projection }, api]) => {
    if (projection.trapRows.length && worldKernel()?.trap_mounts)
      return api.prepareTrapMounts(grid, scans.atlas, projection.positionView(), projection.trapRows);
  }).catch(() => undefined);
}

async function readScans(source: Inputs, atlas: Settings['atlas']) {
  const groups: PackedMarkers['groups'] = [];
  let ordered = Promise.resolve<MarkerStream | undefined>(undefined);
  for (const [i, port] of source.inputs.entries()) {
    const received = new Promise<Pick<WorldPacket, 'pw' | 'count' | 'pages'>>((resolve, reject) => {
      port.onmessageerror = () => reject(new Error('Unreadable marker input'));
      port.onmessage = ({ data }) => {
        try { port.postMessage(true); } catch { /* Sender may already have retired. */ }
        if (data?.seed !== source.seed || data.pw !== source.worlds[i] || !Number.isSafeInteger(data.count) ||
            data.count < 0 || !Array.isArray(data.pages) || data.pages.length !== Math.ceil(data.count / PAGE_ITEMS))
          return reject(new Error('Mismatched marker input'));
        resolve(data);
      };
    }).finally(() => port.close());

    // Listen on every port immediately. Project each contiguous prefix as
    // soon as possible, always in scan order, even if a side finishes first.
    // Observe out-of-order failures immediately through the same chain.
    ordered = Promise.all([ordered, received]).then(async ([prior, { pw, count, pages }]) => {
      // Only the allocation hint uses the first count. Buffers grow on
      // demand and joinScans validates every actual length before delivery.
      const projection = prior ?? new MarkerStream(atlas,
        source.worlds.map(world => [world + ',0', count]), source.skip);
      const key = pw + ',0';
      groups.push([key, count]);
      for (const [pageNumber, page] of pages.entries()) {
        const offset = pageNumber * PAGE_ITEMS, length = Math.min(PAGE_ITEMS, count - offset);
        if (Array.isArray(page) && page.length !== length) throw Error('Incomplete marker page');
        const batch: MarkerTransfer = Array.isArray(page) ? page as POI[] : { page, length };
        await projection.project(batch, key, pw, source.center, i, offset);
      }
      return projection;
    });
  }
  const projection = await ordered;
  if (!projection || groups.length !== source.worlds.length) throw Error('Incomplete marker scans');
  return { groups, projection };
}

async function joinScans(input: NonNullable<typeof incoming>, settings: Settings) {
  const { request, work } = input;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Do not time out the generation. The page has now received and
    // validated all its own packets, so a missing duplicate can fall back.
    const { groups, projection } = await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Missing marker scan')), 500);
    })]);
    if (request.seed !== settings.seed || request.center !== settings.worldCenter ||
        request.skip !== settings.skipCreatures || groups.length !== settings.groups.length ||
        groups.some(([k, n], i) => k !== settings.groups[i][0] || n !== settings.groups[i][1]))
      throw Error('Marker scans do not match the published inventory');
    return projection;
  } finally { clearTimeout(timer); }
}

// A lazy module can load this entry again in WebKit. The first handler
// owns the group inventory already received from the page.
self.onmessage ??= async ({ data }: MessageEvent<Request>) => {
  if (receiveWorldKernel(data)) return;
  // A failed lease is always terminated. Ignore any queued finish while
  // its error travels back, so a partial table can never reach IndexedDB.
  if (failed) return;
  try {
    if (data.type === 'modules') {
      void Promise.allSettled([prepareWorldKernel(), import('./spell-terrain'), import('./trap-mounts')]);
      return;
    }
    if (data.type === 'inputs') {
      if (!data.skip) {
        void prepareWorldKernel();
        void import('./trap-mounts').catch(() => {});
      }
      const atlas = data.atlas ?? settings?.atlas;
      if (!atlas) throw new Error('Missing marker atlas');
      const work = readScans(data, atlas);
      void work.catch(() => {}); // Joined after the page validates its inventory.
      incoming = { request: data, work, atlas };
    } else if (data.type === 'terrain') {
      if (!incoming || incoming.request.skip || data.seed !== incoming.request.seed || incoming.terrain)
        throw Error('Unexpected marker layout');
      incoming.terrain = { grid: data.grid, ready: prepareMounts(data.grid, incoming) };
    } else if (data.type === 'start') {
      const atlas = data.atlas ?? incoming?.atlas ?? settings?.atlas;
      if (!atlas) throw new Error('Missing marker atlas');
      settings = { ...data, atlas };
      preparedTraps = undefined;
      if (data.useTerrain) {
        if (!incoming?.terrain || settings.skipCreatures || settings.traps || data.seed !== incoming.request.seed ||
            incoming.terrain.grid.worldSize !== data.worldSize)
          throw Error('Mismatched marker layout');
        settings.traps = { grid: incoming.terrain.grid };
        preparedTraps = incoming.terrain.ready;
      }
      spellFloor = settings.spells && prepareSpellFloor(settings.spells);
      void spellFloor?.catch(() => {}); // Joined at finish after scene masks arrive.
      if (settings.lukki?.layers.length || settings.traps) void prepareWorldKernel();
      if (settings.traps && !preparedTraps) {
        if (incoming && settings.traps.grid) preparedTraps = prepareMounts(settings.traps.grid, incoming);
        else if (settings.traps.archives) void import('./trap-mounts').then(m => m.loadTrapArchive()).catch(() => {});
        else void import('./trap-mounts').catch(() => {});
      }
      // The ordinary page feed can write the same ordered table directly.
      // Keep the standalone cached-bounds path when it has a separate key.
      if (!incoming && (data.streaming || data.part || !data.worldCacheKey)) {
        stream = new MarkerStream(atlas, data.groups, data.skipCreatures);
        records = stream.records;
      }
    } else if (data.type === 'group') {
      if (stream) {
        await stream.project(data.batch, settings.groups[data.group][0], data.pw, settings.worldCenter, data.group, data.offset);
        return;
      }
      const origins = new WeakMap<POI, POI>();
      const batch = readMarkerTransfer(data.batch, settings.groups[data.group][0], data.offset);
      const group = await projectMarkerGroup(batch, data.pw, settings.worldCenter, settings.atlas, settings.skipCreatures, undefined, origins);
      records.append(group, data.group, data.offset, batch, origins);
      for (const item of group) items.push(item);
    } else {
      if (incoming) {
        stream = await joinScans(incoming, settings);
        incoming = undefined;
        records = stream.records;
      }
      const fixed = fixedMarkers(settings, data.portals, items, stream?.known);
      if (!stream) items.push(...fixed);
      records.append(fixed, -1, 0, []);
      if (spellFloor) {
        const prepare = await spellFloor;
        const start = performance.now();
        const count = records.settleCards(prepare(data.spellScenes));
        if (count) performance.mark('noitamap.spellLandings', { detail: { count, ms: performance.now() - start } });
        spellFloor = undefined;
        settings.spells = undefined;
      }
      const bounds = stream?.index(worldKernel()) ?? await prepareMarkerBounds(items, settings.atlas, settings.part ? undefined : settings.worldCacheKey);
      const packed = records.finish(settings.groups, bounds);
      if (settings.lukki) {
        settings.lukki.scenes = data.scenes;
        const start = performance.now();
        const count = placeLukki(settings.lukki, settings.atlas, packed, worldKernel(), stream?.lukkiRows);
        if (count) performance.mark('noitamap.lukki', { detail: { count, ms: performance.now() - start,
          source: settings.lukki.saved ? 'baked' : worldKernel() ? 'wasm' : 'js' } });
        settings.lukki = undefined;
      }
      if (settings.traps && (!stream || stream.trapRows.length)) {
        const { placeTrapMounts } = await import('./trap-mounts');
        await placeTrapMounts(settings.traps, data.trapScenes, settings.atlas, packed, stream?.trapRows,
          worldKernel(), await preparedTraps);
      }
      preparedTraps = undefined;
      settings.traps = undefined;
      const overview = settings.overview && stream && sendOverview(settings.overview, packed, settings.atlas, stream.rotated);
      settings.overview = undefined;
      stream = undefined;
      items.length = 0;
      records = new MarkerRecords();
      // The owner already checked for a saved projection (or is building
      // a brand-new world). Re-reading here races a repair after corruption.
      if (settings.worldCacheKey && settings.part) {
        // Once IDB has cloned these buffers a retained worker can finish the
        // transaction while the viewer uses the markers. Short-lived workers
        // retire immediately on return, so finish their write here.
        await saveWorldParts(settings.worldCacheKey, settings.part, new Map([['', packed]]),
          settings.persistent ? 'clone' : 'commit');
      }
      const transfer = [packed.bounds.data, packed.coordinates.buffer, packed.references.buffer];
      if (overview) transfer.push(overview.commands.buffer, overview.offsets.buffer, overview.rotated.buffer);
      self.postMessage({ packed, overview }, { transfer });
    }
  } catch (error) {
    if (stream || settings?.streaming) failed = true;
    self.postMessage({ error: String(error) });
  }
};
