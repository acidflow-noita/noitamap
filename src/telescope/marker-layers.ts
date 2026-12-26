import type { AtlasEntry, MarkerItem } from './marker-projection';

export type DrawSprite = (sx: number, sy: number, w: number, h: number, x: number, y: number, dw: number, dh: number, rotated: boolean) => void;

export function markerLayerCapacity(key: MarkerItem['spriteKey']) {
  if (!Array.isArray(key)) return 1;
  if (key.mount) return key.mount.length / 6 + 1;
  return key.visibleRects ? key.visibleRects.length / 5 : Math.max(1, key.length);
}

/** Keep precisely the same hotspot and scaling math on the projection
 * thread, the tile renderer, and the native viewport path. */
export function drawMarkerLayers(atlas: Record<string, AtlasEntry>, sprite: MarkerItem['spriteKey'],
  replaced: boolean, isTaikasauva: boolean, w: number, h: number, osdX: number, osdY: number,
  originX: number, originY: number, bx: number, by: number, drawScale: number, minPixels: number, emit: DrawSprite) {
  // The overwhelmingly common single-layer marker needs no wrapper array.
  const drawKeys = Array.isArray(sprite) ? sprite : undefined;
  if (!replaced && drawKeys?.mount) {
    if (w * drawScale < minPixels || h * drawScale < minPixels) return;
    const face = atlas[drawKeys[0]], rects = drawKeys.mount;
    const left = osdX - originX - bx - face.ox!, top = osdY - originY - by - face.oy!;
    for (let i = 0; i < rects.length; i += 6) {
      const width = rects[i + 4], height = rects[i + 5];
      emit(rects[i], rects[i + 1], width, height, (left + rects[i + 2]) * drawScale,
        (top + rects[i + 3]) * drawScale, width * drawScale, height * drawScale, false);
    }
    emit(face.x, face.y, w, h, left * drawScale, top * drawScale, w * drawScale, h * drawScale, false);
    return;
  }
  // The canonical key supplies the broad bounds, spoiler replacement and
  // card. Each saved limb has its own hotspot relative to the same body.
  if (drawKeys && drawKeys.length > 1 && atlas[drawKeys[0]]?.lukki) {
    if (w * drawScale < minPixels || h * drawScale < minPixels) return;
    const cuts = drawKeys.visibleRects;
    const shifts = drawKeys.legOffsets;
    if (cuts) {
      for (let i = 0; i < cuts.length; i += 5) {
        const a = atlas[drawKeys[cuts[i]]];
        const x = cuts[i + 1], y = cuts[i + 2], width = cuts[i + 3], height = cuts[i + 4];
        const j = (cuts[i] - 1) * 2;
        emit(a.x + x, a.y + y, width, height, (osdX - originX - bx - a.ox! + x + (shifts?.[j] ?? 0)) * drawScale,
          (osdY - originY - by - a.oy! + y + (shifts?.[j + 1] ?? 0)) * drawScale, width * drawScale, height * drawScale, false);
      }
      return;
    }
    for (let i = 1; i < drawKeys.length; i++) {
      const a = atlas[drawKeys[i]];
      emit(a.x, a.y, a.w, a.h, (osdX - originX - bx - a.ox! + (shifts?.[2 * i - 2] ?? 0)) * drawScale,
        (osdY - originY - by - a.oy! + (shifts?.[2 * i - 1] ?? 0)) * drawScale, a.w * drawScale, a.h * drawScale, false);
    }
    return;
  }
  let isMain = true;
  let rootW = 0;
  let rootH = 0;
  let rootOX = 0;
  let rootOY = 0;

  const count = drawKeys?.length ?? 1;
  for (let i = 0; i < count; i++) {
    const k = typeof sprite === 'string' ? sprite : sprite[i];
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
