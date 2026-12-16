import { readFileSync } from 'node:fs';
import { decode } from 'fast-png';
import { expect, it } from 'vitest';
import { collectedOrbIcon, filterIcons } from 'virtual:noitamap-marker-atlas';
import { FIRST_FRAME_SIZE } from '../src/telescope/marker-projection';

it('preserves filter icons and the collected orb, including first-frame crops and transparent RGB', () => {
  const sheet = decode(readFileSync('public/assets/spritesheet.png'));
  const atlas = JSON.parse(readFileSync('src/data/atlas.json', 'utf8'));
  const names = {
    w: 'wand:handgun', s: 'spell:mana', i: 'item:wandstone', c: 'item:chest_random_super',
    p: 'item:potion:acid', h: 'item:heart_extrahp', pk: 'item:perks/critical_hit',
    e: 'spell:exploding_deer', pi: 'pillar:pillar_part_secretall',
  };
  expect(Object.keys(filterIcons).sort()).toEqual(Object.keys(names).sort());
  const icons: Record<string, string> = { ...filterIcons, collected: collectedOrbIcon };
  for (const [type, key] of Object.entries({ ...names, collected: 'item:orbs/orb' })) {
    expect(icons[type]).toMatch(/^data:image\/png;base64,/);
    const icon = decode(Buffer.from(icons[type].split(',')[1], 'base64'));
    const entry = atlas[key], { w, h } = FIRST_FRAME_SIZE[key] ?? entry;
    expect([icon.width, icon.height, icon.channels], type).toEqual([w, h, 4]);
    for (let y = 0; y < h; y++) {
      const start = (entry.x + (entry.y + y) * sheet.width) * 4;
      expect(icon.data.subarray(y * w * 4, (y + 1) * w * 4), key).toEqual(sheet.data.subarray(start, start + w * 4));
    }
  }
});
