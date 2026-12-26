import type { AssetPage } from '../data-archive';

/** Ranges address the unpacked palette page. The page descriptor itself
 * always addresses the compressed file for download and integrity checks. */
export interface WangPage {
  version: 2;
  pages: [AssetPage];
  bytes: number;
  entries: Record<string, [offset: number, length: number, pixels: number]>;
}
export const maxWangPageBytes = 16 * 1024 * 1024;

// Each batch can include optional background jobs and foreground promotion.
// Retain the intermediate palette only until the last caller has finished.
let batches = 0;
let pending: Promise<ArrayBuffer> | undefined;

export async function withWangPage(load: () => Promise<void>): Promise<void> {
  batches++;
  try {
    await load();
  } finally {
    if (--batches === 0) pending = undefined;
  }
}

export function sharedWangPage(load: () => Promise<ArrayBuffer>) {
  if (pending) return pending;
  const flight = pending = load();
  const release = () => {
    if (!batches && pending === flight) pending = undefined;
  };
  void flight.then(release, release);
  return flight;
}
