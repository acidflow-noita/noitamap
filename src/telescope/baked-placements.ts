// Placement rules can change without a new terrain format. Enemy and perk
// sprites are painted into the tiles, so replacing just the POIs is unsafe.
export const BAKED_PLACEMENT_VERSION = 1;

// These pre-versioned renders use the old enemy scan. The Nightmare one
// also deals Regular perks, and the NG+ run has no altar slots. Match the
// render, never a seed or a Daily slot that can receive a corrected bake.
const obsolete = new Set([
  'patch-d2fd043c83a2d42d3df3c3520fa09697',
  'regular-674809122-full-pixel-v21-instant-gold-cavern-0249e25379e68edc-cpu',
  'ng-plus-674809122-full-pixel-v21-instant-gold-cavern-caaee97d970ce8a6-cpu',
]);

export function incompatiblePlacements(file: { renderId?: string; placementVersion?: number }) {
  return (file.placementVersion !== undefined && file.placementVersion !== BAKED_PLACEMENT_VERSION) ||
    (file.renderId !== undefined && obsolete.has(file.renderId));
}

/** Old report caches contain a list of serialized world publication tuples.
 * A live world has no publication, including a freshly generated replacement. */
export function obsoleteBakedSnapshot(publication?: string) {
  if (!publication) return false;
  for (const renderId of obsolete) if (publication.includes(renderId)) return true;
  return false;
}

/** Snapshots saved before trap mounts store render IDs only in the
 * serialized world tuples. A seed alone cannot identify the artwork. */
export function snapshotRenderIds(publication?: string): string[] | undefined {
  const worlds = snapshotWorldRenderIds(publication);
  if (worlds) return [...new Set(Object.values(worlds))];
}

/** A publisher can replace one slice before the next. Keep each cached
 * world's marker positions tied to the tiles from that same publication. */
export function snapshotWorldRenderIds(publication?: string): Record<number, string> | undefined {
  if (!publication) return;
  try {
    const regions = JSON.parse(publication);
    if (!Array.isArray(regions)) return;
    const ids: Record<number, string> = {};
    for (const region of regions) {
      const tuple = JSON.parse(region);
      if (!Array.isArray(tuple) || typeof tuple[5] !== 'string' || !tuple[5]) continue;
      const world = tuple[3];
      const pw = world === 'left' ? -1 : world === 'middle' ? 0 : world === 'right' ? 1 : world;
      if (Number.isSafeInteger(pw)) ids[pw] = tuple[5];
    }
    if (Object.keys(ids).length) return ids;
  } catch { /* Unrecognized snapshot. */ }
}
