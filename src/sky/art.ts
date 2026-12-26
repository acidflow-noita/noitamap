import { createSkyGrading, type SkyGradeIndex } from './biome-grade.ts';
import type { SkyTempleName, SkyTempleRegion } from './mask';
import { createSkyPainter, prepareSkyArt, type SkyAtmosphere, type SkySprite } from './parallax.ts';
import type { StartingSky } from './start-state';

import type { SkyMode } from './modes';

type SkyArtIndex = {
  sprites: { id: number; width: number; height: number; hasColor: boolean }[];
  biomes: Record<SkyTempleName, Required<SkyAtmosphere>>;
  grading: SkyGradeIndex;
  modeGrades: Record<Exclude<SkyMode, 'regular'>, { width: number; height: number }>;
};

export async function loadSkyPainter(source: ArrayBuffer | Response, mode: SkyMode) {
  const response = source instanceof Response ? source : new Response(source);
  if (!response.body) throw new Error('Empty sky artwork');
  const buffer = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const indexLength = new DataView(buffer).getUint32(0, true);
  const index: SkyArtIndex = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, indexLength)));
  let offset = 4 + indexLength;
  function take(length: number) {
    const plane = new Uint8Array(buffer, offset, length);
    offset += length;
    return plane;
  }
  const palette = take(11 * 512 * 3);
  const sprites = new Map<number, SkySprite>();
  for (const { id, width, height, hasColor } of index.sprites) {
    const alpha = take(width * height);
    const rgba = hasColor ? take(width * height * 4) : undefined;
    sprites.set(id, { width, height, alpha, rgba });
  }
  let grading = index.grading;
  let cells = take(grading.width * grading.height);
  for (const [name, size] of Object.entries(index.modeGrades)) {
    const field = take(size.width * size.height);
    if (name === mode) {
      grading = { ...grading, ...size };
      cells = field;
    }
  }
  if (offset !== buffer.byteLength) throw new Error('Invalid sky artwork length');
  const art = { palette, sprites };
  const prepared = prepareSkyArt(art);
  return (state: StartingSky, regions: readonly SkyTempleRegion[] = []) => {
    const grade = createSkyGrading(grading, cells,
      state.type === 'snow' || state.type === 'slush', state.frame);
    const paint = createSkyPainter(art, state, grading.width * 512, prepared);
    const paintObservation: typeof paint = (rect, mask, camera, atmosphere) => {
      // 0xc43037 samples the biome at the camera center, then 0xc43155
      // updates WorldState over time. One startup panorama has one atmosphere.
      // Painting those targets into map cells would put rectangular fog around
      // islands. A stationary observation in a temple can use its settled state.
      const region = camera && regions.find(r => camera.x >= r.x && camera.x < r.x + r.width &&
        camera.y >= r.y && camera.y < r.y + r.height);
      if (region) {
        const t = index.biomes[region.name];
        atmosphere = { ...t, clouds: Math.max(state.clouds, t.clouds),
          fog: Math.max(state.fog, t.fog), ...atmosphere };
      }
      const rgba = paint(rect, mask, camera, atmosphere);
      grade(rgba, camera, rect);
      return rgba;
    };
    return paintObservation;
  };
}

export async function painterFromArchive(source: ArrayBuffer | Response, state: StartingSky, regions: readonly SkyTempleRegion[] = [], mode: SkyMode = "regular") {
  return (await loadSkyPainter(source, mode))(state, regions);
}
