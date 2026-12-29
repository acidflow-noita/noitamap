import type { LiveLiquidInput } from '../live-source';
import type { StaticTerrainMask } from '../../telescope/static-terrain-mask';
import { sceneMaterialAt } from '../../telescope/scene-material-grid';
import movement from '../../telescope/material-movement.json';

// Only the roof is shared with the generated biome above. A protected bit
// alone can be a portal, water or forced air. Require both a unique room
// placement and the material from its actual (possibly substituted) grid.
export function templeRoofs(input: LiveLiquidInput) {
  const roofs = input.captured?.filter(s => /^temple\/altar_top(?:_\w+)?$/.test(s.key)) ?? [];
  const rows = new Map<string, Promise<Uint8Array | undefined>>();
  return (mask: StaticTerrainMask) => {
    const matches = roofs.filter(s => s.x === mask.x && s.y === mask.y &&
      s.width === mask.width && s.height === mask.height);
    if (matches.length !== 1) return;
    const scene = matches[0];
    const key = scene.key + '|' + (scene.variantKey ?? '');
    let pending = rows.get(key);
    if (!pending) {
      pending = input.loadScene(scene.key).then(source => {
        const data = source?.imgElement;
        if (!source || source.width !== scene.width || source.height !== scene.height ||
            !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
            data.length !== source.width * source.height * 4) return;
        const material = sceneMaterialAt(scene, { width: source.width, height: source.height, data });
        const solid = new Uint8Array(source.width);
        for (let x = 0; x < source.width; x++) {
          const id = material(x);
          if (id > 0 && movement[id + 1] === 2) solid[x] = 1;
        }
        return solid;
      }).catch(() => undefined);
      rows.set(key, pending);
    }
    return pending;
  };
}
