import { getTileData, NG_PLUS_MAP, type DynamicMapName, type TileData } from '../data_sources/tile_data';
import { capture as regular } from './holy-mountain-water.json';
import { capture as ngPlus } from './holy-mountain-water-ng-plus.json';
import { capture as nightmare } from './holy-mountain-water-nightmare.json';

const captures = {
  'dynamic-main-branch': regular,
  [NG_PLUS_MAP]: ngPlus,
  'nightmare-dynamic-main-branch': nightmare,
};

// The three DZI crops overlap by a chunk. Their origins differ from the
// in-game world origins used to place rooms within those images.
const crops = [
  { world: 'left', x: -53760, width: 36352 },
  { world: 'middle', x: -17920, width: 36352 },
  { world: 'right', x: 17920, width: 35840 },
] as const;

export function capturedWaterMap(result: { worldSize: number; isNGP: boolean; gameMode?: string },
  sources?: readonly TileData[]): DynamicMapName | null {
  const map = result.gameMode === 'nightmare' ? 'nightmare-dynamic-main-branch'
    : result.isNGP ? NG_PLUS_MAP : 'dynamic-main-branch';
  const capture = captures[map];
  if (result.worldSize * 512 !== capture.worldWidth) return null;
  const entries = sources ?? getTileData(map);
  if (entries.length !== crops.length) return null;
  try {
    for (const { world, x, width } of crops) {
      const name = `${capture.mapKey}-${world}`;
      const expected = `https://${name}.acidflow.stream/maps/${name}/${name}-${capture.sourceDate}-${capture.filenameSeed}.dzi`;
      const entry = entries.find(({ url }) => {
        const u = new URL(url);
        return u.origin + u.pathname === expected;
      });
      if (!entry) return null;
      const { Size, TopLeft, TileSize, Overlap, Format } = JSON.parse(entry.dziContent).Image;
      if (+Size.Width !== width || +Size.Height !== 73728 || +TopLeft.X !== x || +TopLeft.Y !== -31744 ||
        +TileSize !== 512 || +Overlap !== 2 || Format !== 'webp') return null;
    }
  } catch { return null; }
  return map;
}
