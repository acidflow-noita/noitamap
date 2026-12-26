import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { correctSurfaceMaterialField, correctSurfaceResolver } from '../build_scripts/vite-terrain-shaders';
import { BIOME_ENGINE, WANG_PARAMS_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import { resolveCellFull } from '../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js';
import { ComputeMagicValueFromDoubles, SimplexNoise1234 } from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';
import { carveDensity, carveDensityType3 } from '../lib/noita-telescope-vm/js/engine_resolve/carve_noise.js';
import { selectComponentForCell } from '../lib/noita-telescope-vm/js/engine_resolve/band_select.js';
import { CoverGrid, DEFAULT_PARAMS, resolvePixel, setTopo2WorldOffX } from '../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js';
import type * as surface from '../src/worldgen/terrain/surface-material';
import type * as field from '../src/worldgen/terrain/material-field';

// Run only the checked-in test reference with the old browser patches.
// Importing raw modules would miss edge-two heights, negative physical
// boundaries and both of the cave walker corrections.
export async function referenceResolvers() {
  const file = (name: string) => resolve('lib/noita-telescope-vm/js/engine_resolve', name + '.js');
  const read = (name: string) => readFileSync(file(name), 'utf8');
  function pinned(source: string, inputs: Record<string, unknown>, exports: string) {
    const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '');
    return new Function(...Object.keys(inputs), body + '\nreturn {' + exports + '};')(...Object.values(inputs));
  }
  const fixed = await browserTelescopeSource(read('bitmap_caves'), file('bitmap_caves'));
  const grids = pinned(fixed!.code, { ComputeMagicValueFromDoubles, tryNativeModifierGrid: () => false },
    'getModifierGrid, sampleModifier, bitmapNoiseNodeOffset');
  const terrain = pinned(correctSurfaceResolver(read('topo0_resolve')), {
    ComputeMagicValueFromDoubles, SimplexNoise1234, ...grids, carveDensity, carveDensityType3, selectComponentForCell,
  }, 'K0, surfaceNoisePhase, surfaceLine, caveDepthRatio, materialNoise, densityModifier, evaluateCaveAndMaterial, resolveTopo0Pixel, topo0Config') as typeof surface;
  const materials = pinned(correctSurfaceMaterialField(read('material_field')), {
    BIOME_ENGINE, WANG_PARAMS_BY_ID, buildEngineLattice, resolveCellFull,
    CoverGrid, DEFAULT_PARAMS, resolvePixel, setTopo2WorldOffX, selectComponentForCell,
    resolveTopo0Pixel: terrain.resolveTopo0Pixel, surfaceNoisePhase: terrain.surfaceNoisePhase, topo0Config: terrain.topo0Config,
  }, 'createMaterialField, resolveMaterialRect, MATERIAL_UNRESOLVED') as typeof field;
  return { terrain, materials };
}
