import type { DynamicMapName } from './data_sources/tile_data';

export interface WorldBounds { x: number; y: number; width: number; height: number }
export interface OpeningMap extends HTMLCanvasElement {
  showBiomes(map: DynamicMapName, seed: number | undefined, ngPlus: number, light: boolean): void;
  align(bounds?: WorldBounds): void;
  finish(): void;
}

export function openingMapIn(element?: HTMLElement): OpeningMap | undefined {
  const frame = element?.querySelector<OpeningMap>('#opening-map');
  return frame?.showBiomes ? frame : undefined;
}
