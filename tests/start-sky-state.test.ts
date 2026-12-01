import { describe, expect, it } from 'vitest';
import { startingSky } from '../src/sky/start-state';

const november = new Date('2026-11-01T18:00:00Z');
const winter = new Date('2026-12-01T18:00:00Z');

describe('Noita starting sky', () => {
  it('reproduces a returning player’s saved clock', () => {
    const { time } = startingSky(519012762, 0, november);
    let clock = time;
    let elapsed = 0;
    const tick = Math.fround(Math.fround(1 / 60) * Math.fround(0.0015));
    for (let i = 0; i < 12591; i++) {
      clock = Math.fround(clock + tick);
      elapsed = Math.fround(elapsed + tick);
    }
    // world_state.xml for the installed game, with intro_has_played present.
    expect(elapsed.toPrecision(6)).toBe('0.314799');
    expect(clock.toPrecision(6)).toBe('0.937948');
  });

  it('respects the extra returning-player draw and the native cloud noise', () => {
    const returning = startingSky(786433191, 0, november);
    expect(returning).toEqual({
      time: 0.1648452877998352, noGradient: true, type: 'rain',
      fog: 0.4717289209365845, clouds: 0.8909935355186462,
      startCloud1Y: -3.324381113052368, startCloud2Y: 54.31428527832031,
      cloudLayer1Y: 6.182781219482422, cloudLayer2Y: -25.534706115722656,
    });
    expect(startingSky(786433191, 0, november, false)).toEqual({
      ...returning, time: 0.5127723217010498, noGradient: false,
    });
  });

  it('freezes each cloud bank inside its own native starting range', () => {
    for (const seed of [0, 4208, 420807399, 0x7fffffff, 0xffffffff]) {
      const { startCloud1Y, startCloud2Y } = startingSky(seed, 0, winter);
      expect(startCloud1Y).toBeGreaterThanOrEqual(-5);
      expect(startCloud1Y).toBeLessThanOrEqual(74);
      expect(startCloud2Y).toBeGreaterThanOrEqual(Math.fround(36.4));
      expect(startCloud2Y).toBeLessThanOrEqual(127);
      expect(startingSky(seed, 0, november)).toMatchObject({ startCloud1Y, startCloud2Y });
    }
  });

  it('preserves native atmospheric fog on a seed with no precipitation', () => {
    expect(startingSky(0xffffffff, 0, november)).toMatchObject({
      type: 'clear', fog: 0.04485422372817993, clouds: 0,
      cloudLayer1Y: 47.12272644042969, cloudLayer2Y: 66.33839416503906,
    });
  });

  it('takes winter and NG+ precipitation from the same streams as the game Lua', () => {
    expect(startingSky(8, 0, november).type).toBe('clear');
    expect(startingSky(8, 0, winter)).toMatchObject({ type: 'snow', fog: 0.6460732221603394 });
    expect(startingSky(33, 0, winter)).toMatchObject({ type: 'slush', clouds: 0.3247219920158386 });
    expect(startingSky(93, 0, winter)).toMatchObject({ type: 'rain_heavy', fog: 0.42896735668182373 });
    const initial = startingSky(7, 0, winter);
    expect(startingSky(7, 1, winter)).toMatchObject({
      type: 'snow', time: initial.time, cloudLayer1Y: initial.cloudLayer1Y,
    });
    expect(startingSky(8, 0, new Date('2026-12-02T00:59:59+06:00'))).toEqual(startingSky(8, 0, winter));
  });
});
