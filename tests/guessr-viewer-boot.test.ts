// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { gameCode } from '../src/guessr/routes';
import { newClueProgress } from '../src/guessr/rules';
import type { ImageGameState, ImageRoundResult } from '../src/guessr/image-game';

const app = vi.hoisted(() => ({ request: vi.fn(), picker: vi.fn(), auth: vi.fn(), saved: vi.fn(), publicResult: vi.fn(), lobby: vi.fn() }));
vi.mock('../src/guessr/image-game', () => ({ imageGameRequest: app.request }));
vi.mock('../src/guessr/stream-ui', () => ({ StreamUI: class {
  constructor(private hooks: { shell(game: boolean): HTMLElement }) {}
  save() {} suspend() {} publicResult = app.publicResult;
  picker() { app.picker(); this.hooks.shell(true); }
} }));
vi.mock('../src/guessr/stream-result-archive', () => ({ StreamResultArchive: class { get = app.saved; } }));
vi.mock('../src/guessr/api', () => ({ GameApi: class {}, gameApiOrigin: () => null, gameAuth: app.auth }));
// Header account restoration has its own tests and never gates route loading.
vi.mock('../src/guessr/account-menu', () => ({ mountAccountMenu: () => () => {} }));
const map = vi.hoisted(() => ({ markers: vi.fn() }));
vi.mock('../src/guessr/map-board', () => ({ MapBoard: class {
  setMarkers = map.markers;
  onPinChange() {} setLocked() {} destroy() {}
} }));
vi.mock('../src/guessr/lobby', () => ({ createLobby: app.lobby }));
vi.mock('../src/guessr/clue-view', () => ({ attachClueControls: vi.fn() }));
vi.mock('../src/guessr/clue-viewport', () => ({ ClueViewport: class {
  constructor(mount: HTMLElement) { mount.append(document.createElement('canvas')); }
  async show() {} destroy() {}
} }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren(); });

it('keeps all three Demo reviews after reload, then lets a new game resume from the main menu', async () => {
  vi.resetModules(); vi.clearAllMocks();
  history.replaceState(null, '', '/guess/demo/');
  document.body.innerHTML = '<div id="guess-app"></div>';
  vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
  const id = '11111111-1111-4111-8111-111111111111';
  const key = 'noitamap-guessr-images-v1', guess = { x: 300, y: 300 };
  const clue = { frames: [{ image: '/images/demo.webp', x: -900, y: -450, width: 1800, height: 900 }] };
  const config = { version: 'demo-map', bounds: { x: 0, y: 0, width: 2048, height: 1024 }, overview: '',
    map: { tiles: '/map_files/', width: 2048, height: 1024, maxLevel: 11, tileSize: 512, overlap: 2 } };
  const rounds: ImageRoundResult[] = ['Mines', 'Coal Pits', 'Pyramid'].map((name, ordinal) => ({
    ordinal, name, guess, answer: { x: 512 + ordinal, y: 512 }, areaId: name, areaMatch: true,
    areaScore: 1000, positionScore: 3100, score: 4100, distance: 305, maximum: 5000, difficultyTier: 'normal',
  }));
  let game: ImageGameState = { id, version: config.version, round: 2, totalRounds: 3, stage: 'guess',
    current: { id: 'last-round', clue }, results: rounds.slice(0, 2) };
  const saved = new Map([[key, JSON.stringify({ id, version: config.version, roundId: 'last-round', clue: newClueProgress(), guess })]]);
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
  app.request.mockImplementation(async (path, body) => {
    if (path === '/config') return config;
    if (path === '/sessions/' + id) return game;
    if (path === '/sessions/' + id + '/guess') {
      expect(body.guess).toEqual(guess);
      game = { ...game, stage: 'reveal', results: rounds }; return game;
    }
    if (path === '/sessions/' + id + '/next') { game = { ...game, stage: 'complete', current: null }; return game; }
    for (const result of rounds) if (path === '/sessions/' + id + '/reviews/' + result.ordinal) return { result, clue };
    if (path === '/sessions') return { ...game, id: '22222222-2222-4222-8222-222222222222', round: 0, stage: 'guess', current: { id: 'new-round', clue }, results: [] };
    throw Error('Unexpected Demo request ' + path);
  });
  const button = (label: string) => {
    const found = [...document.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label);
    expect(found, label).toBeDefined(); return found!;
  };
  await import('../src/guessr/main');
  button('Submit guess').click();
  await vi.waitFor(() => button('View results').click());
  const previews = () => [...document.querySelectorAll<HTMLButtonElement>('.result-preview-open')];
  await vi.waitFor(() => expect(previews()).toHaveLength(3));
  expect(app.request.mock.calls.filter(([path]) => path.includes('/reviews/'))).toHaveLength(0);
  for (const round of rounds) {
    previews()[round.ordinal].click();
    await vi.waitFor(() => expect(map.markers).toHaveBeenLastCalledWith(guess, round.answer));
    button('Back to results').click();
    expect(previews()).toHaveLength(3);
  }
  vi.resetModules();
  await import('../src/guessr/main');
  expect(previews()).toHaveLength(3);
  expect(document.querySelector('tfoot')?.textContent).toContain('12,300');
  button('Play again').click();
  await vi.waitFor(() => expect(JSON.parse(saved.get(key)!).roundId).toBe('new-round'));
  expect(previews()).toHaveLength(0);
  app.lobby.mockReturnValue(document.createElement('section'));
  const back = document.querySelector<HTMLAnchorElement>('a.map-return')!;
  expect(back.title).toBe('Back to main menu');
  back.click();
  expect(location.pathname).toBe('/guess/');
  const { resume } = app.lobby.mock.lastCall![0];
  expect(resume.continueLabel).toBe('Continue demo');
  expect(JSON.parse(saved.get(key)!).roundId).toBe('new-round');
  resume.action();
  expect(button('Submit guess')).toBeDefined();
});

