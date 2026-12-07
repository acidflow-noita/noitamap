import Flatbush from 'flatbush';

/** World-space rectangles in marker order. Clicks and tile queries use the
 * same padded local coordinates as the OpenSeadragon layer. */
export function indexMarkerBounds(bounds: Float64Array) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < bounds.length; i += 4) {
    if (bounds[i] < minX) minX = bounds[i];
    if (bounds[i + 1] < minY) minY = bounds[i + 1];
    if (bounds[i + 2] > maxX) maxX = bounds[i + 2];
    if (bounds[i + 3] > maxY) maxY = bounds[i + 3];
  }
  const originX = bounds.length ? minX - 50 : 0, originY = bounds.length ? minY - 50 : 0;
  const index = new Flatbush(bounds.length / 4 || 1);
  for (let i = 0; i < bounds.length; i += 4) {
    index.add(bounds[i] - originX, bounds[i + 1] - originY, bounds[i + 2] - originX, bounds[i + 3] - originY);
  }
  if (!bounds.length) index.add(0, 0, 0, 0);
  index.finish();
  return { data: index.data as ArrayBuffer, originX, originY,
    bboxWidth: bounds.length ? maxX + 50 - originX : 1, bboxHeight: bounds.length ? maxY + 50 - originY : 1 };
}
