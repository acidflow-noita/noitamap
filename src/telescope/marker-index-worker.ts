import { readMarkerTransfer, type MarkerTransfer } from './marker-transfer';
import { MarkerRecords, type PackedMarkers } from './marker-records';
import { preparedWorldPart } from './prepared-world-cache';
import type { POI } from './telescope-adapter';
import { fixedMarkers, prepareMarkerBounds, projectMarkerGroup, type AtlasEntry, type MarkerItem } from './marker-projection';
import type { PortalPlacement } from '../portals/placements';

type Settings = { type: 'start'; atlas: Record<string, AtlasEntry>; seed: number; worldCenter: number; worldSize: number;
  worldCacheKey?: string; part?: string; groups: PackedMarkers['groups']; skipCreatures: boolean };
type Request = Settings | { type: 'group'; pw: number; group: number; offset: number; batch: MarkerTransfer } | { type: 'finish'; portals: PortalPlacement[] };
let settings: Settings;
const items: MarkerItem[] = [];
const records = new MarkerRecords();

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'start') {
      settings = data;
    } else if (data.type === 'group') {
      const origins = new WeakMap<POI, POI>();
      const batch = readMarkerTransfer(data.batch, settings.groups[data.group][0], data.offset);
      const group = await projectMarkerGroup(batch, data.pw, settings.worldCenter, settings.atlas, settings.skipCreatures, undefined, origins);
      records.append(group, data.group, data.offset, batch, origins);
      for (const item of group) items.push(item);
    } else {
      const fixed = fixedMarkers(settings, data.portals, items);
      items.push(...fixed);
      records.append(fixed, -1, 0, []);
      const bounds = await prepareMarkerBounds(items, settings.atlas, settings.part ? undefined : settings.worldCacheKey);
      const packed = await preparedWorldPart(settings.part ? settings.worldCacheKey : undefined, settings.part ?? '', async () =>
        records.finish(settings.groups, bounds));
      self.postMessage({ packed }, { transfer: [packed.bounds.data, packed.coordinates.buffer, packed.references.buffer] });
    }
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
