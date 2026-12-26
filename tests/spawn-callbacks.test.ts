import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { telescopeEnemySpawns } from '../build_scripts/telescope-enemy-spawns';
import { allowEnemySpawn, enemyRoll, placeEnemyGroup } from '../src/telescope/enemy-placement';
import { shortEntity } from '../src/telescope/spawn-lookups';
import { BG_SPRITE_FILES, backgroundFunctions, backgroundSprite } from '../src/worldgen/background-callbacks';
import { getWorldCenter, getWorldSize } from '../src/worldgen/biome-layout';
import { NollaPrng } from '../src/worldgen/nolla';
import { createRoomPlacements } from '../src/worldgen/room-placements';
import { createSpawnCallbacks } from '../src/worldgen/spawn-callbacks';

type Rules = Parameters<typeof createSpawnCallbacks>[0];
type Rooms = Parameters<typeof createRoomPlacements>[0];
const pixels = new Uint32Array(70 * 48);
pixels.fill(1, 14 * 70, 19 * 70);
const map = { pixels, heavenPixels: pixels, hellPixels: pixels };

function compare(label: string, actual: unknown, expected: unknown) {
  // Packed world snapshots are sensitive to key and item order.
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(label + ' returned ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
  }
}

// Evaluate the previous pinned and browser-corrected callbacks independently.
// Real spawn and enemy tables, with stand-ins for the downstream loaders so
// the comparison includes the exact coordinates, flags and arguments.
function reference(full: boolean) {
  const dir = resolve(import.meta.dirname, '../lib', full ? 'noita-telescope-vm' : 'noita-telescope', 'js');
  const read = (name: string) => readFileSync(resolve(dir, name + '.js'), 'utf8').replaceAll('\r\n', '\n');
  const clean = (code: string) => code.replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const tables = runInNewContext(clean(['spawn_function_config', 'enemy_config', 'pixel_scene_config', 'spawn_config']
    .map(read).join('\n;\n') + '\n;({ BIOME_SPAWN_FUNCTION_MAP, BIOME_ENEMY_MAP, TOWER_ENEMIES, PIXEL_SCENE_BIOME_MAP,' +
    'BIOMES_WITH_SMALL_ALTARS, BIOME_WAND_ALTAR_OFFSET_MAP, BIOME_POTION_ALTAR_OFFSET_MAP' +
    (full ? ', PIXEL_SCENE_LIST_OFFSETS' : '') + ' })'));
  const call = (type: string) => (...args: unknown[]) => ({ type, x: 0, y: 0, args });
  const roomRules: Rooms = {
    generate: (seed, ng, x, y, name, perks) => ({ type: 'wand', seed, ng, x, y, name, perks }),
    round: Math.round, action: (...args) => args.join(','), randomSpell: random => String(random.Next()),
    altar: call('altar'), wandType: (...args) => args.join(','),
  };
  const rooms = createRoomPlacements(roomRules);
  const target = { biome: 'coalmine', origBiome: 'coalmine' };
  const settings = { showEnemies: true, excludeTaikasauva: false, blockEdgeSpawns: false,
    excludeEdgeCases: false, date: { month: 1, day: 1 } };
  const rules: Rules = {
    full, settings, callbacks: tables.BIOME_SPAWN_FUNCTION_MAP, enemies: tables.BIOME_ENEMY_MAP,
    targetAt: () => target, generate: roomRules.generate, towers: tables.TOWER_ENEMIES, round: roomRules.round,
    nightmare: (...args) => args[4].includes('frog') ? null : call('nightmare')(...args),
    scenes: tables.PIXEL_SCENE_BIOME_MAP, offsets: tables.PIXEL_SCENE_LIST_OFFSETS,
    ...(full && { backgrounds: backgroundFunctions, background: backgroundSprite }),
    small: tables.BIOMES_WITH_SMALL_ALTARS, wandOffset: tables.BIOME_WAND_ALTAR_OFFSET_MAP,
    potionOffset: tables.BIOME_POTION_ALTAR_OFFSET_MAP, checkWand: seed => seed === 1 ? 'utility_box' : seed !== 0,
    checkPotion: seed => seed !== 1, chest: (...args) => ({ type: 'chest', x: 0, y: 0, items: args }),
    load: (_, ...args) => call('scene')(...args), roll: (_, ...args) => call('roll')(...args),
    box: call('box'), shop: call('shop'), special: call('special'), wand: call('wand'), potion: call('potion'),
    item: call('item'), heart: call('heart'), jar: call('jar'), dragon: rooms.getDragonDrops,
  };
  const referenceRooms = clean(read('misc_generation').split('function random_create')[0]);
  const referenceCallbacks = clean(telescopeEnemySpawns(read('spawn_functions'), dir + '/spawn_functions.js'));
  const source = [referenceRooms, referenceCallbacks,
    ';({ spawnSwitch, getSpawnFunctionIndex, placementFunctions, backgroundFunctions, spawnWithRandomOffset,',
    'generatePortal, generateEyeRoom, generateHourglassShop, generateSnowyRoom, generateMeditationCube,',
    'generateRobotEgg, generateTriangleBossDrops, generateAlchemistBossDrops, generatePyramidBossDrops,',
    'generateDragonBossDrops, getDragonDrops, generateEndShop, getPitBossDrops' + (full ? ', BG_SPRITE_FILES' : '') + ' })',
  ].join('\n');
  const before = runInNewContext(source, {
    ...tables, NollaPrng, allowEnemySpawn, enemyRoll, placeEnemyGroup, shortEntity, getWorldCenter, getWorldSize,
    appSettings: settings, getBiomeAtWorldCoordinates: rules.targetAt, generateWand: rules.generate,
    roundHalfOfEven: rules.round, generateNightmareWand: rules.nightmare, spawnChest: rules.chest,
    spawnSpecialWand: rules.special, spawnWand: rules.wand, spawnJar: rules.jar, spawnHeart: rules.heart,
    spawnItem: rules.item, createPotion: rules.potion, checkWandAltar: rules.checkWand, checkPotionAltar: rules.checkPotion,
    loadPixelScene: rules.load, loadRandomPixelScene: rules.roll, generateUtilityBox: rules.box, generateShopItem: rules.shop,
    MakeRandomSpell: roomRules.randomSpell, GetRandomAction: roomRules.action, getWandType: roomRules.wandType,
    spawnWandAltar: roomRules.altar,
  });
  return { before, rules, target, settings, rooms, current: createSpawnCallbacks(rules) };
}

