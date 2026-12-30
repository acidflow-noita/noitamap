import sheet from 'virtual:noitamap-cavern-edges';
import { loadOnce } from '../telescope/load-once';
import type { SceneTileItem } from '../telescope/pixel-scene-tile-source';

/** No new viewer layer. These strips belong behind generated walls, so a
 * platform or a snowy overhang crossing the boundary always stays visible. */
export const cavernEdges = loadOnce(async () => {
  const image = new Image();
  image.src = sheet.url;
  await image.decode();
  const { width: w, height: h } = sheet;
  return Promise.all(sheet.rows.map(async ({ x, y, pw, scene }, i) => {
    const item: SceneTileItem = { osdX: x, osdY: y, w, h, sceneKey: 'hiisi-edge/' + i };
    const bitmap = await createImageBitmap(image, 0, i * h, w, h);
    return { item, bitmap, pw, scene };
  }));
});
