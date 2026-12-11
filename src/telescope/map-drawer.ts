import { SpriteRenderer } from './sprite-batch';

type MarkerLayer = {
  source: { __drawViewport(ctx: CanvasRenderingContext2D, layer: MarkerLayer, viewport: unknown): void; destroy(): void };
  opacity: number;
  imageToViewportCoordinates(x: number, y: number): unknown;
  reset(): void;
  dispose(): void;
};

/** CanvasDrawer implements DrawerBase's tile conversion and draw lifecycle.
 * Only raster items belong in its world. Markers have a world-space transform
 * but no tile lifecycle, coverage, zoom levels, or effect on world bounds. */
export function mapDrawer(osd: any) {
  return class MapDrawer extends osd.CanvasDrawer {
    readonly drawRaster = osd.CanvasDrawer.prototype.draw;
    terrainDraw?: (items: unknown[]) => void;
    private markers?: MarkerLayer;
    private sprites?: SpriteRenderer;

    getSpriteRenderer() {
      return this.sprites ??= new SpriteRenderer(() => this.viewer.forceRedraw());
    }

    setMarkers(source: MarkerLayer['source'], x: number, y: number, signal: AbortSignal) {
      this.markers?.dispose();
      const redraw = () => this.viewer.forceRedraw();
      const layer: MarkerLayer = {
        source, opacity: 1,
        imageToViewportCoordinates: (u, v) => new osd.Point(x + u, y + v),
        reset: redraw,
        dispose: () => {
          if (this.markers !== layer) return;
          this.markers = undefined;
          signal.removeEventListener('abort', layer.dispose);
          source.destroy();
          redraw();
        },
      };
      this.markers = layer;
      if (signal.aborted) layer.dispose();
      else {
        signal.addEventListener('abort', layer.dispose, { once: true });
        redraw();
      }
      return layer;
    }

    draw(items: unknown[]) {
      if (this.terrainDraw) this.terrainDraw(items);
      else super.draw(items);
      const layer = this.markers;
      if (layer) layer.source.__drawViewport(this.context, layer, this.viewport);
    }

    destroy() {
      this.markers?.dispose();
      this.sprites?.destroy();
      super.destroy();
    }
  };
}
