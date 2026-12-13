import { guessBackTarget } from '../src/guessr/routes';
import { describe, expect, it } from 'vitest';
import { readGuessRoute, guessRouteUrl, isGuessrPagePath, gameCode, gameIdFromCode } from '../src/guessr/routes';

const origin = 'http://localhost:5173';
describe('Guessr page routes', () => {
  it('keeps demo history separate from match history on reload and when changing pages', () => {
    const url = guessRouteUrl('demo-history', new URL('/guess/?lng=de', origin));
    expect(url.pathname).toBe('/guess/demo/history/');
    expect(isGuessrPagePath(url.pathname)).toBe(true);
    expect(readGuessRoute(url)).toEqual({ pane: 'demo-history' });
    expect(guessRouteUrl('history', url).href).toBe(origin + '/guess/history/?lng=de');
    expect(readGuessRoute(new URL('/guess/demo/', origin)).pane).toBe('practice');
  });
  it('returns to the selected match history without a referrer, even after reloading a result', () => {
    const result = '11111111-1111-4111-8111-111111111111';
    for (const channel of ['wuote', 'daily']) {
      const url = guessRouteUrl('stream-result', origin, { result, channel });
      expect(readGuessRoute(url)).toEqual({ pane: 'stream-result', result, channel });
      const reloaded = guessRouteUrl('stream-result', url);
      expect(reloaded.href).toBe(url.href);
      expect(guessBackTarget(reloaded, '/').href).toBe(guessRouteUrl('history', origin, { channel }).href);
      expect(guessRouteUrl('home', reloaded).search).toBe('');
    }
    const direct = guessRouteUrl('stream-result', origin, { result });
    expect(direct.search).toBe('');
    direct.searchParams.set('channel', 'https://example.org');
    expect(guessBackTarget(direct, '/').href).toBe(origin + '/guess/history/');
  });
  it('preserves a channel history link through F5 and language changes, but removes it when leaving history', () => {
    const url = new URL('/guess/history/?channel=wuote&lng=ru', origin);
    expect(readGuessRoute(url).pane).toBe('history');
    expect(guessRouteUrl('history', url).pathname).toBe('/guess/wuote/');
    expect(guessRouteUrl('history', url).searchParams.get('lng')).toBe('ru');
    expect(guessRouteUrl('home', url).searchParams.has('channel')).toBe(false);
    expect(guessRouteUrl('stream', url).searchParams.has('channel')).toBe(false);
  });
  it('preserves shareable channel leaderboard links through reload and clears their scope on exit', () => {
    const url = guessRouteUrl('leaderboard', origin, {channel:'Wuote'});
    expect(readGuessRoute(url)).toEqual({pane:'leaderboard',channel:'wuote'});
    expect(isGuessrPagePath(url.pathname)).toBe(true);
    expect(guessRouteUrl('leaderboard', url).href).toBe(url.href);
    expect(guessRouteUrl('history', origin, {channel:'leaderboards'}).pathname).toBe('/guess/history/');
    url.searchParams.set('board', 'daily');
    expect(guessRouteUrl('home', url).search).toBe('');
  });
  it('opens canonical channel history without colliding with reserved panes or callbacks', () => {
    for (const path of ['/guess/wuote', '/guess/WUOTE/']) {
      const url = new URL(path, origin);
      expect(readGuessRoute(url)).toEqual({ pane: 'history', channel: 'wuote' });
      expect(isGuessrPagePath(path)).toBe(true);
    }
    for (const channel of ['daily', 'history', 'stream', 'results', 'join', 'demo']) {
      const url = guessRouteUrl('history', origin, { channel });
      expect(url.pathname).toBe('/guess/history/');
      expect(readGuessRoute(url)).toEqual({ pane: 'history', channel });
    }
    const url = guessRouteUrl('history', origin, { channel: 'wuote' });
    expect(guessRouteUrl('history', url, { channel: '' }).pathname).toBe('/guess/history/');
    for (const path of ['/guess/twitch-callback', '/guess/twitch-callback.html', '/guess/twitch-callback.js'])
      expect(isGuessrPagePath(path)).toBe(false);
  });
  it('keeps a unique game identity in the URL through refresh and login returns', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const link = guessRouteUrl('stream-picker', new URL('/guess/?auth_resume=saved', origin), { channel: 'Wuote', game: id });
    expect(link.pathname).toBe(`/guess/wuote/${gameCode(id)}/`);
    expect(gameCode(id)).toHaveLength(26);
    expect(gameIdFromCode(gameCode(id))).toBe(id);
    expect(readGuessRoute(link)).toEqual({ pane: 'stream-picker', channel: 'wuote', game: id });
    expect(guessRouteUrl('stream-picker', link).href).toBe(link.href);
    expect(isGuessrPagePath(link.pathname)).toBe(true);
    expect(readGuessRoute(guessRouteUrl('stream-picker', link, { channel: 'other' })).game).toBeUndefined();
    expect(gameIdFromCode('z'.repeat(27))).toBeUndefined();
    for (let i = 0; i < 25; i++) {
      const next = crypto.randomUUID(); expect(gameIdFromCode(gameCode(next))).toBe(next);
      expect(gameCode(next)).not.toBe(gameCode(id));
    }
    const reserved = guessRouteUrl('stream-picker', origin, { channel: 'stream', game: id });
    expect(readGuessRoute(reserved)).toEqual({ pane: 'stream-picker', channel: 'stream', game: id });
    const modern = guessRouteUrl('stream-picker', origin, { channel: 'wuote', game: id, transport: 'twitch' });
    expect(gameIdFromCode(gameCode(id, 'twitch'))).toBe(id);
    expect(readGuessRoute(modern)).toEqual({ pane: 'stream-picker', channel: 'wuote', game: id, transport: 'twitch' });
    expect(guessRouteUrl('stream-picker', modern).href).toBe(modern.href);
  });
  it('retains parallel transport and the same game identity through canonical URLs', () => {
    const id = crypto.randomUUID();
    const url = guessRouteUrl('stream-picker', origin, { channel: 'wuote', game: id, transport: 'parallel' });
    expect(readGuessRoute(url)).toEqual({ pane: 'stream-picker', channel: 'wuote', game: id, transport: 'parallel' });
    expect(guessRouteUrl('stream-picker', url).href).toBe(url.href);
    expect(gameIdFromCode(gameCode(id, 'parallel'))).toBe(id);
  });
  it('keeps PvP links stable without confusing a Twitch channel named pvp with a duel', () => {
    const game = crypto.randomUUID();
    const url = guessRouteUrl('pvp-game', origin, { game });
    expect(url.pathname).toBe(`/guess/pvp/${gameCode(game, 'pvp')}/`);
    expect(readGuessRoute(url)).toEqual({ pane: 'pvp-game', game, transport: 'parallel' });
    expect(guessRouteUrl('pvp-game', url).href).toBe(url.href);
    expect(isGuessrPagePath(url.pathname)).toBe(true);
    expect(readGuessRoute(new URL('/guess/pvp/', origin)).pane).toBe('pvp');
    const stream = guessRouteUrl('stream-picker', origin, { channel: 'pvp', game, transport: 'parallel' });
    expect(readGuessRoute(stream)).toEqual({ pane: 'stream-picker', channel: 'pvp', game, transport: 'parallel' });
  });
  it.each([
    ['/guess/?pane=stream', '/guess/stream/', 'stream'],
    ['/guess/?channel=wuote', '/guess/stream/wuote/', 'stream-picker'],
    ['/guess/?pane=stream-picker', '/guess/join/', 'stream-picker'],
    ['/guess/?pane=practice', '/guess/demo/', 'practice'],
    ['/guess/?pane=ranked&a=saved', '/guess/daily/?a=saved', 'ranked'],
    ['/guess/?pane=stream-result&result=11111111-1111-4111-8111-111111111111', '/guess/results/11111111-1111-4111-8111-111111111111/', 'stream-result'],
  ])('maps %s to a reloadable route', (old, clean, pane) => {
    const route = readGuessRoute(new URL(old, origin));
    expect(route.pane).toBe(pane);
    const next = guessRouteUrl(route.pane, new URL(old, origin), route);
    expect(next.href).toBe(origin + clean);
    expect(readGuessRoute(next)).toEqual(route);
    expect(isGuessrPagePath(next.pathname)).toBe(true);
  });
  it('retains shared snapshots and login return state without routing assets as pages', () => {
    const old = new URL('/guess/?channel=Wuote&auth_resume=ticket#clue=opaque', origin);
    const next = guessRouteUrl('stream-picker', old);
    expect(next.href).toBe(origin + '/guess/stream/wuote/?auth_resume=ticket#clue=opaque');
    expect(guessRouteUrl('home', next).href).toBe(origin + '/guess/?auth_resume=ticket');
    for (const path of ['/guess/twitch-callback.html', '/guess/twitch-callback.js', '/guessr-api/stream/rooms/wuote', '/src/guessr/main.ts', '/'])
      expect(isGuessrPagePath(path)).toBe(false);
    expect(readGuessRoute(new URL('/guess/?pane=toString', origin)).pane).toBe('home');
  });
});

it('keeps the map camera on home and returns result links to their originating table', () => {
  const map = origin + '/?x=287&se=64778', scores = origin + '/guess/leaderboards/?board=daily';
  const result = new URL('/guess/results/11111111-1111-4111-8111-111111111111/', origin);
  expect(guessBackTarget(new URL('/guess/',origin), map).href).toBe(map);
  expect(guessBackTarget(result,map,scores)).toEqual({ href:scores, label:'Back to leaderboards' });
  expect(guessBackTarget(result,map,'https://example.org/guess/history/').href).toBe(origin + '/guess/history/');
  expect(guessBackTarget(new URL('/guess/daily/',origin),map).href).toBe(origin + '/guess/');
});
