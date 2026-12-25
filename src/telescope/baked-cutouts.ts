type Point = { x: number; y: number };
type Image = { getContentSize(): Point; setCroppingPolygons(polygons: Point[][]): void };

// Only our own axis-aligned, empty decoration areas are eligible. Rotation,
// custom clip paths, and other drawers keep OSD's original polygon operation.
const masks = new WeakMap<Image, Point[][]>();
export function bakedCutouts(item: Image & { _croppingPolygons?: Point[][] }) {
  const polygons = masks.get(item);
  return polygons === item._croppingPolygons ? polygons : undefined;
}
export function setBakedCutouts(image: Image, polygons: Point[][]) {
  image.setCroppingPolygons(polygons);
  const stored = (image as Image & { _croppingPolygons?: Point[][] })._croppingPolygons;
  if (stored) masks.set(image, stored);
}

/** OSD normally clips every tile against one polygon spanning the entire
 * world. Instead clear the little rectangles once from the transparent
 * world sketch, after painting the tiles and before blending onto the map.
 * This never clears the background, overlying cards or original tile pixels. */
export function installBakedCutouts(drawer: any) {
  if (drawer?.getType?.() !== 'canvas' || !drawer._drawTiles || !drawer.blendSketch ||
      !drawer.viewportCoordToDrawerCoord) return;
  const draw = drawer._drawTiles;
  drawer._drawTiles = function (item: any, ...args: any[]) {
    const polygons = item.source?.__bakedDzi && bakedCutouts(item);
    if (!polygons || this.viewport.getFlip() ||
        this.viewport.getRotation(true) || item.getRotation(true) || item.getFlip?.() ||
        item.getClip?.() || !item.source.hasTransparency()) return draw.call(this, item, ...args);
    const blend = this.blendSketch, own = Object.hasOwn(this, 'blendSketch');
    const project = (p: Point) => this.viewportCoordToDrawerCoord(item.imageToViewportCoordinates(p.x, p.y, true));
    this.blendSketch = function(options: any) {
      for (let i = 1; i < polygons.length; i++) {
        const first = project(polygons[i][0]), last = project(polygons[i][2]);
        this.sketchContext.clearRect(first.x, first.y, last.x - first.x, last.y - first.y);
      }
      return blend.call(this, options);
    };
    item._croppingPolygons = null;
    try { return draw.call(this, item, ...args); }
    finally {
      item._croppingPolygons = polygons;
      if (own) this.blendSketch = blend;
      else delete this.blendSketch;
    }
  };
}