const cases = [
  [0, 0, 'normal', -16000, -5, 12, 23], [1, 0, 'normal', -15999, 0, 12, 24],
  [195331, 0, 'normal', 124, 5118, 12, 26], [42, 1, 'normal', 125, 5118, 12, 27],
  [92, 4, 'normal', 249, 5259, 6, 18], [1, 1, 'nightmare', 190, 5260, 6, 19],
  [104729, 0, 'nightmare', 191, 6100, 6, 25], [0x7fffffff, 0, 'nightmare', 16000, 6101, 6, 26],
  [0xffffffff, 7, 'nightmare', 15999, 1645, 8, 24], [0x80000000, 0, 'normal', -513.5, 1646, 8, 25],
] as const;

for (const full of [false, true]) {
  it('preserves ordered filters, indices, every live callback and nested arguments, full = ' + full, () => {
    const { before, current, rules, settings } = reference(full);
    expect([...current.backgroundFunctions]).toEqual([...before.backgroundFunctions]);
    expect([...current.placementFunctions]).toEqual([...before.placementFunctions]);
    if (full) expect(BG_SPRITE_FILES).toEqual([...before.BG_SPRITE_FILES]);
    for (const [biome, rows] of Object.entries(rules.callbacks)) {
      for (const { color } of rows) {
        expect(current.getSpawnFunctionIndex(biome, color)).toBe(before.getSpawnFunctionIndex(biome, color));
      }
      for (const [seed, ng, mode, x, y, month, day] of cases) {
        settings.showEnemies = seed !== 1;
        settings.excludeTaikasauva = ng > 0;
        settings.date.month = month;
        settings.date.day = day;
        for (let index = 0; index <= rows.length; index++) {
          const args = [map, biome, index, seed, ng, x, y, ng === 0, { seed }, mode, true, x > 0] as const;
          compare([biome, rows[index]?.funcName, seed, ng, x, y].join('/'), current.spawnSwitch(...args), before.spawnSwitch(...args));
        }
      }
    }
  });

  it('keeps cross-biome and inactive-site dispatch at scene boundaries, full = ' + full, () => {
    const { before, current, rules } = reference(full);
    // Direct callers and nested pixel scenes may request a callback not
    // present in the biome's normal list. Include all sprite-only sites.
    const names = [...new Set<string>([...before.placementFunctions, ...before.backgroundFunctions])];
    const rows = names.map((funcName, color) => ({ funcName, color, active: true }));
    for (const biome of ['coalmine', 'excavationsite', 'snowcave', 'snowcastle', 'vault', 'vault_frozen',
      'crypt', 'wizardcave', 'rainforest_open', 'liquidcave', 'the_end', 'the_sky', 'wandcave', 'biome_darkness',
      'biome_boss_sky', 'meat', 'solid_wall_tower_1', 'winter_caves', 'robobase']) {
      rules.callbacks[biome] = rows;
      rules.scenes[biome] ??= {};
      for (const [seed, ng, mode, x, y] of cases) {
        for (const row of rows) {
          row.active = seed !== 0;
          const args = [map, biome, row.color, seed, ng, x, y, false, {}, mode, true] as const;
          compare([biome, row.funcName, seed, x, y].join('/'), current.spawnSwitch(...args), before.spawnSwitch(...args));
        }
      }
    }
  });

  it('keeps untrusted edge and seasonal selection, full = ' + full, () => {
    const { before, current, rules, target, settings } = reference(full);
    const choice = { entity: 'data/entity/wand_ghost.xml', min_count: 2, max_count: 3,
      entities: ['data/a.xml', { entity: 'data/b.xml', min_count: 2, offset_x: 4 }] };
    rules.callbacks.test = [{ color: 0, funcName: 'spawn_small_enemies' }];
    rules.enemies.test = { small: [
      { entity: 'a.xml', prob: 0.3, spawn_check: 'christmas' }, { entity: 'b.xml', prob: 0.3, spawn_check: 'august24' },
      { entity: 'c.xml', prob: 0.3, spawn_check: 'jussi' }, { entity: 'd.xml', prob: 0.3, ngpluslevel: 1 },
      { ...choice, prob: 0.15 },
    ] };
    target.biome = target.origBiome = 'test';
    for (const [, ng, mode, , , month, day] of cases) {
      Object.assign(settings.date, { month, day });
      for (let seed = 0; seed < 48; seed++) {
        const args = [map, 'other', 0, seed, ng, -6, 506, false, {}, mode] as const;
        compare('season', current.spawnSwitch(...args), before.spawnSwitch(...args));
        const group = [seed, ng, 3, 7, choice, -1, 2, mode, {}, 'wandcave', 'spawn_small_enemies'] as const;
        compare('jitter', current.spawnWithRandomOffset(...group), before.spawnWithRandomOffset(...group));
      }
    }
    settings.blockEdgeSpawns = true;
    for (const x of [-513, -6, -5, 506, 507, 511, 512]) {
      const args = [map, 'other', 0, 7, 0, x, 300] as const;
      compare('edge ' + x, current.spawnSwitch(...args), before.spawnSwitch(...args));
    }
    settings.excludeEdgeCases = true;
    target.origBiome = 'other';
    expect(current.spawnSwitch(map, 'other', 0, 0, 0, 12, 30)).toBeNull();
    expect(current.spawnSwitch(map, 'other', 0, 0, 0, 12, 30, true, {}, 'normal', true)).toBeUndefined();
  });

  it('matches room slots, world widths and boss drops, full = ' + full, () => {
    const { before, rooms } = reference(full);
    for (const [seed, ng, mode, x, y] of cases) {
      const args = [seed, ng, 'rainforest', x, y, { seed }] as const;
      compare('pit', rooms.getPitBossDrops(...args), before.getPitBossDrops(...args));
      compare('rainforest', rooms.getDragonDrops(...args, mode), before.getDragonDrops(...args, mode));
      compare('portal', rooms.portal(seed), before.generatePortal(seed));
      compare('hourglass', rooms.hourglass(seed), before.generateHourglassShop(seed));
      for (const pw of [-2, -1, 0, 1, 2]) {
        const site = [seed, ng, pw, { active: true }, mode] as const;
        compare('egg', rooms.egg(...site), before.generateRobotEgg(...site));
        compare('cube', rooms.cube(...site), before.generateMeditationCube(...site));
        compare('snow', rooms.snowyRoom(seed, pw, {}, mode), before.generateSnowyRoom(seed, pw, {}, mode));
        compare('eye', rooms.eyeRoom(seed, ng, pw, mode), before.generateEyeRoom(seed, ng, pw, mode));
        compare('shop', rooms.endShop(seed, ng, pw), before.generateEndShop(seed, ng, pw));
        compare('triangle', rooms.triangle(seed, pw), before.generateTriangleBossDrops(seed, pw));
        compare('alchemist', rooms.alchemist(seed, pw), before.generateAlchemistBossDrops(seed, pw));
        compare('pyramid', rooms.pyramid(seed, pw), before.generatePyramidBossDrops(seed, pw));
        compare('dragon', rooms.dragon(seed, pw), before.generateDragonBossDrops(seed, pw));
      }
    }
  });
}
