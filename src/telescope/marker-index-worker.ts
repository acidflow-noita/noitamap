import { readMarkerTransfer, type MarkerTransfer } from './marker-transfer';
import { MarkerRecords, type PackedMarkers } from './marker-records';
import { MarkerStream } from './marker-member';
import { sendOverview, type OverviewHint } from './marker-overview';
import { saveWorldParts } from './prepared-world-cache';
import type { POI } from './telescope-adapter';
import { fixedMarkers, prepareMarkerBounds, projectMarkerGroup, type AtlasEntry, type MarkerItem } from './marker-projection';
import type { PortalPlacement } from '../portals/placements';

type Settings = { type: 'start'; streaming?: boolean; overview?: OverviewHint; atlas: Record<string, AtlasEntry>; seed: number; worldCenter: number; worldSize: number;
  worldCacheKey?: string; part?: string; persistent?: boolean; groups: PackedMarkers['groups']; skipCreatures: boolean };
type Request = (Omit<Settings, 'atlas'> & { atlas?: Settings['atlas'] }) | { type: 'group'; pw: number; group: number; offset: number; batch: MarkerTransfer } | { type: 'finish'; portals: PortalPlacement[] };
let settings: Settings;
const items: MarkerItem[] = [];
let records = new MarkerRecords();
let stream: MarkerStream | undefined;
let failed = false;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  // A failed lease is always terminated. Ignore any queued finish while
  // its error travels back, so a partial table can never reach IndexedDB.
  if (failed) return;
  try {
    if (data.type === 'start') {
      const atlas = data.atlas ?? settings?.atlas;
      if (!atlas) throw new Error('Missing marker atlas');
      settings = { ...data, atlas };
      if (data.streaming) {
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
      const fixed = fixedMarkers(settings, data.portals, items, stream?.known);
      if (!stream) items.push(...fixed);
      records.append(fixed, -1, 0, []);
      const bounds = stream?.index() ?? await prepareMarkerBounds(items, settings.atlas, settings.part ? undefined : settings.worldCacheKey);
      const packed = records.finish(settings.groups, bounds);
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
    if (settings?.streaming) failed = true;
    self.postMessage({ error: String(error) });
  }
};
