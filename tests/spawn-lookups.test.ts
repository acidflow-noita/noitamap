import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { chooseSpell, nearbyShape, shortEntity } from '../src/telescope/spawn-lookups';
import { ALL_SPELLS } from '../lib/noita-telescope-vm/js/spells.js';
import { WAND_SHAPES } from '../lib/noita-telescope-vm/js/wand_config.js';

function seeded() {
  let state = 12478212;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
}

it('keeps the original spell identity and subtraction order across live unlock changes', async () => {
  const path = resolve('lib/noita-telescope-vm/js/spell_generator.js');
  const source = readFileSync(path, 'utf8');
  const compile = (body: string) => {
    const functions = body.match(/function GetRandomAction(?:WithType)?\([\s\S]*?\n\}/g)!;
    return new Function('NollaPrng', 'ALL_SPELLS', 'unlockedSpells', 'chooseSpell',
      functions.join('\n').replaceAll('export function', 'function') + '\nreturn [GetRandomAction, GetRandomActionWithType];');
  };
  const enabled = new Array(ALL_SPELLS.length).fill(true);
  let draw = 0;
  class Random {
    SetRandomSeed() {}
    Next() { return draw; }
  }
  const args = [Random, ALL_SPELLS, enabled, chooseSpell];
  const [all, typed] = compile(source)(...args);
  const [nextAll, nextTyped] = compile((await browserTelescopeSource(source, path)).code)(...args);
  const random = seeded();
  for (let i = 0; i < 1500; i++) {
    if (i % 80 === 0) for (let j = 0; j < enabled.length; j++) enabled[j] = (random() & 7) !== 0;
    const level = (i % 16) - 2, type = i % 9;
    draw = i % 10 === 0 ? 0 : i % 10 === 1 ? 1 : random() / 0xffffffff;
    expect(nextTyped(17, 23, level, type, 12)).toBe(typed(17, 23, level, type, 12));
    expect(nextAll(42, 1, 87, 0, level)).toBe(all(42, 1, 87, 0, level));
  }
});

it('keeps shape ties and the exact number of zero-score rolls', async () => {
  const path = resolve('lib/noita-telescope-vm/js/gun_generation.js');
  const source = readFileSync(path, 'utf8');
  const compile = (body: string) => {
    const functions = body.match(/function (?:wandDiff|getWandSprite)\([\s\S]*?\n\}/g)!;
    return new Function('WAND_SHAPES', 'clamp', 'nearbyShape', functions.join('\n') + '\nreturn getWandSprite;')(
      WAND_SHAPES, (v: number, min: number, max: number) => Math.min(Math.max(v, min), max), nearbyShape);
  };
  const reference = compile(source), candidate = compile((await browserTelescopeSource(source, path)).code);
  const random = seeded();
  let exact = 0;
  for (let i = 0; i < 512; i++) {
    const shape = WAND_SHAPES[random() % WAND_SHAPES.length];
    const a = {
      fire_rate_wait: i % 2 ? (shape[5] + 1) * 7 - 5 : (random() % 80) - 12,
      actions_per_round: shape[6] + 1,
      shuffle_deck_when_empty: shape[7],
      deck_capacity: i % 2 ? shape[8] * 3 + 3 : random() % 29,
      spread_degrees: (shape[9] + 1) * 5 - 5, reload_time: (shape[10] + 1) * 25 - 5,
    };
    const b = { ...a };
    let x = 0, y = 0;
    reference(a, { Random: () => (i + x++ * 67) % 101 });
    candidate(b, { Random: () => (i + y++ * 67) % 101 });
    expect(b).toEqual(a);
    expect(x).toBe(y);
    exact += x;
  }
  expect(exact).toBeGreaterThan(100);
});

it('uses the final path component and the first XML suffix for repeated enemy names', () => {
  for (const path of ['bat.xml', 'a/b/c.xml', 'a/b/frog.xml.xml', 'a/b/']) {
    expect(shortEntity(path)).toBe(path.split('/').pop()!.replace('.xml', ''));
    expect(shortEntity(path)).toBe(path.split('/').pop()!.replace('.xml', ''));
  }
});
