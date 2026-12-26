import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';
import {
  SCENE_BACKGROUNDS, SCENE_BACKGROUNDS_BY_BIOME, VISUAL_OVERLAY_SCENES,
  SKIP_EDGE_TEXTURE_SCENES, SKIP_SEAM_EDGE_BIOMES,
} from '../src/worldgen/scene-assets';

const root = process.cwd();
const classic = resolve(root, 'lib/noita-telescope/js');
const full = resolve(root, 'lib/noita-telescope-vm/js');
const names = ['pixel_scene_visuals', 'pixel_scene_backgrounds', 'pixel_scene_edge_flags'];

it('matches every ordered scene overlay, background override and edge exclusion', () => {
  const values = { SCENE_BACKGROUNDS, SCENE_BACKGROUNDS_BY_BIOME, VISUAL_OVERLAY_SCENES,
    SKIP_EDGE_TEXTURE_SCENES, SKIP_SEAM_EDGE_BIOMES };
  const tables = names.map(name => readFileSync(resolve(full, name + '.js'), 'utf8')
    .replace(/^export const /gm, 'const ')).join('\n');
  const old = new Function(tables + '\nreturn { ' + Object.keys(values).join(',') + ' };')();
  for (const [key, actual] of Object.entries(values)) {
    assert.deepEqual(actual, old[key], key);
    if (actual instanceof Set) assert.deepEqual([...actual], [...old[key]], key + ' insertion order');
    else assert.equal(JSON.stringify(actual), JSON.stringify(old[key]), key + ' field order');
  }
  // Biome overrides have distinct mutable records, even when the art matches.
  const records = Object.values(SCENE_BACKGROUNDS_BY_BIOME);
  assert.equal(new Set(records).size, records.length);
});

it('limits the art inputs to full-fork aliases and their reviewed relative imports', () => {
  const lookup = generationInputResolver(root, [classic, full]);
  for (const name of names) {
    const id = lookup('noita-telescope-full-pixels/' + name + '.js');
    expect(id).toContain('/src/worldgen/scene-assets.ts');
    expect(lookup('./' + name + '.js', resolve(full, 'pixel_scene_generation.js'))).toBe(id);
    expect(lookup('./' + name + '.js', resolve(full, 'edge_decals.js'))).toBe(id);
    expect(lookup(resolve(full, name + '.js'))).toBe(id);
    expect(lookup('noita-telescope/' + name + '.js')).toBeUndefined();
    expect(lookup(resolve(classic, name + '.js'))).toBeUndefined();
    expect(lookup('./' + name + '.js', resolve(root, 'custom/edge_decals.js'))).toBeUndefined();
  }
});