it.each(['/guess/?channel=wuote#clue=snapshot', '/guess/stream/wuote/#clue=snapshot'])('opens %s without restoring a saved demo or requesting Pro authentication', async (url) => {
  vi.resetModules(); vi.clearAllMocks();
  history.replaceState(null, '', url);
  document.body.innerHTML = '<div id="guess-app"></div>';
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => JSON.stringify({
    version: 'map-version', id: '12345678-1234-1234-1234-123456789abc',
  })), setItem: vi.fn() });
  vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
  app.request.mockImplementation(async path => {
    if (path !== '/config') throw Error('Unexpected game server request');
    return { version: 'map-version', bounds: { x: 0, y: 0, width: 100, height: 100 }, overview: '', map: {} };
  });
  await import('../src/guessr/main');
  expect(app.request).toHaveBeenCalledExactlyOnceWith('/config');
  expect(app.picker).toHaveBeenCalledOnce();
  expect(app.auth).not.toHaveBeenCalled();
  const preferenceKeys = ['i18nextLng', 'noitamap-guessr-changelog-history', 'noitamap-guessr-changelog-seen'];
  expect(vi.mocked(localStorage.getItem).mock.calls.every(([key]) => preferenceKeys.includes(key))).toBe(true);
  expect(location.pathname).toBe('/guess/stream/wuote/');
  expect(location.search).toBe('');
  expect(location.hash).toBe('#clue=snapshot');
  const games = document.querySelector<HTMLAnchorElement>('.header-actions .guessr-games-link')!;
  expect(games.pathname).toBe('/guess/wuote/');
  expect(games.hash).toBe('');
  expect(games.previousElementSibling?.classList.contains('guessr-board-link')).toBe(true);
  expect(document.querySelector('.header-actions')!.textContent).not.toContain('Back to map');
});

it('opens a locally saved PvP result on the same match URL without connecting to the match or Pro auth', async () => {
  vi.resetModules(); vi.clearAllMocks();
  const id = '11111111-1111-4111-8111-111111111111', url = `/guess/pvp/${gameCode(id, 'pvp')}/`;
  history.replaceState(null, '', url); document.body.innerHTML = '<div id="guess-app"></div>';
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn() });
  vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
  app.saved.mockResolvedValue({ result: { id, mode: 'pvp' }, published: false });
  app.request.mockImplementation(async path => {
    if (path !== '/config') throw Error('Unexpected game server request');
    return { version: 'map-version', bounds: { x: 0, y: 0, width: 100, height: 100 }, overview: '', map: {} };
  });
  await import('../src/guessr/main');
  await vi.waitFor(() => expect(app.publicResult).toHaveBeenCalledExactlyOnceWith(id));
  expect(app.auth).not.toHaveBeenCalled(); expect(app.picker).not.toHaveBeenCalled();
  expect(app.request).toHaveBeenCalledExactlyOnceWith('/config'); expect(location.pathname).toBe(url);
});
