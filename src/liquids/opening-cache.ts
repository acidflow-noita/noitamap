import { MapImageCache } from '../telescope/map-image-cache';
import type { MaskBounds } from './mask-index';
import { PREVIEW_ROWS } from './simulation/pages';

export type SavedWindow = {
  pages: Uint16Array<ArrayBuffer>; edits: number; wetBits: Uint8Array<ArrayBuffer> | null; bytes: number;
};
type RecordMeta = { edits: number; words: number; blocks: number; digest: Uint8Array };
type Opening = SavedWindow & { runs: Uint16Array<ArrayBuffer> };

// One record covers the opening window, its uncut wet mask and the terrain
// blocks needed by the next pan. Marker exclusions are always applied live.
const cache = new MapImageCache<RecordMeta>('noitamap-opening-materials', 4 * 1024 * 1024);
const checksum = async (data: ArrayBuffer) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

async function restore(key: string, area: number): Promise<Opening | undefined> {
  const item = await cache.get(key);
  if (!item || item.key !== key || !(item.blob instanceof Blob)) return;
  const { words, edits, blocks, digest } = item.meta;
  const bytes = item.blob.size, wet = bytes - (words + blocks) * 2;
  if (!Number.isInteger(edits) || edits <= 0 || edits > area ||
      !Number.isInteger(blocks) || blocks <= 0 || blocks > 524288 ||
      !Number.isInteger(words) || words % 2048 || words < 7 * 2048 || words > (PREVIEW_ROWS - 2) * 2048 ||
      (wet !== 0 && wet !== area / 8) || !(digest instanceof Uint8Array) || digest.length !== 32) return;
  const buffer = await item.blob.arrayBuffer();
  if (!(await checksum(buffer)).every((v, i) => v === digest[i])) return;
  const pages = new Uint16Array(buffer, 0, words);
  // Regular views have only single-plane, sequentially allocated pages.
  // Reject bad indices before anything reaches the integer shader sampler.
  let used = 0;
  for (let i = 0; i < 6 * 2048; i++) {
    if (pages[i] && (i >= area / 256 || pages[i] !== ++used)) return;
  }
  if (!used || words !== (6 + Math.ceil(used / 8)) * 2048) return;
  const runs = new Uint16Array(buffer, words * 2, blocks);
  return { pages, edits, runs, wetBits: wet ? new Uint8Array(buffer, (words + blocks) * 2) : null, bytes };
}

async function save(key: string, { pages, edits, wetBits, runs }: Opening) {
  const blob = new Blob(wetBits ? [pages, runs, wetBits] : [pages, runs]);
  const digest = await checksum(await blob.arrayBuffer());
  await cache.put(key, blob, { edits, words: pages.length, blocks: runs.length, digest });
}

// Start the read in parallel with GPU setup. A slow or unavailable database
// must never delay a fresh solve. The same world can change cameras meanwhile.
export type OpeningIdentity = () => { key: string; restore: boolean } | undefined;
export function primeMaterials(identity: OpeningIdentity, bounds: MaskBounds, centerOnly = false) {
  try {
    if (typeof document === 'undefined' || !globalThis.indexedDB || !globalThis.crypto?.subtle) return;
  } catch { return; } // Browsers can deny access to the storage getter.
  const build = document.querySelector<HTMLMetaElement>('meta[name="noitamap-build"]')?.content;
  const world = identity();
  if (!build || !world) return;
  const { x, y, width, height } = bounds;
  const key = JSON.stringify([build, world.key, x, y, width, height, centerOnly]);
  let ready: Opening | undefined;
  // A newly generated world gets a fresh identity. It cannot have a hit.
  if (world.restore) void restore(key, width * height).then(value => { ready = value; }).catch(() => {});
  return (view: MaskBounds, centered = false) => {
    if (centered !== centerOnly || view.x !== x || view.y !== y || view.width !== width || view.height !== height || identity()?.key !== world.key) return;
    return { ready, save: (frame: Opening) => { void save(key, frame).catch(() => {}); } };
  };
}
export type OpeningMaterials = NonNullable<ReturnType<typeof primeMaterials>>;
