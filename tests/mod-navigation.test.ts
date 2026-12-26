// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createModNavigation, parseModNavigation } from '../src/mod-navigation';
const base = 'https://map.test';
function setup(search = '?m=dy&se=91&u=AQAAAAA&p=1.AA&lng=ru&terrain-presentation=gpu', refreshSuns?: (seed: number) => boolean) {
  let href = base + search, map: any = 'dynamic-main-branch';
  const options = { currentUnlockView: () => 'mod', refreshSuns, href: () => href, getMap: () => map,
    replaceURL: vi.fn((url: URL) => { href = url.href; }), setMap: vi.fn(async (next: any) => { map = next; }),
    goto: vi.fn(), updateSeed: vi.fn(), resetUnlocks: vi.fn(), closeCard: vi.fn(), renderDynamic: vi.fn(async () => {}), failed: vi.fn() };
  return { ...options, ...createModNavigation(options), setCurrentMap: (m: any) => { map = m; } };
}
const link = (extra = '') => base + '/?m=dy&se=91&u=AQAAAAA&p=1.AA&x=-3152&y=874&z=868&src=mod' + extra;
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe('in-page mod navigation', () => {
  it('keeps Classic selected on valid mod links and still moves the camera', () => {
    const f = setup('?m=r&cl=1');
    f.setCurrentMap('regular-main-branch');
    expect(f.accept(link().replace('se=91', 'se=bad'))).toBe(false);
    expect(f.accept(link())).toBe(true);
    expect(f.goto).toHaveBeenCalledWith({ x: -3152, y: 874, zoom: 2 ** -8.68 });
    expect(f.updateSeed).not.toHaveBeenCalled();
    expect(f.setMap).not.toHaveBeenCalled();
    expect(f.renderDynamic).not.toHaveBeenCalled();
    const params = new URL(f.href()).searchParams;
    expect(params.get('m')).toBe('r');
    expect(params.get('cl')).toBe('1');
    expect(params.has('se')).toBe(false);
  });

  it('moves within a warmed seed without generation and preserves display preferences', () => {
    const f = setup(); expect(f.accept(link())).toBe(true);
    expect(f.renderDynamic).not.toHaveBeenCalled(); expect(f.setMap).not.toHaveBeenCalled();
    expect(f.resetUnlocks).not.toHaveBeenCalled();
    expect(f.goto).toHaveBeenCalledWith({ x: -3152, y: 874, zoom: 2 ** -8.68 });
    const url = new URL(f.href());
    expect(url.searchParams.get('lng')).toBe('ru');
    expect(url.searchParams.get('terrain-presentation')).toBe('gpu');
    expect(url.searchParams.has('src')).toBe(false);
  });
  it('runs a new seed once in the existing app', () => {
    const f = setup(); expect(f.accept(link().replace('se=91', 'se=92'))).toBe(true);
    expect(f.renderDynamic).toHaveBeenCalledOnce(); expect(f.setMap).not.toHaveBeenCalled();
    expect(f.updateSeed).toHaveBeenCalledWith(92, false);
  });
  it.each(['u=AgAAAAA', 'p=1.Ag'])('replaces changed %s inputs for the same seed and retires old variants', replacement => {
    const f = setup(), key = replacement[0], url = new URL(link());
    url.searchParams.set(key, replacement.slice(2));
    expect(f.accept(url.href)).toBe(true);
    expect(f.resetUnlocks).toHaveBeenCalledOnce(); expect(f.renderDynamic).toHaveBeenCalledOnce();
  });
  it('keeps a completed map and its index for Moon changes including removal of the flags', () => {
    const seen: (string | null)[] = [];
    const refresh = vi.fn((seed: number) => {
      expect(seed).toBe(91);
      seen.push(new URL(f.href()).searchParams.get('sun'));
      return true;
    });
    const f = setup(undefined, refresh);
    for (const mask of ['0', '3', '3', '1', '2']) f.accept(link('&sun=' + mask));
    f.accept(link());
    expect(seen).toEqual(['0', '3', '1', '2', null]);
    expect(f.goto).toHaveBeenCalledTimes(6);
    expect(f.resetUnlocks).not.toHaveBeenCalled();
    expect(f.renderDynamic).not.toHaveBeenCalled();
  });
  it('leaves a pending or stale map on the ordinary render path', () => {
    const refresh = vi.fn(() => false), f = setup(undefined, refresh);
    f.accept(link('&sun=1'));
    expect(refresh).toHaveBeenCalledOnce();
    expect(f.resetUnlocks).toHaveBeenCalledOnce();
    expect(f.renderDynamic).toHaveBeenCalledOnce();
  });
  it.each(['se=92', 'p=1.Ag', 'u=AgAAAAA', 'ds=1'])('does not take the Moon shortcut when %s also changes', replacement => {
    const refresh = vi.fn(() => true), f = setup(undefined, refresh), url = new URL(link('&sun=3'));
    const [key, value] = replacement.split('=');
    url.searchParams.set(key, value);
    f.accept(url.href);
    expect(refresh).not.toHaveBeenCalled();
    expect(f.resetUnlocks).toHaveBeenCalledOnce();
    expect(f.renderDynamic).toHaveBeenCalledOnce();
  });
  it('updates Moon flags on same-seed mod handoffs and clears stale flags from older links', () => {
    const f = setup();
    f.accept(link('&sun=3'));
    expect(new URL(f.href()).searchParams.get('sun')).toBe('3');
    expect(f.renderDynamic).toHaveBeenCalledOnce(); expect(f.resetUnlocks).toHaveBeenCalledOnce();
    f.accept(link('&sun=3')); expect(f.renderDynamic).toHaveBeenCalledOnce(); // position-only
    f.accept(link('&sun=0'));
    expect(new URL(f.href()).searchParams.get('sun')).toBe('0');
    f.accept(link());
    expect(new URL(f.href()).searchParams.has('sun')).toBe(false);
    expect(f.renderDynamic).toHaveBeenCalledTimes(3);
  });
  it.each(['1', 'true'])('preserves resolved Daily mode %s when the mod only changes its position', daily => {
    const f = setup('?m=dy&se=91&u=AQAAAAA&p=1.AA&ds=' + daily);
    f.accept(link()); expect(f.renderDynamic).not.toHaveBeenCalled();
    expect(new URL(f.href()).searchParams.get('ds')).toBe(daily);
    expect(f.updateSeed).toHaveBeenCalledWith(91, true);
    f.accept(link().replace('se=91', 'se=92'));
    expect(new URL(f.href()).searchParams.has('ds')).toBe(false);
    expect(f.renderDynamic).toHaveBeenCalledOnce();
  });
  it('switches static maps without generating and only lets the newest queued map request position the view', async () => {
    const f = setup(); let finish!: () => void;
    f.setMap.mockImplementationOnce(async () => { await new Promise<void>(r => { finish = r; }); f.setCurrentMap('nightmare-main-branch'); });
    f.accept(base + '/?m=nm&x=10&y=20&z=900&src=mod'); await flush();
    f.accept(base + '/?m=n&x=30&y=40&z=910&src=mod'); finish(); await flush();
    expect(f.goto).toHaveBeenCalledOnce(); expect(f.goto).toHaveBeenCalledWith({ x: 30, y: 40, zoom: 2 ** -9.1 });
    expect(f.getMap()).toBe('new-game-plus-main-branch'); expect(f.renderDynamic).not.toHaveBeenCalled();
  });
  it('starts dynamic generation once after changing the map', async () => {
    const f = setup(); f.setCurrentMap('regular-main-branch');
    f.accept(link()); await flush();
    expect(f.setMap).toHaveBeenCalledWith('dynamic-main-branch'); expect(f.renderDynamic).toHaveBeenCalledOnce();
  });
  it('keeps the chosen NG+ level on position updates and regenerates once on a level change', async () => {
    const f = setup(), url = base + '/?m=dngp&se=91&src=mod';
    f.accept(url + '&ng=2&ds=1'); await flush();
    expect(f.getMap()).toBe('new-game-plus-dynamic-main-branch');
    expect(f.renderDynamic).toHaveBeenCalledTimes(1);
    f.accept(url + '&ng=2&x=100&y=20&z=900');
    expect(new URL(f.href()).searchParams.get('ds')).toBe('1');
    expect(f.renderDynamic).toHaveBeenCalledTimes(1);
    f.accept(url + '&ng=3');
    expect(new URL(f.href()).searchParams.get('ng')).toBe('3');
    expect(f.renderDynamic).toHaveBeenCalledTimes(2);
    f.accept(link()); await flush();
    expect(new URL(f.href()).searchParams.has('ng')).toBe(false);
  });

  it('rejects invalid map, origin, path, seed or camera before touching the running app', () => {
    for (const url of [link().replace(base, 'https://other.test'), link().replace('/?', '/auth/?'),
      link().replace('m=dy', 'm=invalid'), link().replace('se=91', 'se=91junk'),
      link().replace('se=91', 'se=4294967296'), link().replace('x=-3152', 'x=NaN')]) {
      const f = setup(); expect(f.accept(url), url).toBe(false);
      expect(f.replaceURL).not.toHaveBeenCalled(); expect(f.renderDynamic).not.toHaveBeenCalled();
    }
    expect(parseModNavigation(link().replace('se=91', 'se=0'), base)?.state.seed).toBe(0);
  });
});
