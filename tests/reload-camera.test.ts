// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openingURL, parseURL, updateURL, updateURLWithOverlays, updateURLWithSearch, updateURLWithSeedReport } from '../src/data_sources/url';

const pos = { x: -3088.3908719771816, y: 896.4068283228758, zoom: 0.001903716553959926 };
function navigate(type: string) {
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type }] });
}
beforeEach(() => {
  history.replaceState(null, '', '/?m=dy&se=195331');
  updateURL({ map: 'dynamic-main-branch', pos });
  navigate('reload');
});
afterEach(() => {
  history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

it('recovers the exact projection on F5 and keeps shared URLs short', () => {
  expect(location.search).toBe('?x=-3088&y=896&z=904&m=dy&se=195331');
  expect(openingURL().pos).toEqual(pos);
  expect(parseURL().pos).toEqual({ x: -3088, y: 896, zoom: Math.pow(2, -9.04) });
});
it.each(['navigate', 'back_forward', 'prerender'])('uses the URL for %s', type => {
  navigate(type);
  expect(openingURL()).toEqual(parseURL());
});
it('keeps the exact camera when editing a search or the visible controls', () => {
  updateURLWithSearch('wand', new Set(['w']));
  updateURLWithOverlays([]);
  updateURLWithSeedReport(true);
  expect(openingURL()).toMatchObject({ pos, query: 'wand', seedReportOpen: true });
});
it.each(['x=4', 'y=-263', 'z=934', 'm=dn', 'se=195332', 'ds=1', 'ng=2', 'poi=target'])(
  'rejects a stored view after changing %s', param => {
    const url = new URL(location.href), [key, value] = param.split('=');
    url.searchParams.set(key, value);
    history.replaceState(history.state, '', url);
    expect(openingURL()).toEqual(parseURL());
  });
it('ignores corrupted state and unavailable navigation timing', () => {
  const state = history.state;
  history.replaceState({ mapCamera: { ...state.mapCamera, x: NaN } }, '', location.href);
  expect(openingURL()).toEqual(parseURL());
  history.replaceState(state, '', location.href);
  vi.stubGlobal('performance', {});
  expect(openingURL()).toEqual(parseURL());
});
