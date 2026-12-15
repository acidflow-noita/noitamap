import type { Plugin } from 'vite';
import { resolve } from 'node:path';
import type { createRuntimeAssetInputs } from './vite-data-archives.ts';
import type { RuntimeAssetIndex } from './runtime-assets.ts';
import { prepareLandmarks } from '../src/telescope/ng-plus-landmark-data.ts';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';

const id = 'virtual:noitamap-ng-landmarks';

/** Only the two placement masks are invariant. Biome materials, weather and
 * surface generation still come from the selected world in each worker. */
export async function packLandmarks(inputs: ReturnType<typeof createRuntimeAssetInputs>) {
  const { manifests, assets } = await inputs.read();
  const main: RuntimeAssetIndex = JSON.parse(assets.get(manifests.main.file)!.toString());
  const masks = await prepareLandmarks(async name => {
    const path = 'data/biome_impl/' + name + '.png';
    const range = main.entries[path];
    if (!range) throw Error('Missing NG+ landmark ' + path);
    const [page, offset, size] = range;
    const body = assets.get(main.pages[page].file)!.subarray(offset, offset + size);
    return decodePngToRgba(Uint8Array.from(body).buffer);
  });
  return masks.map(({ bits, densityBits, ...rect }) => ({
    ...rect, bits: Buffer.from(bits).toString('base64'),
    densityBits: densityBits && Buffer.from(densityBits).toString('base64'),
  }));
}

export function landmarkPlugin(root: string, inputs: ReturnType<typeof createRuntimeAssetInputs>): Plugin {
  let production = false;
  return {
    name: 'ng-plus-landmarks',
    configResolved(config) { production = config.command === 'build'; },
    resolveId(source) { if (source === id) return '\0' + id; },
    async load(source) {
      if (source !== '\0' + id) return;
      if (!production) return 'export default null';
      this.addWatchFile(resolve(root, 'public/data.zip'));
      return 'export default ' + JSON.stringify(await packLandmarks(inputs));
    },
  };
}
