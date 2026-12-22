import type { GenerationResult, TileLayer } from './telescope-adapter';

type Region = { buffer: Uint8Array; width: number; minX: number; minY: number; validChunks: Set<string>; biomeName: string };
export type TrapCoverageInput = { worldSize: number; layers: Region[]; pixels?: Uint32Array; seed?: number };

// The sky and Hell reuse the middle world's Wang cells. Keep their source
// regions, including neighbours which can supply samples at a chunk seam.
const sources = new Set(['crypt', 'wizardcave', 'pyramid', 'rainforest', 'rainforest_open', 'rainforest_dark',
  'snowcave', 'sandcave', 'robobase', 'vault', 'meat']);

export function trapCoverageInput(result: Pick<GenerationResult, 'tileLayers' | 'worldSize'> & Partial<Pick<GenerationResult, 'biomeData' | 'seed'>>): TrapCoverageInput | undefined {
  const layers: Region[] = [];
  for (const layer of result.tileLayers) {
    if (!layer.buffer || !sources.has(layer.biomeName)) continue;
    const { buffer, width, minX, minY, validChunks } = layer as TileLayer & Region;
    if (validChunks) layers.push({ biomeName: layer.biomeName, buffer, width, minX, minY, validChunks });
  }
  if (layers.length) return { worldSize: result.worldSize, layers, pixels: result.biomeData?.pixels, seed: result.seed };
}
