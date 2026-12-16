import type { AtlasEntry, MarkerItem } from './marker-projection';

export type DrawSprite = (sx: number, sy: number, w: number, h: number, x: number, y: number, dw: number, dh: number, rotated: boolean) => void;

/** Keep precisely the same hotspot and scaling math on the projection
 * thread, the tile renderer, and the native viewport path. */
export function drawMarkerLayers(atlas: Record<string, AtlasEntry>, sprite: MarkerItem['spriteKey'],
  replaced: boolean, isTaikasauva: boolean, w: number, h: number, osdX: number, osdY: number,
  originX: number, originY: number, bx: number, by: number, drawScale: number, minPixels: number, emit: DrawSprite) {
  const drawKeys = Array.isArray(sprite) ? sprite : [sprite];
  let isMain = true;
  let rootW = 0;
  let rootH = 0;
  let rootOX = 0;
  let rootOY = 0;

  for (const k of drawKeys) {
    const atlasEntry = atlas[k];
    if (!atlasEntry) continue;

    const srcW = atlasEntry.w;
    const srcH = atlasEntry.h;

    if (isMain) {
      isMain = false;
      // When spoiler-free swaps the sprite, use the replacement sprite's
      // own pixel dimensions (item.w/h are pixel dims from the original atlas entry).
      rootW = replaced ? srcW : w;
      rootH = replaced ? srcH : h;
      rootOX = atlasEntry.ox ?? rootW / 2;
      rootOY = atlasEntry.oy ?? rootH / 2;
    }

    const l_ox = atlasEntry.ox ?? srcW / 2;
    const l_oy = atlasEntry.oy ?? srcH / 2;
    const itemLocalX = osdX - originX + (l_ox - rootOX);
    const itemLocalY = osdY - originY + (l_oy - rootOY);

    const drawX = (itemLocalX - bx - l_ox) * drawScale;
    const drawY = (itemLocalY - by - l_oy) * drawScale;
    const drawW = srcW * drawScale;
    const drawH = srcH * drawScale;

    // Tiled overviews retain their historical cutoff; viewport art uses exact dimensions.
    if (drawW < minPixels || drawH < minPixels) continue;

    emit(atlasEntry.x, atlasEntry.y, srcW, srcH, drawX, drawY, drawW, drawH, isTaikasauva);
  }
}
