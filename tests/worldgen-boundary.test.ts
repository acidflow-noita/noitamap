import { expect, it } from 'vitest';
import { generatorBoundary, originalGeneratorScript } from '../build_scripts/vite-generator-boundary';

it('distinguishes original scripts from local generators, data and compiled tables', () => {
  for (const file of ['lib/noita-telescope/js/settings.js',
    'C:\\repo\\lib\\noita-telescope-vm\\js\\engine_resolve\\topo2_resolve.js?x',
    '/opt/map/lib/noita-telescope/js/gl/shaders.js#x']) expect(originalGeneratorScript(file)).toBe(true);
  for (const file of ['src/worldgen/full-scenes.ts', 'lib/noita-telescope-vm/data/biome_flags.json',
    '\0virtual:noitamap-terrain/engine-tables.js', 'lib/noita-telescope-vm/js/text.json']) {
    expect(originalGeneratorScript(file)).toBe(false);
  }
});

it('checks late browser chunks and every worker while leaving nonbrowser reference tests alone', () => {
  for (const [worker, input, rejects] of [
    [false, { map: '/map/index.html' }, true], [true, 'src/worker.ts', true], [false, ['tests/fixture.ts'], false],
  ] as const) {
    const plugin = generatorBoundary(worker);
    const options = plugin.options as (options: object) => void;
    const emit = plugin.generateBundle as (options: object, output: object) => void;
    options({ input });
    const check = (id: string) => emit.call({ error(message: string) { throw Error(message); } }, {}, {
      file: { type: 'asset' },
      lazy: { type: 'chunk', fileName: 'late.js', modules: { [id]: {} } },
    });
    expect(() => check('src/worldgen/edge-decals.ts')).not.toThrow();
    if (rejects) expect(() => check('lib/noita-telescope/js/unused.js')).toThrow('late.js');
    else expect(() => check('lib/noita-telescope/js/unused.js')).not.toThrow();
  }
});
